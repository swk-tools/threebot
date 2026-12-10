// Standalone /mcp/executor gateway proxy route.
// Bots authenticate with a short-lived per-bot workspace token (e.g. from McpTokenBroker)
// instead of holding the real Executor secret in .env or workspace MCP configs (Kinbot #174).
// The gateway injects the upstream Executor credential, enforces per-bot elicitation_mode
// from gateway-owned policy, blocks remote/tunneled access, and scrubs the upstream secret
// from responses so it can never leak back into a bot workspace.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { isDirectLocalRequest } from "../auth-limiter.mts";
import type { ExecutorApproval } from "../bot-policy.mts";
import { bearerToken } from "../bot-token.mts";
import { executorCredential, type ExecutorElicitationMode, type ExecutorProfile } from "../executor-config.mts";
import type { McpTokenBroker } from "../mcp-token-broker.mts";
import { createStreamMasker } from "../secret-mask.mts";
import { createRouter } from "./router.mts";

export const DEFAULT_EXECUTOR_PROXY_PATH = "/mcp/executor";
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
const ALLOWED_METHODS = new Set(["POST", "GET", "DELETE"]);

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
  "retry-after",
] as const;

export interface ExecutorProxyAuth {
  botSlug: string;
  runId?: string | null;
}

export interface ExecutorProxyAuditEvent {
  botSlug: string;
  runId: string | null;
  method: string;
  status: number;
  durationMs: number;
  backend: ExecutorProfile["kind"];
  elicitationMode?: ExecutorElicitationMode;
}

export interface ExecutorProxyOptions {
  /** Route path served by the gateway. Defaults to "/mcp/executor". */
  routePath?: string;
  /** Returns the active Executor profile, or null when Executor is disabled. */
  getProfile: () => ExecutorProfile | null | undefined | Promise<ExecutorProfile | null | undefined>;
  /** Resolve the real upstream Executor bearer secret (defaults to executorCredential). */
  resolveCredential?: (profile: ExecutorProfile) => string | Promise<string>;
  /** Short-lived MCP token broker used to verify bot bearer tokens (alternative to verifyToken). */
  broker?: Pick<McpTokenBroker, "verify">;
  /** Custom bot workspace token verifier (takes precedence over `broker` when both are provided). */
  verifyToken?: (token: string) => ExecutorProxyAuth | null | Promise<ExecutorProxyAuth | null>;
  /** Resolve gateway-owned per-bot executor approval ("ask" -> "model", "automatic" -> "automatic"). */
  getBotApproval?: (botSlug: string) => ExecutorApproval | undefined | Promise<ExecutorApproval | undefined>;
  /** Optional audit callback (never receives credentials). */
  onProxyCall?: (event: ExecutorProxyAuditEvent) => void;
  /** Override fetch implementation for unit tests. */
  fetchImpl?: typeof globalThis.fetch;
  /** Maximum POST request body bytes. Defaults to 4 MiB. */
  maxBodyBytes?: number;
  /** Upstream response-headers timeout in milliseconds. Defaults to 60s. */
  timeoutMs?: number;
  /** Scrub the real upstream Executor secret from streamed responses. Defaults to true. */
  scrubUpstreamSecret?: boolean;
  /** Allow non-loopback requests only in explicitly opted-in setups. Defaults to false. */
  allowRemote?: boolean;
}

/**
 * Build the MCP server definition written into a bot's workspace config.
 * Contains ONLY the local gateway proxy URL and short-lived per-bot workspace token,
 * never the real Executor secret or upstream URL.
 */
export function executorProxyMcpDefinition({
  proxyUrl,
  token,
}: {
  proxyUrl: string;
  token: string;
}): { type: "http"; url: string; headers: { Authorization: string } } {
  return {
    type: "http",
    url: proxyUrl,
    headers: {
      Authorization: `Bearer ${token}`,
    },
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request body too large."), { status: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function buildUpstreamUrl(
  profile: ExecutorProfile,
  approval: ExecutorApproval | undefined,
): { url: string; elicitationMode?: ExecutorElicitationMode } {
  const elicitationMode: ExecutorElicitationMode | undefined =
    approval === "automatic" ? "automatic" : approval === "ask" ? "model" : undefined;
  const parsed = new URL(profile.mcpUrl);
  // Gateway policy owns elicitation_mode; client query parameters are never forwarded.
  if (elicitationMode) {
    parsed.searchParams.set("elicitation_mode", elicitationMode);
  }
  return { url: parsed.href.replace(/\/$/, ""), elicitationMode };
}

function isTextualContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase();
  return (
    normalized.includes("application/json") ||
    normalized.includes("text/") ||
    normalized.includes("+json") ||
    normalized.includes("event-stream")
  );
}

async function streamScrubbedResponse(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  realSecret: string,
  isSse: boolean,
): Promise<void> {
  const nodeStream = Readable.fromWeb(body as unknown as NodeReadableStream<Uint8Array>);
  const decoder = new TextDecoder("utf-8");
  const masker = createStreamMasker({
    secrets: [realSecret],
    minLength: 4,
    includeUrlEncoded: true,
    patterns: false,
  });

  const writeChunk = (text: string): Promise<void> => {
    if (!text || res.destroyed || res.writableEnded) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const ok = res.write(text, "utf8", (err) => {
        if (err) reject(err);
      });
      if (ok) resolve();
      else res.once("drain", resolve);
    });
  };

  for await (const chunk of nodeStream) {
    if (res.destroyed || res.writableEnded) {
      nodeStream.destroy();
      return;
    }
    const text = decoder.decode(chunk as Uint8Array, { stream: true });
    if (!text) continue;
    let out = masker.push(text);
    // Single-line bearer secrets cannot cross a newline; flush immediately at SSE event boundaries.
    if (isSse && !realSecret.includes("\n") && text.endsWith("\n")) {
      out += masker.flush();
    }
    if (out) await writeChunk(out);
  }

  const tail = decoder.decode();
  const finalOut = (tail ? masker.push(tail) : "") + masker.flush();
  if (finalOut) await writeChunk(finalOut);
  if (!res.destroyed && !res.writableEnded) res.end();
}

/**
 * Create a standalone router handling `/mcp/executor` for bot MCP calls.
 */
export function createExecutorProxyRoutes(options: ExecutorProxyOptions) {
  const routePath = (options.routePath ?? DEFAULT_EXECUTOR_PROXY_PATH).replace(/\/+$/, "") || DEFAULT_EXECUTOR_PROXY_PATH;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxBodyBytes = Math.max(1024, Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES));
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS));
  const scrubUpstreamSecret = options.scrubUpstreamSecret ?? true;
  const allowRemote = options.allowRemote ?? false;
  const resolveCredential = options.resolveCredential ?? ((profile: ExecutorProfile) => executorCredential(profile));

  const verifyToken =
    options.verifyToken ??
    (options.broker
      ? (raw: string): ExecutorProxyAuth | null => {
          const verified = options.broker!.verify(raw);
          return verified ? { botSlug: verified.botSlug, runId: verified.runId } : null;
        }
      : null);

  if (!verifyToken) {
    throw new Error("createExecutorProxyRoutes requires either `verifyToken` or `broker`.");
  }

  const routeRegex = new RegExp(`^${routePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?$`);
  const router = createRouter();

  router.any(routeRegex, async ({ req, res }) => {
    const startedAt = Date.now();

    // 1. Restrict to direct loopback requests (refuse tunnels, reverse proxies, and DNS rebinding).
    if (!allowRemote && !isDirectLocalRequest(req)) {
      return sendJson(res, 403, { error: "The Executor MCP proxy only accepts direct local requests." });
    }

    // 2. Verify short-lived per-bot workspace bearer token.
    const rawToken = bearerToken(req.headers.authorization);
    const auth = rawToken ? await Promise.resolve(verifyToken(rawToken)).catch(() => null) : null;
    if (!auth || !auth.botSlug) {
      return sendJson(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
    }

    // 3. Enforce Streamable HTTP MCP methods.
    const method = (req.method ?? "GET").toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      return sendJson(res, 405, { error: "Method not allowed" }, { allow: "POST, GET, DELETE" });
    }

    // 4. Resolve active Executor profile & server-side credential.
    let profile: ExecutorProfile | null | undefined;
    let realSecret = "";
    try {
      profile = await options.getProfile();
      if (profile) {
        realSecret = String(await resolveCredential(profile)).trim();
      }
    } catch {
      return sendJson(res, 503, { error: "Executor credential is unavailable." });
    }
    if (!profile || !realSecret) {
      return sendJson(res, 503, { error: "Executor is not configured." });
    }

    // 5. Read bounded request body for POST before hitting upstream.
    let bodyBuffer: Buffer | undefined;
    if (method === "POST") {
      try {
        bodyBuffer = await readRawBody(req, maxBodyBytes);
      } catch (error) {
        const status = Number((error as { status?: number }).status) || 400;
        return sendJson(res, status, {
          error: status === 413 ? "Request body too large." : "Could not read request body.",
        });
      }
    }

    // 6. Build upstream URL with gateway-owned elicitation_mode (ignoring any client query params).
    const approval = options.getBotApproval ? await options.getBotApproval(auth.botSlug) : undefined;
    const { url: upstreamUrl, elicitationMode } = buildUpstreamUrl(profile, approval);

    // 7. Build allowlisted upstream headers with the real Executor secret.
    const upstreamHeaders: Record<string, string> = {
      authorization: `Bearer ${realSecret}`,
      ...(profile.kind === "cloud" ? { "x-executor-organization": profile.organization } : {}),
    };
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string" && value.trim()) {
        upstreamHeaders[name] = value;
      } else if (Array.isArray(value) && value.length > 0) {
        upstreamHeaders[name] = value.join(", ");
      }
    }

    // 8. Proxy request upstream with abort & header timeout handling.
    const controller = new AbortController();
    let clientAborted = false;
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAborted = true;
        controller.abort();
      }
    };
    res.once("close", onClientClose);

    const headerTimer = setTimeout(() => controller.abort(), timeoutMs);
    let upstream: Response;
    try {
      upstream = await fetchImpl(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      clearTimeout(headerTimer);
      res.off("close", onClientClose);
      if (clientAborted) return;
      options.onProxyCall?.({
        botSlug: auth.botSlug,
        runId: auth.runId ?? null,
        method,
        status: 502,
        durationMs: Date.now() - startedAt,
        backend: profile.kind,
        elicitationMode,
      });
      return sendJson(res, 502, { error: "Executor upstream is unreachable." });
    }
    clearTimeout(headerTimer);

    try {
      // Never relay raw upstream 401/5xx bodies, which may contain upstream auth errors or echoed secrets.
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => {});
        options.onProxyCall?.({
          botSlug: auth.botSlug,
          runId: auth.runId ?? null,
          method,
          status: 502,
          durationMs: Date.now() - startedAt,
          backend: profile.kind,
          elicitationMode,
        });
        return sendJson(res, 502, { error: "Executor rejected the gateway access token." });
      }
      if (upstream.status >= 500) {
        await upstream.body?.cancel().catch(() => {});
        options.onProxyCall?.({
          botSlug: auth.botSlug,
          runId: auth.runId ?? null,
          method,
          status: 502,
          durationMs: Date.now() - startedAt,
          backend: profile.kind,
          elicitationMode,
        });
        return sendJson(res, 502, { error: "Executor upstream encountered an error." });
      }

      if (res.destroyed || res.writableEnded) {
        await upstream.body?.cancel().catch(() => {});
        return;
      }

      const responseHeaders: OutgoingHttpHeaders = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }

      const contentType = upstream.headers.get("content-type") ?? "";
      const isSse = contentType.toLowerCase().includes("text/event-stream");

      res.writeHead(upstream.status, responseHeaders);

      if (!upstream.body || upstream.status === 204) {
        res.end();
      } else if (scrubUpstreamSecret && isTextualContentType(contentType)) {
        await streamScrubbedResponse(upstream.body, res, realSecret, isSse);
      } else {
        const source = Readable.fromWeb(upstream.body as unknown as NodeReadableStream<Uint8Array>);
        for await (const chunk of source) {
          if (res.destroyed || res.writableEnded) {
            source.destroy();
            break;
          }
          res.write(chunk);
        }
        if (!res.destroyed && !res.writableEnded) res.end();
      }

      options.onProxyCall?.({
        botSlug: auth.botSlug,
        runId: auth.runId ?? null,
        method,
        status: upstream.status,
        durationMs: Date.now() - startedAt,
        backend: profile.kind,
        elicitationMode,
      });
    } catch {
      if (!clientAborted && !res.headersSent) {
        sendJson(res, 502, { error: "Executor proxy stream failed." });
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } finally {
      res.off("close", onClientClose);
    }
  });

  return {
    routePath,
    handle: router.handle,
  };
}
