// Custom OpenAI-compatible `/v1/audio/transcriptions` endpoint configuration (e.g. Groq Whisper,
// OpenAI, or self-hosted local Faster-Whisper / whisper.cpp on loopback or private LAN).
//
// Features:
// - Custom base URL + optional API key (stored encrypted at rest via Vault key, never echoed back)
// - Configurable model + multi-language hint (e.g. mixed `pt-BR`/`en` or `es`/`en` dictation)
// - SSRF-safe URL + DNS validation: allows explicit loopback/private LAN for self-hosted Whisper
//   while strictly blocking cloud metadata IPs (`169.254.169.254`, `fe80::/10`, `fd00:ec2::254`,
//   `100.100.100.200`, metadata hostnames, and DNS rebinding to blocked ranges).
import { lookup } from "node:dns/promises";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import { MAX_AUDIO_BYTES, MAX_LIVE_MS, providerMessage, wavSeconds } from "./cloud-transcription.mts";
import { createRouter, type RouteContext, type SendFn } from "./routes/router.mts";
import { decrypt, encrypt, loadOrCreateKey, writeAtomic, type VaultEnvelope } from "./vault.mts";

const TIMEOUT_MS = 90_000;
const MAX_MODEL_CHARS = 128;
const MAX_PROMPT_CHARS = 500;
const MAX_LANGUAGES = 5;
const BCP47_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/i;
const MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

const subnets = (type: "ipv4" | "ipv6", ranges: [string, number][]) => {
  const list = new net.BlockList();
  for (const [address, prefix] of ranges) list.addSubnet(address, prefix, type);
  return list;
};

/** Blocked IPv4 ranges: cloud metadata/link-local (169.254.0.0/16), unspecified, multicast/reserved, Alibaba IMDS. */
const BLOCKED_V4 = subnets("ipv4", [
  ["0.0.0.0", 8],
  ["169.254.0.0", 16],
  ["100.100.100.200", 32],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]);

/** Explicitly permitted local/private IPv4 ranges for self-hosted Whisper (http:// allowed). */
const LOCAL_OR_PRIVATE_V4 = subnets("ipv4", [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10], // Tailscale CGNAT (100.100.100.200 is checked against BLOCKED_V4 first)
]);

/** Blocked IPv6 ranges: unspecified, link-local, multicast, AWS IPv6 IMDS (`fd00:ec2::254`). */
const BLOCKED_V6 = subnets("ipv6", [
  ["::", 128],
  ["fe80::", 10],
  ["ff00::", 8],
  ["fd00:ec2::", 32],
]);

/** Explicitly permitted local/private IPv6 ranges for self-hosted Whisper. */
const LOCAL_OR_PRIVATE_V6 = subnets("ipv6", [
  ["::1", 128],
  ["fc00::", 7],
]);

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.com",
  "metadata.tencentyun.com",
  "metadata.platformequinix.com",
]);

const PRIVATE_HOSTNAME_SUFFIXES = [".local", ".lan", ".home.arpa", ".ts.net"];

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

/** Extract an embedded IPv4 address from IPv4-mapped (`::ffff:...`), SIIT (`::ffff:0:...`), NAT64 (`64:ff9b::...`), or IPv4-compatible (`::...`) IPv6 notation. */
function extractEmbeddedIpv4(ipv6: string): string | null {
  try {
    const normalized = new URL(`http://[${ipv6}]`).hostname.slice(1, -1).toLowerCase();
    const match = /^(?:::ffff:(?:0:)?|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
    if (!match) return null;
    const high = parseInt(match[1]!, 16);
    const low = parseInt(match[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  } catch {
    return null;
  }
}

export type IpClassification = "blocked" | "local-or-private" | "public";

/**
 * Classify an IP address for custom transcription endpoints:
 * - `"blocked"`: link-local/cloud metadata (`169.254.169.254`, `fe80::/10`, `fd00:ec2::254`, `100.100.100.200`), unspecified, multicast.
 * - `"local-or-private"`: loopback (`127.0.0.0/8`, `::1`), RFC1918 private LAN, ULA, Tailscale CGNAT (allowed over http or https).
 * - `"public"`: globally routable public IPs (allowed over https only).
 */
export function classifyTranscriptionIp(rawIp: string): IpClassification {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (net.isIPv4(ip)) {
    if (BLOCKED_V4.check(ip, "ipv4")) return "blocked";
    if (LOCAL_OR_PRIVATE_V4.check(ip, "ipv4")) return "local-or-private";
    return "public";
  }
  if (net.isIPv6(ip)) {
    const embedded = extractEmbeddedIpv4(ip);
    if (embedded) return classifyTranscriptionIp(embedded);
    if (BLOCKED_V6.check(ip, "ipv6")) return "blocked";
    if (LOCAL_OR_PRIVATE_V6.check(ip, "ipv6")) return "local-or-private";
    return "public";
  }
  return "blocked";
}

function isLocalOrPrivateHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  // Single-label local LAN hostnames (e.g. `http://whisper-box:8000`) excluding metadata aliases.
  if (!lower.includes(".") && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(lower) && !BLOCKED_METADATA_HOSTS.has(lower)) {
    return true;
  }
  return false;
}

export type ValidatedTranscriptionUrl = {
  baseUrl: string;
  endpointUrl: string;
  hostname: string;
  isLocalOrPrivate: boolean;
};

/**
 * Validate and normalize a custom OpenAI-compatible transcription base URL:
 * - Blocks metadata IPs (`169.254.169.254`, `fe80::`, `fd00:ec2::254`, `100.100.100.200`) and metadata hostnames.
 * - Allows `http://` and `https://` for explicit loopback and private LAN / Tailscale hosts (self-hosted Whisper).
 * - Requires `https://` for public internet hosts (Groq, OpenAI, hosted Whisper).
 * - Normalizes the transcription endpoint to end in `/v1/audio/transcriptions` (or `/audio/transcriptions` if `/v1` is already present).
 */
export function validateTranscriptionBaseUrl(raw: unknown): ValidatedTranscriptionUrl {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2_048) {
    throw httpError(400, "Provide a valid transcription base URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw httpError(400, "Transcription base URL must be a valid http:// or https:// URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw httpError(400, "Transcription base URL must start with http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw httpError(400, "Do not put credentials in the transcription URL. Use the API key field instead.");
  }
  if (parsed.search || parsed.hash) {
    throw httpError(400, "Transcription base URL cannot include a query string or fragment.");
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(raw)) {
    throw httpError(400, "Transcription base URL cannot contain path traversal segments.");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    throw httpError(400, "That transcription host is blocked for security reasons.");
  }

  let isLocalOrPrivate = false;
  if (net.isIP(host)) {
    const kind = classifyTranscriptionIp(host);
    if (kind === "blocked") {
      throw httpError(400, "Link-local and cloud metadata addresses are not allowed.");
    }
    isLocalOrPrivate = kind === "local-or-private";
  } else {
    isLocalOrPrivate = isLocalOrPrivateHostname(host);
  }

  if (parsed.protocol === "http:" && !isLocalOrPrivate) {
    throw httpError(400, "Public transcription endpoints must use https://. Plain http:// is only allowed for localhost or private LAN hosts.");
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const baseUrl = `${parsed.origin}${cleanPath}`;
  let endpointPath: string;
  if (/\/audio\/transcriptions$/i.test(cleanPath)) {
    endpointPath = cleanPath;
  } else if (/\/v1$/i.test(cleanPath)) {
    endpointPath = `${cleanPath}/audio/transcriptions`;
  } else {
    endpointPath = `${cleanPath}/v1/audio/transcriptions`;
  }

  return {
    baseUrl,
    endpointUrl: `${parsed.origin}${endpointPath}`,
    hostname: host,
    isLocalOrPrivate,
  };
}

export type HostResolver = (hostname: string, options: { all: true }) => Promise<{ address: string; family?: number }[]>;

/**
 * Re-check a transcription URL right before sending audio by resolving DNS and verifying every
 * returned IP is allowed (prevents DNS rebinding to `169.254.169.254` or plain-HTTP egress to public IPs).
 */
export async function assertSafeTranscriptionTarget(
  rawUrl: string,
  resolve: HostResolver = lookup,
): Promise<ValidatedTranscriptionUrl> {
  const validated = validateTranscriptionBaseUrl(rawUrl);
  const parsed = new URL(validated.endpointUrl);

  if (net.isIP(validated.hostname)) {
    const kind = classifyTranscriptionIp(validated.hostname);
    if (kind === "blocked") throw httpError(403, "Transcription host resolved to a blocked address.");
    if (parsed.protocol === "http:" && kind !== "local-or-private") {
      throw httpError(403, "Plain http:// transcription endpoints must resolve to localhost or private LAN addresses.");
    }
    return validated;
  }

  let addresses: { address: string; family?: number }[];
  try {
    addresses = await resolve(validated.hostname, { all: true });
  } catch {
    throw httpError(502, "Couldn't resolve the transcription server hostname.");
  }
  if (!addresses.length) {
    throw httpError(502, "Couldn't resolve the transcription server hostname.");
  }

  for (const { address } of addresses) {
    const kind = classifyTranscriptionIp(address);
    if (kind === "blocked") {
      throw httpError(403, "Transcription host resolved to a blocked link-local or metadata address.");
    }
    if (parsed.protocol === "http:" && kind !== "local-or-private") {
      throw httpError(403, "Plain http:// transcription endpoints must resolve only to localhost or private LAN addresses.");
    }
  }

  return validated;
}

// ---------- Multi-language hints & OpenAI-compatible FormData ----------

function canonicalizeBcp47(tag: string): string {
  const parts = tag.split("-");
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 2 && /^[a-z]{2}$/i.test(part)) return part.toUpperCase();
      if (part.length === 4 && /^[a-z]{4}$/i.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
      return part.toLowerCase();
    })
    .join("-");
}

/**
 * Normalize single or multi-language hints (e.g. `["pt-BR", "en"]`, `"es, en"`, `"pt-BR,en-US"`).
 * Returns canonical BCP-47 tags and deduplicated ISO-639 primary language codes.
 */
export function normalizeTranscriptionLanguages(input: string | readonly string[] | undefined | null): {
  bcp47: string[];
  iso: string[];
} {
  if (!input) return { bcp47: [], iso: [] };
  const rawList = Array.isArray(input) ? input : String(input).split(/[,;\s]+/);
  const bcp47: string[] = [];
  const iso: string[] = [];
  const seenBcp = new Set<string>();
  const seenIso = new Set<string>();

  for (const entry of rawList) {
    const trimmed = String(entry ?? "").trim();
    if (!trimmed) continue;
    if (!BCP47_RE.test(trimmed)) {
      throw httpError(400, `Invalid language tag "${trimmed}". Use BCP-47 tags like pt-BR, es, or en.`);
    }
    const canon = canonicalizeBcp47(trimmed);
    const primary = canon.split("-")[0]!.toLowerCase();
    if (!seenBcp.has(canon)) {
      seenBcp.add(canon);
      bcp47.push(canon);
    }
    if (!seenIso.has(primary)) {
      seenIso.add(primary);
      iso.push(primary);
    }
    if (bcp47.length >= MAX_LANGUAGES) break;
  }

  return { bcp47, iso };
}

/**
 * Build an OpenAI-compatible multipart `/v1/audio/transcriptions` payload:
 * - Single language: sets `language` to its ISO-639 code.
 * - Multi-language (e.g. mixed `pt-BR`/`en` or `es`/`en`): omits the single-language lock so
 *   Whisper/Groq/Faster-Whisper can code-switch freely, appends `languages[]` for multi-lang
 *   compatible servers, and includes a concise spoken-language `prompt` bias hint.
 */
export function buildTranscriptionFormData(
  wav: Buffer,
  {
    model,
    languages = [],
    prompt = "",
  }: {
    model: string;
    languages?: readonly string[];
    prompt?: string;
  },
): FormData {
  const hints = normalizeTranscriptionLanguages(languages);
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
  form.set("model", model);
  form.set("response_format", "json");

  if (hints.iso.length === 1) {
    form.set("language", hints.iso[0]!);
    if (prompt.trim()) form.set("prompt", prompt.trim());
  } else if (hints.iso.length > 1) {
    for (const code of hints.iso) form.append("languages[]", code);
    const multiHint = `Mixed-language dictation (${hints.bcp47.join(", ")}). Preserve code-switching accurately.`;
    form.set("prompt", prompt.trim() ? `${prompt.trim()} ${multiHint}` : multiHint);
  } else if (prompt.trim()) {
    form.set("prompt", prompt.trim());
  }

  return form;
}

// ---------- Encrypted settings store + transcription client ----------

type StoredCustomConfig = {
  enabled: boolean;
  baseUrl: string;
  model: string;
  languages: string[];
  prompt: string;
  apiKey?: string;
};

export type CustomTranscriptionView = {
  enabled: boolean;
  baseUrl: string;
  endpointUrl: string | null;
  model: string;
  languages: string[];
  prompt: string;
  hasApiKey: boolean;
};

export type CustomTranscriptionPatch = {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  languages?: string | string[];
  prompt?: string;
  /** Optional API key (empty string or null clears the stored key; local Whisper needs none). */
  apiKey?: string | null;
};

const DEFAULT_STORED: StoredCustomConfig = {
  enabled: false,
  baseUrl: "",
  model: "whisper-large-v3-turbo",
  languages: [],
  prompt: "",
};

function sanitizeApiKey(raw: unknown): string | undefined {
  if (raw === null) return undefined;
  if (typeof raw !== "string") throw httpError(400, "API key must be text.");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 512 || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw httpError(400, "That API key doesn't look right.");
  }
  return trimmed;
}

function sanitizeModel(raw: unknown): string {
  if (typeof raw !== "string") throw httpError(400, "Model name must be text.");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_CHARS || !MODEL_RE.test(trimmed)) {
    throw httpError(400, "Enter a valid transcription model name.");
  }
  return trimmed;
}

export function createCustomTranscriptionConfig({
  file,
  keyFile,
  fetch: request = globalThis.fetch,
  lookup: resolve = lookup,
}: {
  file: string;
  keyFile: string;
  fetch?: typeof globalThis.fetch;
  lookup?: HostResolver;
}) {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T,>(task: () => Promise<T>) => {
    const next = queue.then(task, task);
    queue = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  async function load(): Promise<StoredCustomConfig> {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_STORED);
      throw error;
    }
    const saved = decrypt(await loadOrCreateKey(keyFile), JSON.parse(text) as VaultEnvelope) as unknown as Partial<StoredCustomConfig>;
    return {
      enabled: Boolean(saved.enabled),
      baseUrl: typeof saved.baseUrl === "string" ? saved.baseUrl : "",
      model: typeof saved.model === "string" && saved.model ? saved.model : DEFAULT_STORED.model,
      languages: Array.isArray(saved.languages) ? saved.languages.filter((item): item is string => typeof item === "string") : [],
      prompt: typeof saved.prompt === "string" ? saved.prompt : "",
      ...(typeof saved.apiKey === "string" && saved.apiKey ? { apiKey: saved.apiKey } : {}),
    };
  }

  async function save(stored: StoredCustomConfig): Promise<void> {
    await writeAtomic(file, JSON.stringify(encrypt(await loadOrCreateKey(keyFile), stored)));
  }

  function view(stored: StoredCustomConfig): CustomTranscriptionView {
    let endpointUrl: string | null = null;
    if (stored.baseUrl) {
      try {
        endpointUrl = validateTranscriptionBaseUrl(stored.baseUrl).endpointUrl;
      } catch {
        endpointUrl = null;
      }
    }
    return {
      enabled: stored.enabled,
      baseUrl: stored.baseUrl,
      endpointUrl,
      model: stored.model,
      languages: [...stored.languages],
      prompt: stored.prompt,
      hasApiKey: Boolean(stored.apiKey),
    };
  }

  async function status(): Promise<CustomTranscriptionView> {
    return view(await load());
  }

  function update(patch: CustomTranscriptionPatch): Promise<CustomTranscriptionView> {
    return serial(async () => {
      const stored = await load();

      if (patch.baseUrl !== undefined) {
        if (typeof patch.baseUrl === "string" && patch.baseUrl.trim() === "") {
          stored.baseUrl = "";
        } else {
          const validated = validateTranscriptionBaseUrl(patch.baseUrl);
          stored.baseUrl = validated.baseUrl;
        }
      }

      if (patch.model !== undefined) {
        stored.model = sanitizeModel(patch.model);
      }

      if (patch.languages !== undefined) {
        stored.languages = normalizeTranscriptionLanguages(patch.languages).bcp47;
      }

      if (patch.prompt !== undefined) {
        if (typeof patch.prompt !== "string") throw httpError(400, "Prompt must be text.");
        stored.prompt = patch.prompt.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim().slice(0, MAX_PROMPT_CHARS);
      }

      if (patch.apiKey !== undefined) {
        const cleaned = sanitizeApiKey(patch.apiKey);
        if (cleaned) stored.apiKey = cleaned;
        else delete stored.apiKey;
      }

      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== "boolean") throw httpError(400, "enabled must be true or false.");
        stored.enabled = patch.enabled;
      }

      if (stored.enabled) {
        if (!stored.baseUrl) throw httpError(400, "Set a transcription base URL before enabling custom transcription.");
        validateTranscriptionBaseUrl(stored.baseUrl);
        sanitizeModel(stored.model);
      }

      await save(stored);
      return view(stored);
    });
  }

  async function transcribe(wav: Buffer, overrideLanguages?: string | readonly string[]): Promise<string> {
    const stored = await load();
    if (!stored.enabled || !stored.baseUrl) {
      throw httpError(409, "Custom transcription is off.");
    }
    if (!wav.length || wav.length > MAX_AUDIO_BYTES) {
      throw httpError(413, "That recording is too long to transcribe.");
    }
    const seconds = wavSeconds(wav);
    if (seconds === null) throw httpError(415, "That recording isn't a WAV file.");
    if (seconds > MAX_LIVE_MS / 1000) throw httpError(413, "That recording is longer than 5 minutes.");

    const target = await assertSafeTranscriptionTarget(stored.baseUrl, resolve);
    const languages = overrideLanguages !== undefined ? normalizeTranscriptionLanguages(overrideLanguages).bcp47 : stored.languages;
    const form = buildTranscriptionFormData(wav, {
      model: stored.model,
      languages,
      prompt: stored.prompt,
    });

    const headers: Record<string, string> = {};
    if (stored.apiKey) headers.authorization = `Bearer ${stored.apiKey}`;

    let res: Response;
    try {
      res = await request(target.endpointUrl, {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const name = (error as Error)?.name;
      throw httpError(502, name === "TimeoutError" ? "Transcription endpoint took too long to respond." : "Couldn't reach the custom transcription endpoint.");
    }

    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = providerMessage((data as { error?: { message?: unknown } } | null)?.error?.message);
      const suffix = detail ? `: ${detail}` : "";
      if (res.status === 401 || res.status === 403) {
        throw httpError(502, `Transcription endpoint rejected the API key${suffix}`);
      }
      if (res.status === 429) {
        throw httpError(502, `Transcription endpoint is rate limiting requests${suffix}`);
      }
      throw httpError(502, `Transcription endpoint returned HTTP ${res.status}${suffix}`);
    }

    const text = (data as { text?: unknown } | null)?.text;
    if (typeof text !== "string") throw httpError(502, "Transcription endpoint returned no transcript.");
    return text.trim();
  }

  return { status, update, transcribe };
}

export type CustomTranscriptionConfig = ReturnType<typeof createCustomTranscriptionConfig>;

// ---------- Composable route factory (ready for Wave 1+ wiring without touching gateway.mts) ----------

export type TranscriptionConfigRoutesOptions = {
  config: CustomTranscriptionConfig;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  requireJson: (req: IncomingMessage) => void;
  authed?: (req: IncomingMessage) => Promise<boolean> | boolean;
  checkOrigin?: (req: IncomingMessage) => boolean;
};

/**
 * Composable HTTP routes for custom OpenAI-compatible transcription configuration:
 * - `GET /api/voice/custom-transcription`
 * - `PUT /api/voice/custom-transcription`
 */
export function createTranscriptionConfigRoutes({
  config,
  send,
  readBody,
  requireJson,
  authed,
  checkOrigin,
}: TranscriptionConfigRoutesOptions) {
  const router = createRouter();

  const run = (mutate: boolean, handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    if (authed && !(await authed(ctx.req))) {
      return send(ctx.res, 401, { error: "Sign in to Threebot first." }, { "cache-control": "no-store" });
    }
    if (mutate && checkOrigin && !checkOrigin(ctx.req)) {
      return send(ctx.res, 403, { error: "Cross-origin transcription settings requests are not allowed." }, { "cache-control": "no-store" });
    }
    try {
      return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status === 500 ? "Something went wrong saving transcription settings." : String((error as Error).message);
      return send(ctx.res, status, { error: message }, { "cache-control": "no-store" });
    }
  };

  router.get("/api/voice/custom-transcription", run(false, () => config.status()));
  router.put(
    "/api/voice/custom-transcription",
    run(true, async ({ req }) => {
      requireJson(req);
      const body = await readBody(req, 16 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw httpError(400, "Send transcription settings as a JSON object.");
      }
      return config.update(body as CustomTranscriptionPatch);
    }),
  );

  return { handle: router.handle };
}
