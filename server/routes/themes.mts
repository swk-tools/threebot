// Open VSX theme search & VSIX fetch/extraction proxy routes.
// Exported cleanly for gateway integration without mutating server/gateway.mts:
//   GET  /api/themes/openvsx/search?q=...
//   POST /api/themes/openvsx/fetch
//
// Security invariants:
// - Strict HTTPS host allowlist (open-vsx.org, *.open-vsx.org, openvsxorg.blob.core.windows.net)
//   checked on every manual redirect hop (max 3 redirects).
// - Hard 5 MB payload size cap enforced on both Content-Length and streaming body chunks.
// - In-memory ZIP extraction via yauzl with zip-slip, symlink, entry-count, and zip-bomb guards.
// - Only reads `extension/package.json` and theme JSON files declared in `contributes.themes`.
//   Zero disk writes, zero arbitrary code execution.
import type { IncomingMessage } from "node:http";
import path from "node:path";
import * as yauzl from "yauzl";
import { createRouter, type HttpError, type SendFn } from "./router.mts";

export const OPENVSX_API_BASE = "https://open-vsx.org/api";
export const OPENVSX_MAX_BYTES = 5 * 1024 * 1024; // 5 MB VSIX/JSON download cap
export const OPENVSX_MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
export const OPENVSX_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const OPENVSX_MAX_ENTRIES = 1_500;
export const OPENVSX_MAX_THEMES_PER_EXT = 24;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 15_000;

const IDENT_PART = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VERSION_PART = /^[a-z0-9][a-z0-9._+-]{0,63}$/i;

export type OpenVsxSearchItem = {
  extensionId: string;
  namespace: string;
  name: string;
  displayName: string;
  description: string;
  version: string;
  downloadCount: number;
  iconUrl: string | null;
  downloadUrl: string | null;
};

export type ExtractedVsixTheme = {
  id: string;
  label: string;
  uiTheme: string;
  type: "light" | "dark";
  path: string;
  theme: {
    name: string;
    type: "light" | "dark";
    colors: Record<string, string>;
    tokenColors: unknown[];
  };
};

export type OpenVsxFetchResult = {
  extensionId: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  themes: ExtractedVsixTheme[];
};

function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate that a URL points strictly to HTTPS Open VSX registry or official blob storage hosts
 * with no credentials or non-standard ports.
 */
export function isAllowedOpenVsxUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "open-vsx.org") return true;
  if (host.endsWith(".open-vsx.org") && host.length > ".open-vsx.org".length) return true;
  if (host === "openvsxorg.blob.core.windows.net") return true;
  return false;
}

/** Strip JSONC line/block comments and trailing commas without altering string literals. */
export function stripJsoncText(input: string): string {
  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  let noComments = "";
  let i = 0;
  let inString = false;
  while (i < source.length) {
    const ch = source[i];
    if (inString) {
      noComments += ch;
      if (ch === "\\" && i + 1 < source.length) {
        noComments += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n" || source[i] === "\r") noComments += source[i];
        i++;
      }
      if (i < source.length) i += 2;
      continue;
    }
    noComments += ch;
    i++;
  }

  let out = "";
  inString = false;
  i = 0;
  while (i < noComments.length) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < noComments.length) {
        out += noComments[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === ",") {
      let next = i + 1;
      while (next < noComments.length && /\s/.test(noComments[next])) next++;
      if (noComments[next] === "}" || noComments[next] === "]") {
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function parseJsoncBuffer(buf: Buffer, label: string): unknown {
  if (buf.length > OPENVSX_MAX_FILE_BYTES) {
    throw httpError(413, `${label} exceeds maximum theme file size.`);
  }
  try {
    return JSON.parse(stripJsoncText(buf.toString("utf8")));
  } catch {
    throw httpError(422, `Invalid JSON in ${label}.`);
  }
}

/** Reject absolute paths, traversal segments, drive letters, and NUL bytes inside archives. */
export function safeVsixEntryPath(entryName: string): string | null {
  const normalized = entryName.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || normalized.includes("\0")) {
    return null;
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\x00-\x1f]/.test(part))) {
    return null;
  }
  return parts.join("/");
}

function openZipBuffer(buffer: Buffer): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
      (error, zip) => {
        if (error || !zip) reject(error ?? new Error("Cannot open VSIX archive."));
        else resolve(zip);
      },
    );
  });
}

/**
 * Safely read JSON files from a VSIX ZIP buffer in memory without writing to disk or executing code.
 * Non-JSON entries (scripts, binaries, images) are skipped without decompressing.
 */
async function readJsonEntriesFromVsix(buffer: Buffer): Promise<Map<string, Buffer>> {
  if (buffer.length > OPENVSX_MAX_BYTES) {
    throw httpError(413, "VSIX exceeds the 5 MB limit.");
  }
  let zip: yauzl.ZipFile;
  try {
    zip = await openZipBuffer(buffer);
  } catch (error) {
    throw httpError(422, `Invalid VSIX archive: ${error instanceof Error ? error.message : "cannot read ZIP"}`);
  }

  return await new Promise<Map<string, Buffer>>((resolve, reject) => {
    const files = new Map<string, Buffer>();
    const seenLower = new Set<string>();
    let entryCount = 0;
    let totalUncompressed = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(err);
    };

    zip.on("error", (err: Error) => fail(httpError(422, `Corrupt VSIX archive: ${err.message}`)));
    zip.on("end", () => {
      if (settled) return;
      settled = true;
      zip.close();
      resolve(files);
    });

    zip.on("entry", (entry: yauzl.Entry) => {
      entryCount++;
      if (entryCount > OPENVSX_MAX_ENTRIES) {
        return fail(httpError(422, "VSIX exceeds maximum archive entry limit."));
      }

      const isDir = entry.fileName.endsWith("/");
      const cleaned = safeVsixEntryPath(isDir ? entry.fileName.slice(0, -1) : entry.fileName);
      const mode = entry.externalFileAttributes >>> 16;
      const isSymlink = (mode & 0o170000) === 0o120000;
      if (!cleaned || isSymlink) {
        return fail(httpError(422, `Unsafe VSIX entry rejected: ${entry.fileName}`));
      }

      if (isDir) {
        zip.readEntry();
        return;
      }

      const lower = cleaned.toLowerCase();
      const wantsFile =
        lower === "extension/package.json" ||
        lower === "package.json" ||
        lower.endsWith(".json") ||
        lower.endsWith(".jsonc");

      if (!wantsFile) {
        zip.readEntry();
        return;
      }

      if (entry.uncompressedSize > OPENVSX_MAX_FILE_BYTES) {
        return fail(httpError(413, `VSIX entry ${cleaned} exceeds file size limit.`));
      }
      totalUncompressed += entry.uncompressedSize;
      if (totalUncompressed > OPENVSX_MAX_UNCOMPRESSED_BYTES) {
        return fail(httpError(413, "VSIX uncompressed JSON exceeds total size limit."));
      }

      if (files.has(cleaned) || seenLower.has(lower)) {
        return fail(httpError(422, `Duplicate VSIX entry: ${cleaned}`));
      }
      seenLower.add(lower);

      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
          return fail(httpError(422, `Failed reading VSIX entry ${cleaned}.`));
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > entry.uncompressedSize || bytes > OPENVSX_MAX_FILE_BYTES) {
            stream.destroy();
            fail(httpError(413, `VSIX entry ${cleaned} exceeded declared or maximum size.`));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", (err: Error) => fail(httpError(422, err.message)));
        stream.on("end", () => {
          if (!settled) {
            files.set(cleaned, Buffer.concat(chunks));
            zip.readEntry();
          }
        });
      });
    });

    zip.readEntry();
  });
}

function findEntryCaseInsensitive(files: Map<string, Buffer>, targetPath: string): { key: string; data: Buffer } | null {
  const exact = files.get(targetPath);
  if (exact) return { key: targetPath, data: exact };
  const lower = targetPath.toLowerCase();
  for (const [key, data] of files) {
    if (key.toLowerCase() === lower) return { key, data };
  }
  return null;
}

function resolveInsideRoot(rootPrefix: string, baseDir: string, relativeRef: string): string | null {
  const normalizedRef = relativeRef.replaceAll("\\", "/").trim();
  if (!normalizedRef || normalizedRef.startsWith("/") || normalizedRef.includes("\0")) return null;
  const joined = path.posix.normalize(path.posix.join(baseDir, normalizedRef));
  if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return null;
  if (rootPrefix && joined !== rootPrefix && !joined.startsWith(`${rootPrefix}/`)) return null;
  return joined;
}

function inferThemePolarity(uiTheme: string, rawType: unknown): "light" | "dark" {
  if (typeof rawType === "string") {
    const t = rawType.trim().toLowerCase();
    if (t === "light" || t === "hclight" || t === "vs") return "light";
    if (t === "dark" || t === "hcdark" || t === "hc" || t === "vs-dark" || t === "hc-black") return "dark";
  }
  const ui = uiTheme.trim().toLowerCase();
  if (ui === "vs" || ui === "hc-light") return "light";
  return "dark";
}

function loadMergedThemeJson(
  files: Map<string, Buffer>,
  rootPrefix: string,
  entryPath: string,
  depth = 0,
): { colors: Record<string, string>; tokenColors: unknown[]; type?: unknown; name?: unknown } {
  if (depth > 3) throw httpError(422, "Theme `include` chain exceeds maximum depth.");
  const found = findEntryCaseInsensitive(files, entryPath);
  if (!found) throw httpError(422, `Theme file not found in VSIX: ${entryPath}`);
  const parsed = parseJsoncBuffer(found.data, entryPath);
  if (!isRecord(parsed)) throw httpError(422, `Theme file ${entryPath} must contain a JSON object.`);

  let colors: Record<string, string> = {};
  let tokenColors: unknown[] = [];

  if (typeof parsed.include === "string" && parsed.include.trim()) {
    const parentPath = resolveInsideRoot(rootPrefix, path.posix.dirname(found.key), parsed.include);
    if (!parentPath) throw httpError(422, `Unsafe theme include path: ${parsed.include}`);
    const parent = loadMergedThemeJson(files, rootPrefix, parentPath, depth + 1);
    colors = { ...parent.colors };
    tokenColors = [...parent.tokenColors];
  }

  if (isRecord(parsed.colors)) {
    for (const [key, value] of Object.entries(parsed.colors)) {
      if (typeof value === "string") colors[key] = value;
    }
  }
  const ownTokens = Array.isArray(parsed.tokenColors)
    ? parsed.tokenColors
    : Array.isArray(parsed.settings)
      ? parsed.settings
      : [];
  if (ownTokens.length > 0) {
    tokenColors = [...tokenColors, ...ownTokens];
  }

  return { colors, tokenColors, type: parsed.type, name: parsed.name };
}

/**
 * Extract `package.json` `contributes.themes` and all referenced VS Code color theme JSON files
 * from a `.vsix` buffer safely in memory.
 */
export async function extractThemesFromVsix(
  buffer: Buffer,
  fallbackMeta: { namespace?: string; name?: string; displayName?: string; version?: string } = {},
): Promise<OpenVsxFetchResult> {
  const files = await readJsonEntriesFromVsix(buffer);
  const pkgEntry = findEntryCaseInsensitive(files, "extension/package.json") ?? findEntryCaseInsensitive(files, "package.json");
  if (!pkgEntry) {
    throw httpError(422, "VSIX archive does not contain package.json.");
  }

  const rootPrefix = pkgEntry.key.includes("/") ? pkgEntry.key.slice(0, pkgEntry.key.lastIndexOf("/")) : "";
  const pkg = parseJsoncBuffer(pkgEntry.data, pkgEntry.key);
  if (!isRecord(pkg)) {
    throw httpError(422, "Invalid package.json inside VSIX.");
  }

  const namespace =
    fallbackMeta.namespace ||
    (typeof pkg.publisher === "string" && pkg.publisher.trim()) ||
    "openvsx";
  const name =
    fallbackMeta.name ||
    (typeof pkg.name === "string" && pkg.name.trim()) ||
    "theme";
  const displayName =
    fallbackMeta.displayName ||
    (typeof pkg.displayName === "string" && pkg.displayName.trim()) ||
    name;
  const version =
    fallbackMeta.version ||
    (typeof pkg.version === "string" && pkg.version.trim()) ||
    "0.0.0";
  const extensionId = `${namespace}.${name}`;

  const contributes = isRecord(pkg.contributes) ? pkg.contributes : null;
  const rawThemes = contributes && Array.isArray(contributes.themes) ? contributes.themes : [];
  if (rawThemes.length === 0) {
    throw httpError(422, "Extension does not contribute any color themes.");
  }

  const themes: ExtractedVsixTheme[] = [];
  for (const item of rawThemes.slice(0, OPENVSX_MAX_THEMES_PER_EXT)) {
    if (!isRecord(item) || typeof item.path !== "string" || !item.path.trim()) continue;
    const resolvedPath = resolveInsideRoot(rootPrefix, rootPrefix || ".", item.path);
    if (!resolvedPath) {
      throw httpError(422, `Unsafe theme path in package.json: ${item.path}`);
    }
    const label =
      (typeof item.label === "string" && item.label.trim()) ||
      (typeof item.id === "string" && item.id.trim()) ||
      path.posix.basename(resolvedPath, path.posix.extname(resolvedPath));
    const uiTheme = typeof item.uiTheme === "string" && item.uiTheme.trim() ? item.uiTheme.trim() : "vs-dark";
    const merged = loadMergedThemeJson(files, rootPrefix, resolvedPath);
    const polarity = inferThemePolarity(uiTheme, merged.type);
    const themeName = (typeof merged.name === "string" && merged.name.trim()) || label;
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "theme";

    themes.push({
      id: `openvsx:${extensionId.toLowerCase()}/${slug}`,
      label,
      uiTheme,
      type: polarity,
      path: item.path,
      theme: {
        name: themeName,
        type: polarity,
        colors: merged.colors,
        tokenColors: merged.tokenColors,
      },
    });
  }

  if (themes.length === 0) {
    throw httpError(422, "No valid theme JSON files could be extracted from VSIX.");
  }

  return {
    extensionId,
    namespace,
    name,
    displayName,
    version,
    themes,
  };
}

/**
 * Fetch an HTTPS URL restricted to the Open VSX allowlist, validating every redirect hop
 * and enforcing a strict streaming byte cap (`maxBytes`).
 */
async function fetchAllowedBytes(
  rawUrl: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
  accept: string,
): Promise<{ bytes: Buffer; contentType: string; finalUrl: string }> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedOpenVsxUrl(currentUrl)) {
      throw httpError(400, "URL host is not permitted by the Open VSX allowlist.");
    }
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        accept,
        "user-agent": "Threebot-ThemeEngine/0.2",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) {
        throw httpError(502, "Too many or invalid redirects from Open VSX.");
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!response.ok) {
      throw httpError(response.status === 404 ? 404 : 502, `Open VSX returned HTTP ${response.status}.`);
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw httpError(413, `Payload exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB cap.`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body) {
      const ab = await response.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw httpError(413, `Payload exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB cap.`);
      }
      return { bytes: Buffer.from(ab), contentType, finalUrl: currentUrl };
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => {});
          throw httpError(413, `Payload exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB cap.`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    return { bytes: Buffer.concat(chunks), contentType, finalUrl: currentUrl };
  }

  throw httpError(502, "Failed to resolve Open VSX resource.");
}

function parseSearchResults(payload: unknown): OpenVsxSearchItem[] {
  if (!isRecord(payload) || !Array.isArray(payload.extensions)) return [];
  const items: OpenVsxSearchItem[] = [];
  for (const entry of payload.extensions) {
    if (!isRecord(entry)) continue;
    const namespace = typeof entry.namespace === "string" ? entry.namespace.trim() : "";
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!namespace || !name || !IDENT_PART.test(namespace) || !IDENT_PART.test(name)) continue;
    const files = isRecord(entry.files) ? entry.files : null;
    const rawIcon = files && typeof files.icon === "string" ? files.icon : null;
    const rawDownload = files && typeof files.download === "string" ? files.download : null;
    items.push({
      extensionId: `${namespace}.${name}`,
      namespace,
      name,
      displayName: (typeof entry.displayName === "string" && entry.displayName.trim()) || name,
      description: typeof entry.description === "string" ? entry.description.trim() : "",
      version: typeof entry.version === "string" ? entry.version.trim() : "",
      downloadCount: typeof entry.downloadCount === "number" && Number.isFinite(entry.downloadCount) ? entry.downloadCount : 0,
      iconUrl: rawIcon && isAllowedOpenVsxUrl(rawIcon) ? rawIcon : null,
      downloadUrl: rawDownload && isAllowedOpenVsxUrl(rawDownload) ? rawDownload : null,
    });
  }
  return items;
}

export type ThemeRoutesDeps = {
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  requireJson: (req: IncomingMessage) => void;
  fetchImpl?: typeof fetch;
};

export function createThemeRoutes(deps: ThemeRoutesDeps) {
  const { send, readBody, requireJson } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const router = createRouter();

  // GET /api/themes/openvsx/search?q=...&size=...&offset=...
  router.get(/^\/api\/themes\/openvsx\/search\/?$/, async ({ res, url }) => {
    try {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
      const rawSize = Number(url.searchParams.get("size") ?? "12");
      const size = Number.isFinite(rawSize) ? Math.min(25, Math.max(1, Math.round(rawSize))) : 12;
      const rawOffset = Number(url.searchParams.get("offset") ?? "0");
      const offset = Number.isFinite(rawOffset) ? Math.min(200, Math.max(0, Math.round(rawOffset))) : 0;

      const params = new URLSearchParams({
        category: "Themes",
        size: String(size),
        offset: String(offset),
        sortBy: q ? "relevance" : "downloadCount",
        sortOrder: "desc",
      });
      if (q) params.set("query", q);

      const searchUrl = `${OPENVSX_API_BASE}/-/search?${params.toString()}`;
      const { bytes } = await fetchAllowedBytes(searchUrl, 1024 * 1024, fetchImpl, "application/json");
      let payload: unknown;
      try {
        payload = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw httpError(502, "Open VSX returned invalid JSON.");
      }

      const extensions = parseSearchResults(payload);
      const totalSize = isRecord(payload) && typeof payload.totalSize === "number" ? payload.totalSize : extensions.length;
      return send(res, 200, { query: q, totalSize, extensions }, { "cache-control": "private, max-age=120" });
    } catch (error) {
      const status = Number((error as HttpError).status) || 502;
      const message = error instanceof Error ? error.message : "Couldn't query Open VSX.";
      return send(res, status, { error: message }, { "cache-control": "no-store" });
    }
  });

  // POST /api/themes/openvsx/fetch
  // Body: { extensionId?: "pub.name", namespace?: string, name?: string, version?: string, downloadUrl?: string }
  router.post(/^\/api\/themes\/openvsx\/fetch\/?$/, async ({ req, res }) => {
    try {
      requireJson(req);
      const body = await readBody(req, 16 * 1024);
      if (!isRecord(body)) throw httpError(400, "Request body must be a JSON object.");

      let namespace = typeof body.namespace === "string" ? body.namespace.trim() : "";
      let name = typeof body.name === "string" ? body.name.trim() : "";
      if ((!namespace || !name) && typeof body.extensionId === "string" && body.extensionId.includes(".")) {
        const dot = body.extensionId.indexOf(".");
        namespace = body.extensionId.slice(0, dot).trim();
        name = body.extensionId.slice(dot + 1).trim();
      }
      const version = typeof body.version === "string" ? body.version.trim() : "";
      let downloadUrl = typeof body.downloadUrl === "string" ? body.downloadUrl.trim() : "";
      let displayName = "";
      let resolvedVersion = version;

      if (downloadUrl) {
        if (!isAllowedOpenVsxUrl(downloadUrl)) {
          throw httpError(400, "downloadUrl must be an HTTPS URL on open-vsx.org.");
        }
      } else {
        if (!IDENT_PART.test(namespace) || !IDENT_PART.test(name)) {
          throw httpError(400, "Provide a valid Open VSX extensionId (namespace.name) or downloadUrl.");
        }
        if (version && !VERSION_PART.test(version)) {
          throw httpError(400, "Invalid extension version.");
        }
        const metaUrl = version
          ? `${OPENVSX_API_BASE}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
          : `${OPENVSX_API_BASE}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
        const { bytes: metaBytes } = await fetchAllowedBytes(metaUrl, 1024 * 1024, fetchImpl, "application/json");
        let meta: unknown;
        try {
          meta = JSON.parse(metaBytes.toString("utf8"));
        } catch {
          throw httpError(502, "Open VSX returned invalid extension metadata.");
        }
        if (!isRecord(meta)) throw httpError(502, "Open VSX metadata was empty.");
        const files = isRecord(meta.files) ? meta.files : null;
        const rawDownload = files && typeof files.download === "string" ? files.download : "";
        if (!rawDownload || !isAllowedOpenVsxUrl(rawDownload)) {
          throw httpError(422, "Open VSX extension has no valid downloadable VSIX.");
        }
        downloadUrl = rawDownload;
        displayName = typeof meta.displayName === "string" ? meta.displayName.trim() : "";
        resolvedVersion = typeof meta.version === "string" ? meta.version.trim() : resolvedVersion;
      }

      const { bytes, contentType, finalUrl } = await fetchAllowedBytes(
        downloadUrl,
        OPENVSX_MAX_BYTES,
        fetchImpl,
        "application/octet-stream, application/zip, application/json",
      );

      // Handle direct VS Code theme JSON files as well as VSIX ZIP packages.
      const isZipMagic = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
      const looksJson = !isZipMagic && (contentType.includes("json") || /\.jsonc?(?:\?|$)/i.test(finalUrl));

      if (looksJson) {
        const parsed = parseJsoncBuffer(bytes, "theme.json");
        if (!isRecord(parsed)) throw httpError(422, "Fetched JSON theme must be an object.");
        const colors: Record<string, string> = {};
        if (isRecord(parsed.colors)) {
          for (const [k, v] of Object.entries(parsed.colors)) {
            if (typeof v === "string") colors[k] = v;
          }
        }
        const tokenColors = Array.isArray(parsed.tokenColors)
          ? parsed.tokenColors
          : Array.isArray(parsed.settings)
            ? parsed.settings
            : [];
        const label = (typeof parsed.name === "string" && parsed.name.trim()) || displayName || name || "Open VSX Theme";
        const polarity = inferThemePolarity("vs-dark", parsed.type);
        const extNs = namespace || "openvsx";
        const extName = name || label.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "theme";
        const result: OpenVsxFetchResult = {
          extensionId: `${extNs}.${extName}`,
          namespace: extNs,
          name: extName,
          displayName: displayName || label,
          version: resolvedVersion || "0.0.0",
          themes: [
            {
              id: `openvsx:${extNs.toLowerCase()}.${extName.toLowerCase()}/default`,
              label,
              uiTheme: polarity === "light" ? "vs" : "vs-dark",
              type: polarity,
              path: "theme.json",
              theme: { name: label, type: polarity, colors, tokenColors },
            },
          ],
        };
        return send(res, 200, result, { "cache-control": "no-store" });
      }

      const extracted = await extractThemesFromVsix(bytes, {
        namespace: namespace || undefined,
        name: name || undefined,
        displayName: displayName || undefined,
        version: resolvedVersion || undefined,
      });
      return send(res, 200, extracted, { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as HttpError).status) || 502;
      const message = error instanceof Error ? error.message : "Couldn't fetch Open VSX theme.";
      return send(res, status, { error: message }, { "cache-control": "no-store" });
    }
  });

  return { handle: router.handle };
}
