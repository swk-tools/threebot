// Read-only gateway routes for bundled local documentation:
//   GET /api/docs[?q=<query>&limit=<n>]
//   GET /api/docs/:slug[?format=json|markdown]
// Works 100% offline, enforces strict slug validation before lookup, and never touches paths
// outside the pre-indexed docs allowlist.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import {
  DOCS_DEFAULT_SEARCH_LIMIT,
  DOCS_MAX_QUERY_CHARS,
  DOCS_MAX_SEARCH_LIMIT,
  createDocsRegistry,
  isValidDocSlug,
  type DocsRegistry,
} from "../docs-registry.mts";
import { currentVersion } from "../release.mts";
import type { SendFn } from "./router.mts";

export type DocsRoutesOptions = {
  registry?: DocsRegistry;
  docsDir?: string;
  version?: string;
  send?: SendFn;
};

function defaultSend(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}): void {
  const isText = typeof body === "string";
  const payload = Buffer.from(isText ? body : JSON.stringify(body), "utf8");
  const isHead = (res.req?.method ?? "GET").toUpperCase() === "HEAD";
  res.writeHead(status, {
    "content-type": isText ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "content-length": payload.length,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    ...headers,
  });
  res.end(isHead ? undefined : payload);
}

/** Extract the raw pathname from `req.url` before URL normalization can collapse `..` segments. */
function rawPathnameOf(req: IncomingMessage, url: URL): string {
  const raw = req.url ?? url.pathname;
  const queryStart = raw.indexOf("?");
  const hashStart = raw.indexOf("#");
  const end = Math.min(
    queryStart === -1 ? raw.length : queryStart,
    hashStart === -1 ? raw.length : hashStart,
  );
  const pathPart = raw.slice(0, end);
  // If req.url was an absolute URL, fall back to url.pathname.
  return pathPart.startsWith("/") ? pathPart : url.pathname;
}

function wantsJson(req: IncomingMessage, url: URL): boolean {
  const format = (url.searchParams.get("format") ?? "").trim().toLowerCase();
  if (format === "json") return true;
  if (format === "md" || format === "markdown") return false;
  const accept = String(req.headers.accept ?? "");
  return /\bapplication\/json\b/i.test(accept);
}

export function createDocsRoutes(options: DocsRoutesOptions = {}) {
  const registry = options.registry ?? createDocsRegistry(options.docsDir ? { docsDir: options.docsDir } : {});
  const send = options.send ?? defaultSend;
  const version = options.version ?? currentVersion();

  return {
    registry,

    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const rawPath = rawPathnameOf(req, url);
      const pathname = url.pathname;
      const isDocsPrefix =
        pathname === "/api/docs"
        || pathname.startsWith("/api/docs/")
        || rawPath === "/api/docs"
        || rawPath.startsWith("/api/docs/");

      if (!isDocsPrefix) return false;

      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        send(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD", "cache-control": "no-store" });
        return true;
      }

      // Check rawPath too so `/api/docs/../package.json` is rejected with 400 rather than escaping.
      if (rawPath.startsWith("/api/docs/") && rawPath !== "/api/docs/") {
        const rawSlug = rawPath.slice("/api/docs/".length);
        if (!isValidDocSlug(rawSlug)) {
          send(res, 400, { error: "Invalid doc slug. Use lowercase letters, digits, and hyphens only." }, { "cache-control": "no-store" });
          return true;
        }
      }

      if (pathname === "/api/docs" || pathname === "/api/docs/") {
        const q = url.searchParams.get("q");
        if (q !== null && q.trim() !== "") {
          if (q.length > DOCS_MAX_QUERY_CHARS) {
            send(res, 400, { error: `Query is limited to ${DOCS_MAX_QUERY_CHARS} characters.` }, { "cache-control": "no-store" });
            return true;
          }
          const rawLimit = url.searchParams.get("limit");
          let limit = DOCS_DEFAULT_SEARCH_LIMIT;
          if (rawLimit !== null && rawLimit.trim() !== "") {
            const parsedLimit = Number(rawLimit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > DOCS_MAX_SEARCH_LIMIT) {
              send(res, 400, { error: `limit must be a whole number from 1 to ${DOCS_MAX_SEARCH_LIMIT}.` }, { "cache-control": "no-store" });
              return true;
            }
            limit = parsedLimit;
          }
          const hits = await registry.search(q, { limit });
          send(res, 200, {
            version,
            query: q.trim(),
            docs: hits.map(({ slug, title, summary, category, headings, score, snippet, matchedHeadings }) => ({
              slug,
              title,
              summary,
              category,
              headings,
              score,
              snippet,
              matchedHeadings,
            })),
          }, { "cache-control": "no-cache" });
          return true;
        }
        const docs = await registry.list();
        send(res, 200, { version, docs }, { "cache-control": "no-cache" });
        return true;
      }

      const slug = pathname.slice("/api/docs/".length);
      if (!isValidDocSlug(slug)) {
        send(res, 400, { error: "Invalid doc slug. Use lowercase letters, digits, and hyphens only." }, { "cache-control": "no-store" });
        return true;
      }

      const doc = await registry.read(slug);
      if (!doc) {
        send(res, 404, { error: "Doc not found." }, { "cache-control": "no-store" });
        return true;
      }

      if (wantsJson(req, url)) {
        send(res, 200, {
          version,
          slug: doc.slug,
          title: doc.title,
          summary: doc.summary,
          category: doc.category,
          headings: doc.headings,
          sourceFile: doc.sourceFile,
          bytes: doc.bytes,
          content: doc.content,
        }, { "cache-control": "no-cache", vary: "Accept" });
        return true;
      }

      send(res, 200, method === "HEAD" ? "" : doc.content, {
        "content-type": "text/markdown; charset=utf-8",
        "content-length": Buffer.byteLength(doc.content, "utf8"),
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
        vary: "Accept",
      });
      return true;
    },
  };
}

export type DocsRoutes = ReturnType<typeof createDocsRoutes>;
