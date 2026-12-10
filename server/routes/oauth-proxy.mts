// Mobile OAuth PKCE callback proxy: /api/oauth/pkce/start, /api/oauth/callback, /api/oauth/pkce/:state.
//
// Solves the mobile OAuth `127.0.0.1` dead-end: when a user signs into an MCP server or OAuth
// provider from a phone over Tailscale (`*.ts.net`) or Cloudflare Tunnel/Access, the gateway
// supplies its active remote HTTPS origin as `redirect_uri`, tracks cryptographic `state` and
// S256 PKCE `code_verifier` in memory (10-minute TTL, single-use), and completes or forwards the
// callback locally without bouncing the phone browser to `127.0.0.1`.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { sameOriginRequest } from "../request-origin.mts";
import { safeEqual } from "../safe-equal.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

export const DEFAULT_OAUTH_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_OAUTH_FLOWS = 256;
export const OAUTH_CALLBACK_PATH = "/api/oauth/callback";

const LOOPBACK_PEER_RE = /^(127\.|::1$|::ffff:127\.)/;
const PROVIDER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const STATE_RE = /^[A-Za-z0-9_-]{32,128}$/;
const TAILSCALE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/i;
const QUICK_TUNNEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/i;
const PUBLIC_FQDN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const OAUTH_ERROR_CODE_RE = /^[a-z0-9_.-]{1,64}$/i;

function httpError(status: number, message: string, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/** Generate a 256-bit RFC 7636 PKCE `code_verifier` (43 base64url characters). */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** Compute an RFC 7636 S256 `code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))`. */
export function computeCodeChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

/** Generate a 256-bit cryptographic OAuth `state` nonce. */
export function generateOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Only same-origin relative app paths (e.g. `/settings/mcp` or `/?tab=apps`) are accepted for
 * post-callback navigation. Blocks scheme-relative (`//evil.com`), backslash (`/\evil.com`),
 * absolute URLs, and header-injection control characters.
 */
export function isSafeReturnPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (/[\\\r\n\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const resolved = new URL(value, "https://threebot.invalid");
    return resolved.origin === "https://threebot.invalid" && resolved.pathname.startsWith("/");
  } catch {
    return false;
  }
}

/**
 * Validate a local loopback OAuth callback URL (`http://127.0.0.1:<port>/...` or
 * `http://localhost:<port>/...`) that the gateway is allowed to forward a completed callback to.
 * Never permits non-loopback hosts, credentials, or non-HTTP schemes.
 */
export function parseLoopbackCallbackUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const portNum = parsed.port === "" ? 80 : Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  return parsed;
}

/** Validate an upstream OAuth authorization URL/endpoint (must be HTTPS and never link-local metadata). */
export function parseAuthorizationUrl(value: unknown, { allowHttpLoopback = false }: { allowHttpLoopback?: boolean } = {}): URL | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "169.254.169.254" || host.startsWith("169.254.") || host === "metadata.google.internal") return null;
  if (parsed.protocol === "https:") return parsed;
  if (allowHttpLoopback && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(host)) return parsed;
  return null;
}

export type ResolveOriginOptions = {
  isHttps?: (req: IncomingMessage) => boolean;
  /** Explicit allowlist of trusted origins (e.g. Cloudflare Access domain, Tailscale Serve URL). */
  allowedOrigins?: ReadonlySet<string>;
  /** Permit loopback HTTP origins (`http://127.0.0.1:<port>` / `http://localhost:<port>`) for local dev/tests. */
  allowLoopback?: boolean;
  /** Trust valid public HTTPS hosts forwarded through a local `cloudflared` proxy carrying `cf-ray`. */
  trustCloudflareProxy?: boolean;
};

function isLoopbackPeer(req: IncomingMessage): boolean {
  const peer = req.socket?.remoteAddress ?? "";
  return LOOPBACK_PEER_RE.test(peer);
}

function defaultIsHttps(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true;
  if (!isLoopbackPeer(req)) return false;
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",").pop()?.trim().toLowerCase();
  return proto === "https";
}

function normalizedAllowedOrigins(allowed?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  if (!allowed) return out;
  for (const item of allowed) {
    try {
      const parsed = new URL(item);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") out.add(parsed.origin);
    } catch {
      /* ignore invalid entries */
    }
  }
  return out;
}

/**
 * Derive and strictly validate the active gateway origin for OAuth `redirect_uri`.
 *
 * Accepts:
 * - Explicit `allowedOrigins` (e.g. Cloudflare Access / configured public origin),
 * - Tailscale MagicDNS HTTPS hosts (`*.ts.net`),
 * - Cloudflare Quick Tunnel HTTPS hosts (`*.trycloudflare.com`),
 * - Cloudflare Access/Tunnel HTTPS FQDNs arriving via loopback `cloudflared` with `cf-ray` (when enabled),
 * - Loopback HTTP hosts only when `allowLoopback: true`.
 *
 * Rejects arbitrary/untrusted `Host` headers and ignores spoofed `X-Forwarded-Host` from non-loopback peers.
 */
export function resolveProxyOrigin(req: IncomingMessage, options: ResolveOriginOptions = {}): string | null {
  const loopbackPeer = isLoopbackPeer(req);
  const forwardedHost = loopbackPeer
    ? String(req.headers["x-forwarded-host"] ?? "").split(",").pop()?.trim() ?? ""
    : "";
  const rawHost = (forwardedHost || String(req.headers.host ?? "")).trim();
  if (!rawHost || rawHost.length > 255 || /[\s/@\\?#\x00-\x1f\x7f]/.test(rawHost)) return null;

  const https = options.isHttps ? options.isHttps(req) : defaultIsHttps(req);
  const scheme = https ? "https" : "http";
  let parsed: URL;
  try {
    parsed = new URL(`${scheme}://${rawHost}`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;

  const allowed = normalizedAllowedOrigins(options.allowedOrigins);
  if (allowed.has(parsed.origin)) {
    if (parsed.protocol === "https:" || (options.allowLoopback && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))) {
      return parsed.origin;
    }
    return null;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") {
    if (TAILSCALE_HOST_RE.test(hostname) || QUICK_TUNNEL_HOST_RE.test(hostname)) return parsed.origin;
    if (options.trustCloudflareProxy !== false && loopbackPeer && req.headers["cf-ray"] && PUBLIC_FQDN_RE.test(hostname)) {
      return parsed.origin;
    }
    return null;
  }

  if (options.allowLoopback && LOOPBACK_HOSTS.has(hostname)) return parsed.origin;
  return null;
}

// ---------- In-memory single-use PKCE state store ----------

export type OAuthPkceTransaction = {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  provider: string;
  origin: string;
  redirectUri: string;
  localCallbackUrl: string | null;
  upstreamState: string | null;
  returnPath: string | null;
  sessionId: string | null;
  createdAt: number;
  expiresAt: number;
};

export type CreateTransactionInput = {
  provider: string;
  origin: string;
  redirectUri: string;
  localCallbackUrl?: string | null;
  upstreamState?: string | null;
  returnPath?: string | null;
  sessionId?: string | null;
};

export type ConsumeTransactionResult =
  | { ok: true; transaction: OAuthPkceTransaction }
  | { ok: false; reason: "invalid_state" | "not_found" | "expired" | "origin_mismatch" | "session_mismatch" };

export type OAuthPkceStoreOptions = {
  ttlMs?: number;
  maxPending?: number;
  now?: () => number;
};

export function createOAuthPkceStore(options: OAuthPkceStoreOptions = {}) {
  const ttlMs = options.ttlMs ?? DEFAULT_OAUTH_TTL_MS;
  const maxPending = options.maxPending ?? MAX_PENDING_OAUTH_FLOWS;
  const now = options.now ?? Date.now;
  const pending = new Map<string, OAuthPkceTransaction>();

  function prune(at = now()): void {
    for (const [key, entry] of pending) {
      if (entry.expiresAt <= at) pending.delete(key);
    }
  }

  function create(input: CreateTransactionInput): OAuthPkceTransaction {
    const at = now();
    prune(at);
    if (pending.size >= maxPending) {
      throw httpError(429, "Too many pending OAuth sign-ins. Finish or cancel an existing sign-in first.", "too_many_flows");
    }
    const state = generateOAuthState();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = computeCodeChallenge(codeVerifier);
    const tx: OAuthPkceTransaction = {
      state,
      codeVerifier,
      codeChallenge,
      codeChallengeMethod: "S256",
      provider: input.provider,
      origin: input.origin,
      redirectUri: input.redirectUri,
      localCallbackUrl: input.localCallbackUrl ?? null,
      upstreamState: input.upstreamState ?? null,
      returnPath: input.returnPath ?? null,
      sessionId: input.sessionId ?? null,
      createdAt: at,
      expiresAt: at + ttlMs,
    };
    pending.set(state, tx);
    return { ...tx };
  }

  /**
   * Validate and atomically consume a pending PKCE transaction (single-use).
   * Uses constant-time state matching and verifies origin + optional session binding before deleting.
   */
  function consume(state: string, expected: { origin: string; sessionId?: string | null }): ConsumeTransactionResult {
    if (!STATE_RE.test(state)) return { ok: false, reason: "invalid_state" };
    const at = now();
    prune(at);

    let matchedKey: string | null = null;
    let matchedEntry: OAuthPkceTransaction | null = null;
    for (const [key, entry] of pending) {
      if (safeEqual(key, state)) {
        matchedKey = key;
        matchedEntry = entry;
      }
    }
    if (!matchedKey || !matchedEntry) return { ok: false, reason: "not_found" };
    if (matchedEntry.expiresAt <= at) {
      pending.delete(matchedKey);
      return { ok: false, reason: "expired" };
    }
    if (matchedEntry.origin !== expected.origin) {
      return { ok: false, reason: "origin_mismatch" };
    }
    if (matchedEntry.sessionId !== null && !safeEqual(expected.sessionId ?? "", matchedEntry.sessionId)) {
      return { ok: false, reason: "session_mismatch" };
    }

    // Consume immediately before any async completion so replays and races always fail.
    pending.delete(matchedKey);
    return { ok: true, transaction: { ...matchedEntry } };
  }

  function cancel(state: string, sessionId?: string | null): boolean {
    if (!STATE_RE.test(state)) return false;
    prune();
    for (const [key, entry] of pending) {
      if (!safeEqual(key, state)) continue;
      if (entry.sessionId !== null && sessionId !== undefined && !safeEqual(sessionId ?? "", entry.sessionId)) {
        return false;
      }
      pending.delete(key);
      return true;
    }
    return false;
  }

  function size(): number {
    prune();
    return pending.size;
  }

  return { create, consume, cancel, size, clear: () => pending.clear() };
}

export type OAuthPkceStore = ReturnType<typeof createOAuthPkceStore>;

// ---------- Route factory ----------

export type OAuthCallbackCompletion = {
  provider: string;
  code: string;
  /** Upstream state if the flow rewrote a local OAuth URL; otherwise the proxy state. */
  state: string;
  proxyState: string;
  codeVerifier: string;
  redirectUri: string;
  /** Reconstructed local loopback callback URL (with `code` & `state`) when proxying a local flow, or the proxy callback URL. */
  callbackUrl: string;
  localCallbackUrl: string | null;
};

export type OAuthProxyRoutesOptions = {
  authed: (req: IncomingMessage) => Promise<boolean> | boolean;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  requireJson: (req: IncomingMessage) => void;
  isHttps?: (req: IncomingMessage) => boolean;
  allowedOrigins?: ReadonlySet<string>;
  allowLoopback?: boolean;
  trustCloudflareProxy?: boolean;
  /** Optional stable identifier of the authenticated user/session so callbacks stay bound to the starter. */
  sessionId?: (req: IncomingMessage) => Promise<string | null> | string | null;
  /** Custom completion handler (e.g. calling T3's `mcpGateway.signIn.complete` or `provider.mcpSignIn.complete`). */
  completeFlow?: (completion: OAuthCallbackCompletion) => Promise<unknown>;
  /** Local loopback HTTP forwarder when `completeFlow` is omitted and `localCallbackUrl` was provided. */
  forwardLocalCallback?: (localUrl: URL) => Promise<Response>;
  store?: OAuthPkceStore;
  ttlMs?: number;
  now?: () => number;
};

function prefersHtml(req: IncomingMessage): boolean {
  const accept = String(req.headers.accept ?? "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

function appendQueryToPath(relativePath: string, key: string, value: string): string {
  const url = new URL(relativePath, "https://threebot.invalid");
  url.searchParams.set(key, value);
  return `${url.pathname}${url.search}${url.hash}`;
}

async function defaultForwardLocal(localUrl: URL): Promise<Response> {
  // Re-verify loopback right before connecting and forbid following redirects to non-loopback hosts.
  const verified = parseLoopbackCallbackUrl(localUrl.href);
  if (!verified) throw httpError(400, "Local OAuth callback target must be a loopback http:// URL.");
  return fetch(verified.href, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
}

/**
 * Composable HTTP routes for the Phone OAuth PKCE Callback Proxy:
 * - `POST   /api/oauth/pkce/start`  — starts or rewrites an OAuth PKCE flow bound to the active remote HTTPS origin.
 * - `GET    /api/oauth/callback`    — validates auth, origin, and single-use `state`, then completes/forwards locally.
 * - `DELETE /api/oauth/pkce/:state` — cancels a pending flow.
 */
export function createOAuthProxyRoutes(options: OAuthProxyRoutesOptions) {
  const {
    authed,
    send,
    readBody,
    requireJson,
    isHttps,
    allowedOrigins,
    allowLoopback = false,
    trustCloudflareProxy = true,
    sessionId,
    completeFlow,
    forwardLocalCallback = defaultForwardLocal,
    ttlMs = DEFAULT_OAUTH_TTL_MS,
    now = Date.now,
  } = options;

  const store = options.store ?? createOAuthPkceStore({ ttlMs, now });
  const allowedOriginSet = normalizedAllowedOrigins(allowedOrigins);
  const router = createRouter();

  const originOptions: ResolveOriginOptions = {
    isHttps,
    allowedOrigins: allowedOriginSet,
    allowLoopback,
    trustCloudflareProxy,
  };

  const resolveSession = async (req: IncomingMessage): Promise<string | null> => {
    if (!sessionId) return null;
    const value = await sessionId(req);
    return typeof value === "string" && value.length > 0 ? value : null;
  };

  const noStoreHeaders = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  } as const;

  router.post("/api/oauth/pkce/start", async ({ req, res }: RouteContext) => {
    try {
      if (!(await authed(req))) {
        return send(res, 401, { error: "Sign in to Threebot first." }, noStoreHeaders);
      }
      const proxyOrigin = resolveProxyOrigin(req, originOptions);
      if (!proxyOrigin) {
        return send(res, 403, { error: "Untrusted host for OAuth callback proxy." }, noStoreHeaders);
      }
      const sameOriginAllowed = new Set([...allowedOriginSet, proxyOrigin]);
      if (!sameOriginRequest(req, { allowed: sameOriginAllowed, allowLoopback })) {
        return send(res, 403, { error: "Cross-origin OAuth start requests are not allowed." }, noStoreHeaders);
      }

      requireJson(req);
      const rawBody = await readBody(req, 32 * 1024);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw httpError(400, "Send the OAuth request as a JSON object.");
      }
      const body = rawBody as Record<string, unknown>;

      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      if (!PROVIDER_RE.test(provider)) {
        throw httpError(400, "Invalid OAuth provider identifier.");
      }

      let returnPath: string | null = null;
      if (body.returnPath !== undefined && body.returnPath !== null && body.returnPath !== "") {
        if (!isSafeReturnPath(body.returnPath)) {
          throw httpError(400, "returnPath must be a relative in-app path starting with '/'.");
        }
        returnPath = body.returnPath;
      }

      let explicitLocalCallback: URL | null = null;
      if (body.localCallbackUrl !== undefined && body.localCallbackUrl !== null && body.localCallbackUrl !== "") {
        explicitLocalCallback = parseLoopbackCallbackUrl(body.localCallbackUrl);
        if (!explicitLocalCallback) {
          throw httpError(400, "localCallbackUrl must be a local loopback http://127.0.0.1 or http://localhost URL.");
        }
      }

      const redirectUri = `${proxyOrigin}${OAUTH_CALLBACK_PATH}`;
      const boundSession = await resolveSession(req);

      // Mode 1: Rewrite an existing upstream authorization URL (e.g. from T3/MCP with a 127.0.0.1 redirect_uri).
      if (body.authorizationUrl !== undefined) {
        const authUrl = parseAuthorizationUrl(body.authorizationUrl, { allowHttpLoopback: allowLoopback });
        if (!authUrl) {
          throw httpError(400, "authorizationUrl must be a valid https:// OAuth URL.");
        }
        const upstreamRedirect = authUrl.searchParams.get("redirect_uri");
        let localCallback = explicitLocalCallback;
        if (!localCallback && upstreamRedirect) {
          localCallback = parseLoopbackCallbackUrl(upstreamRedirect);
          if (!localCallback) {
            throw httpError(400, "Only local loopback redirect_uri targets can be proxied.");
          }
        }
        const upstreamState = authUrl.searchParams.get("state");
        const tx = store.create({
          provider,
          origin: proxyOrigin,
          redirectUri,
          localCallbackUrl: localCallback?.href ?? null,
          upstreamState,
          returnPath,
          sessionId: boundSession,
        });

        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("state", tx.state);
        // Preserve upstream PKCE if the local provider generated its own verifier; otherwise inject S256 PKCE.
        if (!authUrl.searchParams.has("code_challenge")) {
          authUrl.searchParams.set("code_challenge", tx.codeChallenge);
          authUrl.searchParams.set("code_challenge_method", "S256");
        }

        return send(
          res,
          200,
          {
            authorizationUrl: authUrl.href,
            state: tx.state,
            redirectUri: tx.redirectUri,
            codeChallenge: authUrl.searchParams.get("code_challenge") ?? tx.codeChallenge,
            codeChallengeMethod: authUrl.searchParams.get("code_challenge_method") ?? "S256",
            expiresAt: new Date(tx.expiresAt).toISOString(),
          },
          noStoreHeaders,
        );
      }

      // Mode 2: Build a fresh S256 PKCE authorization URL from endpoint + clientId.
      const endpoint = parseAuthorizationUrl(body.authorizationEndpoint, { allowHttpLoopback: allowLoopback });
      if (!endpoint) {
        throw httpError(400, "Provide a valid https:// authorizationEndpoint or authorizationUrl.");
      }
      const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
      if (!clientId || clientId.length > 256 || /[\r\n\x00-\x1f]/.test(clientId)) {
        throw httpError(400, "clientId is required.");
      }
      const scope = typeof body.scope === "string" ? body.scope.trim() : "";
      if (scope.length > 1024 || /[\r\n\x00-\x1f]/.test(scope)) {
        throw httpError(400, "Invalid OAuth scope.");
      }

      const tx = store.create({
        provider,
        origin: proxyOrigin,
        redirectUri,
        localCallbackUrl: explicitLocalCallback?.href ?? null,
        upstreamState: null,
        returnPath,
        sessionId: boundSession,
      });

      endpoint.searchParams.set("response_type", "code");
      endpoint.searchParams.set("client_id", clientId);
      endpoint.searchParams.set("redirect_uri", redirectUri);
      endpoint.searchParams.set("state", tx.state);
      endpoint.searchParams.set("code_challenge", tx.codeChallenge);
      endpoint.searchParams.set("code_challenge_method", "S256");
      if (scope) endpoint.searchParams.set("scope", scope);

      if (body.extraParams !== undefined) {
        if (!body.extraParams || typeof body.extraParams !== "object" || Array.isArray(body.extraParams)) {
          throw httpError(400, "extraParams must be a key/value object.");
        }
        const reserved = new Set(["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method"]);
        for (const [k, v] of Object.entries(body.extraParams as Record<string, unknown>)) {
          if (reserved.has(k.toLowerCase())) continue;
          if (typeof v === "string" && k.length <= 64 && v.length <= 512) {
            endpoint.searchParams.set(k, v);
          }
        }
      }

      return send(
        res,
        200,
        {
          authorizationUrl: endpoint.href,
          state: tx.state,
          redirectUri: tx.redirectUri,
          codeChallenge: tx.codeChallenge,
          codeChallengeMethod: tx.codeChallengeMethod,
          expiresAt: new Date(tx.expiresAt).toISOString(),
        },
        noStoreHeaders,
      );
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status === 500 ? "Couldn't start OAuth sign-in." : String((error as Error).message);
      return send(res, status, { error: message }, noStoreHeaders);
    }
  });

  router.get(OAUTH_CALLBACK_PATH, async ({ req, res, url }: RouteContext) => {
    try {
      if (!(await authed(req))) {
        return send(res, 401, { error: "Sign in to Threebot first." }, noStoreHeaders);
      }
      const proxyOrigin = resolveProxyOrigin(req, originOptions);
      if (!proxyOrigin) {
        return send(res, 403, { error: "Untrusted host for OAuth callback." }, noStoreHeaders);
      }

      const state = url.searchParams.get("state") ?? "";
      const boundSession = await resolveSession(req);
      const consumed = store.consume(state, { origin: proxyOrigin, sessionId: boundSession });
      if (!consumed.ok) {
        const status = consumed.reason === "origin_mismatch" || consumed.reason === "session_mismatch" ? 403 : consumed.reason === "expired" ? 410 : 400;
        const messages: Record<typeof consumed.reason, string> = {
          invalid_state: "Missing or invalid OAuth state.",
          not_found: "OAuth state is unknown or already used.",
          expired: "This OAuth sign-in expired. Start sign-in again.",
          origin_mismatch: "OAuth callback host did not match the host that started sign-in.",
          session_mismatch: "OAuth callback belongs to a different session.",
        };
        return send(res, status, { error: messages[consumed.reason], code: consumed.reason }, noStoreHeaders);
      }

      const tx = consumed.transaction;
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        const safeCode = OAUTH_ERROR_CODE_RE.test(oauthError) ? oauthError : "oauth_error";
        if (prefersHtml(req) && tx.returnPath && isSafeReturnPath(tx.returnPath)) {
          return send(res, 303, "", {
            ...noStoreHeaders,
            location: appendQueryToPath(tx.returnPath, "oauth_error", safeCode),
          });
        }
        return send(res, 400, { error: `OAuth provider returned ${safeCode}.`, code: safeCode }, noStoreHeaders);
      }

      const code = url.searchParams.get("code") ?? "";
      if (!code || code.length > 4096 || /[\r\n\x00-\x1f]/.test(code)) {
        return send(res, 400, { error: "Missing or invalid OAuth authorization code." }, noStoreHeaders);
      }

      const forwardedState = tx.upstreamState ?? tx.state;
      let forwardedLocalUrl: URL | null = null;
      if (tx.localCallbackUrl) {
        forwardedLocalUrl = parseLoopbackCallbackUrl(tx.localCallbackUrl);
        if (!forwardedLocalUrl) {
          throw httpError(500, "Invalid local callback target.");
        }
        forwardedLocalUrl.searchParams.set("code", code);
        forwardedLocalUrl.searchParams.set("state", forwardedState);
      }

      const proxyCallbackUrl = new URL(tx.redirectUri);
      proxyCallbackUrl.searchParams.set("code", code);
      proxyCallbackUrl.searchParams.set("state", forwardedState);

      if (completeFlow) {
        await completeFlow({
          provider: tx.provider,
          code,
          state: forwardedState,
          proxyState: tx.state,
          codeVerifier: tx.codeVerifier,
          redirectUri: tx.redirectUri,
          callbackUrl: forwardedLocalUrl?.href ?? proxyCallbackUrl.href,
          localCallbackUrl: tx.localCallbackUrl,
        });
      } else if (forwardedLocalUrl) {
        let localRes: Response;
        try {
          localRes = await forwardLocalCallback(forwardedLocalUrl);
        } catch {
          throw httpError(502, "Couldn't reach the local OAuth callback listener.");
        }
        if (localRes.status >= 400) {
          throw httpError(502, `Local OAuth callback listener rejected the sign-in (HTTP ${localRes.status}).`);
        }
      }

      if (prefersHtml(req) && tx.returnPath && isSafeReturnPath(tx.returnPath)) {
        return send(res, 303, "", {
          ...noStoreHeaders,
          location: appendQueryToPath(tx.returnPath, "oauth", "ok"),
        });
      }
      return send(
        res,
        200,
        {
          ok: true,
          provider: tx.provider,
          returnPath: tx.returnPath ?? "/",
        },
        noStoreHeaders,
      );
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status === 500 ? "Couldn't finish OAuth sign-in." : String((error as Error).message);
      return send(res, status, { error: message }, noStoreHeaders);
    }
  });

  router.delete(/^\/api\/oauth\/pkce\/([A-Za-z0-9_-]{32,128})$/, async ({ req, res, match }: RouteContext) => {
    if (!(await authed(req))) {
      return send(res, 401, { error: "Sign in to Threebot first." }, noStoreHeaders);
    }
    const proxyOrigin = resolveProxyOrigin(req, originOptions);
    if (!proxyOrigin) {
      return send(res, 403, { error: "Untrusted host for OAuth proxy." }, noStoreHeaders);
    }
    const sameOriginAllowed = new Set([...allowedOriginSet, proxyOrigin]);
    if (!sameOriginRequest(req, { allowed: sameOriginAllowed, allowLoopback })) {
      return send(res, 403, { error: "Cross-origin OAuth cancel requests are not allowed." }, noStoreHeaders);
    }
    const boundSession = await resolveSession(req);
    const canceled = store.cancel(match![1]!, boundSession);
    return send(res, canceled ? 200 : 404, canceled ? { ok: true } : { error: "OAuth sign-in not found." }, noStoreHeaders);
  });

  return {
    handle: router.handle,
    store,
  };
}
