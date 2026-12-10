import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_OAUTH_TTL_MS,
  OAUTH_CALLBACK_PATH,
  computeCodeChallenge,
  createOAuthPkceStore,
  createOAuthProxyRoutes,
  generateCodeVerifier,
  isSafeReturnPath,
  parseLoopbackCallbackUrl,
  resolveProxyOrigin,
  type OAuthCallbackCompletion,
} from "./routes/oauth-proxy.mts";

type MockResponse = ServerResponse & {
  status: number;
  body: any;
  headers: Record<string, string | string[]>;
};

function makeRequest({
  method,
  headers = {},
  peer = "127.0.0.1",
  body,
}: {
  method: string;
  headers?: Record<string, string>;
  peer?: string;
  body?: unknown;
}): IncomingMessage {
  return {
    method,
    headers,
    socket: { remoteAddress: peer },
    body,
  } as unknown as IncomingMessage;
}

function setupProxy({
  authed = true,
  allowedOrigins,
  allowLoopback = false,
  sessionId,
  completeFlow,
  forwardLocalCallback,
  ttlMs = DEFAULT_OAUTH_TTL_MS,
  now,
}: {
  authed?: boolean | ((req: IncomingMessage) => boolean);
  allowedOrigins?: Set<string>;
  allowLoopback?: boolean;
  sessionId?: (req: IncomingMessage) => string | null;
  completeFlow?: (completion: OAuthCallbackCompletion) => Promise<unknown>;
  forwardLocalCallback?: (localUrl: URL) => Promise<Response>;
  ttlMs?: number;
  now?: () => number;
} = {}) {
  const routes = createOAuthProxyRoutes({
    authed: typeof authed === "function" ? authed : () => authed,
    allowedOrigins,
    allowLoopback,
    sessionId,
    completeFlow,
    forwardLocalCallback,
    ttlMs,
    now,
    requireJson: (req) => {
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
        throw Object.assign(new Error("content-type must be application/json"), { status: 415 });
      }
    },
    readBody: async (req) => (req as unknown as { body: unknown }).body,
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });

  async function call({
    method,
    path,
    host = "mac.tail12345.ts.net",
    https = true,
    peer = "127.0.0.1",
    origin,
    headers = {},
    body,
  }: {
    method: string;
    path: string;
    host?: string;
    https?: boolean;
    peer?: string;
    origin?: string;
    headers?: Record<string, string>;
    body?: unknown;
  }) {
    const mergedHeaders: Record<string, string> = {
      host,
      ...(https ? { "x-forwarded-proto": "https" } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    };
    const req = makeRequest({ method, headers: mergedHeaders, peer, body });
    const res = {} as MockResponse;
    const url = new URL(`${https ? "https" : "http"}://${host}${path}`);
    const handled = await routes.handle(req, res, url);
    assert.equal(handled, true);
    return res;
  }

  return { routes, call };
}

test("PKCE S256 verifier and challenge follow RFC 7636", () => {
  // RFC 7636 Appendix B test vector.
  const rfcVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  assert.equal(computeCodeChallenge(rfcVerifier), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");

  const generated = generateCodeVerifier();
  assert.match(generated, /^[A-Za-z0-9_-]{43}$/);
  assert.match(computeCodeChallenge(generated), /^[A-Za-z0-9_-]{43}$/);
});

test("resolveProxyOrigin accepts Tailscale .ts.net, Cloudflare tunnel/Access HTTPS, and rejects spoofed or untrusted hosts", () => {
  const tsReq = makeRequest({
    method: "GET",
    peer: "127.0.0.1",
    headers: { host: "studio.tail99a1.ts.net:8443", "x-forwarded-proto": "https" },
  });
  assert.equal(resolveProxyOrigin(tsReq), "https://studio.tail99a1.ts.net:8443");

  const cfTunnelReq = makeRequest({
    method: "GET",
    peer: "127.0.0.1",
    headers: { host: "vivid-fox.trycloudflare.com", "x-forwarded-proto": "https" },
  });
  assert.equal(resolveProxyOrigin(cfTunnelReq), "https://vivid-fox.trycloudflare.com");

  const cfAccessReq = makeRequest({
    method: "GET",
    peer: "127.0.0.1",
    headers: { host: "bot.example.com", "x-forwarded-proto": "https", "cf-ray": "9123456789abcdef-IAD" },
  });
  assert.equal(resolveProxyOrigin(cfAccessReq), "https://bot.example.com");

  // Spoofed x-forwarded-host / x-forwarded-proto from a non-loopback peer is ignored/rejected.
  const spoofedPeer = makeRequest({
    method: "GET",
    peer: "203.0.113.42",
    headers: {
      host: "evil.example.net",
      "x-forwarded-host": "studio.tail99a1.ts.net",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(resolveProxyOrigin(spoofedPeer), null);

  // Plain HTTP for Tailscale is refused.
  const plainHttpTs = makeRequest({
    method: "GET",
    peer: "127.0.0.1",
    headers: { host: "studio.tail99a1.ts.net" },
  });
  assert.equal(resolveProxyOrigin(plainHttpTs), null);

  // Arbitrary untrusted host without allowlist or Cloudflare proxy header is refused.
  const arbitraryHost = makeRequest({
    method: "GET",
    peer: "127.0.0.1",
    headers: { host: "attacker.example.com", "x-forwarded-proto": "https" },
  });
  assert.equal(resolveProxyOrigin(arbitraryHost), null);

  // Explicit allowedOrigins permits a custom HTTPS domain.
  assert.equal(
    resolveProxyOrigin(arbitraryHost, { allowedOrigins: new Set(["https://attacker.example.com"]) }),
    "https://attacker.example.com",
  );
});

test("phone OAuth flow rewrites 127.0.0.1 redirect_uri to Tailscale HTTPS, completes locally, and enforces single-use state", async () => {
  const completions: OAuthCallbackCompletion[] = [];
  const { call, routes } = setupProxy({
    completeFlow: async (completion) => {
      completions.push(completion);
    },
  });

  const start = await call({
    method: "POST",
    path: "/api/oauth/pkce/start",
    origin: "https://mac.tail12345.ts.net",
    body: {
      provider: "linear-mcp",
      authorizationUrl:
        "https://linear.app/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcb&state=upstream-state-99&response_type=code",
      returnPath: "/settings/mcp",
    },
  });
  assert.equal(start.status, 200);
  assert.equal(start.body.redirectUri, `https://mac.tail12345.ts.net${OAUTH_CALLBACK_PATH}`);
  assert.equal(start.body.codeChallengeMethod, "S256");
  assert.equal("codeVerifier" in start.body, false, "code_verifier never leaves the gateway");

  const rewritten = new URL(start.body.authorizationUrl);
  assert.equal(rewritten.origin, "https://linear.app");
  assert.equal(rewritten.searchParams.get("redirect_uri"), `https://mac.tail12345.ts.net${OAUTH_CALLBACK_PATH}`);
  assert.equal(rewritten.searchParams.get("state"), start.body.state);
  assert.equal(rewritten.searchParams.get("code_challenge"), start.body.codeChallenge);
  assert.equal(rewritten.searchParams.get("code_challenge_method"), "S256");
  assert.equal(routes.store.size(), 1);

  // Provider redirects phone browser back to the Tailscale HTTPS callback with code + proxy state.
  const cb = await call({
    method: "GET",
    path: `${OAUTH_CALLBACK_PATH}?code=auth-code-777&state=${encodeURIComponent(start.body.state)}`,
    headers: { accept: "text/html" },
  });
  assert.equal(cb.status, 303);
  assert.equal(cb.headers.location, "/settings/mcp?oauth=ok");
  assert.equal(cb.headers["cache-control"], "no-store");
  assert.equal(routes.store.size(), 0);

  assert.equal(completions.length, 1);
  assert.equal(completions[0]!.provider, "linear-mcp");
  assert.equal(completions[0]!.code, "auth-code-777");
  assert.equal(completions[0]!.state, "upstream-state-99", "upstream local state is restored");
  assert.equal(computeCodeChallenge(completions[0]!.codeVerifier), start.body.codeChallenge);
  assert.equal(
    completions[0]!.callbackUrl,
    "http://127.0.0.1:51234/cb?code=auth-code-777&state=upstream-state-99",
  );

  // Replaying the same state fails immediately (single-use consumption).
  const replay = await call({
    method: "GET",
    path: `${OAUTH_CALLBACK_PATH}?code=auth-code-777&state=${encodeURIComponent(start.body.state)}`,
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.body.code, "not_found");
});

test("fresh PKCE flow forwards to local loopback callback listener when completeFlow is not overridden", async () => {
  const forwarded: string[] = [];
  const { call } = setupProxy({
    forwardLocalCallback: async (localUrl) => {
      forwarded.push(localUrl.href);
      return new Response("ok", { status: 200 });
    },
  });

  const start = await call({
    method: "POST",
    path: "/api/oauth/pkce/start",
    host: "bright-river.trycloudflare.com",
    origin: "https://bright-river.trycloudflare.com",
    body: {
      provider: "github-mcp",
      authorizationEndpoint: "https://github.com/login/oauth/authorize",
      clientId: "cli-123",
      scope: "read:user repo",
      localCallbackUrl: "http://127.0.0.1:43111/oauth/callback",
    },
  });
  assert.equal(start.status, 200);
  const authUrl = new URL(start.body.authorizationUrl);
  assert.equal(authUrl.searchParams.get("client_id"), "cli-123");
  assert.equal(authUrl.searchParams.get("scope"), "read:user repo");
  assert.equal(authUrl.searchParams.get("redirect_uri"), "https://bright-river.trycloudflare.com/api/oauth/callback");

  const cb = await call({
    method: "GET",
    host: "bright-river.trycloudflare.com",
    path: `${OAUTH_CALLBACK_PATH}?code=gh-code-1&state=${encodeURIComponent(start.body.state)}`,
  });
  assert.equal(cb.status, 200);
  assert.equal(cb.body.ok, true);
  assert.equal(forwarded.length, 1);
  assert.equal(
    forwarded[0],
    `http://127.0.0.1:43111/oauth/callback?code=gh-code-1&state=${encodeURIComponent(start.body.state)}`,
  );
});

test("enforces auth, origin match, session binding, TTL expiry, and blocks open redirects and SSRF targets", async () => {
  let clock = 1_700_000_000_000;
  let isAuthed = false;
  let currentSession = "session-A";

  const { call } = setupProxy({
    authed: () => isAuthed,
    sessionId: () => currentSession,
    ttlMs: 10 * 60 * 1000,
    now: () => clock,
    completeFlow: async () => {},
  });

  // Unauthenticated requests are refused on both start and callback.
  const unauthStart = await call({
    method: "POST",
    path: "/api/oauth/pkce/start",
    origin: "https://mac.tail12345.ts.net",
    body: { provider: "demo", authorizationEndpoint: "https://idp.example.com/auth", clientId: "x" },
  });
  assert.equal(unauthStart.status, 401);

  const unauthCb = await call({
    method: "GET",
    path: `${OAUTH_CALLBACK_PATH}?code=abc&state=${"a".repeat(43)}`,
  });
  assert.equal(unauthCb.status, 401);

  isAuthed = true;

  // Cross-origin POST to start is refused.
  const crossOrigin = await call({
    method: "POST",
    path: "/api/oauth/pkce/start",
    origin: "https://evil.example.com",
    body: { provider: "demo", authorizationEndpoint: "https://idp.example.com/auth", clientId: "x" },
  });
  assert.equal(crossOrigin.status, 403);

  // Open redirects in returnPath are rejected.
  for (const badReturn of ["https://evil.com", "//evil.com", "/\\evil.com", "javascript:alert(1)", "/ok\r\nX: 1"]) {
    assert.equal(isSafeReturnPath(badReturn), false);
    const badRes = await call({
      method: "POST",
      path: "/api/oauth/pkce/start",
      origin: "https://mac.tail12345.ts.net",
      body: {
        provider: "demo",
        authorizationEndpoint: "https://idp.example.com/auth",
        clientId: "x",
        returnPath: badReturn,
      },
    });
    assert.equal(badRes.status, 400);
  }

  // Non-loopback localCallbackUrl targets (including metadata IPs) are rejected (SSRF protection).
  for (const badLocal of [
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.5:8080/cb",
    "https://evil.com/cb",
    "http://user:pass@127.0.0.1:8080/cb",
  ]) {
    assert.equal(parseLoopbackCallbackUrl(badLocal), null);
    const badRes = await call({
      method: "POST",
      path: "/api/oauth/pkce/start",
      origin: "https://mac.tail12345.ts.net",
      body: {
        provider: "demo",
        authorizationEndpoint: "https://idp.example.com/auth",
        clientId: "x",
        localCallbackUrl: badLocal,
      },
    });
    assert.equal(badRes.status, 400);
  }

  // Start a valid flow on mac.tail12345.ts.net under session-A.
  const started = await call({
    method: "POST",
    path: "/api/oauth/pkce/start",
    origin: "https://mac.tail12345.ts.net",
    body: {
      provider: "demo",
      authorizationEndpoint: "https://idp.example.com/auth",
      clientId: "x",
      returnPath: "/settings",
    },
  });
  assert.equal(started.status, 200);
  const state = started.body.state as string;

  // Callback arriving on a DIFFERENT host is rejected (origin mismatch).
  const wrongHost = await call({
    method: "GET",
    host: "other.tail12345.ts.net",
    path: `${OAUTH_CALLBACK_PATH}?code=c1&state=${encodeURIComponent(state)}`,
  });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.body.code, "origin_mismatch");

  // Callback arriving under a DIFFERENT authenticated session is rejected (session binding).
  currentSession = "session-B";
  const wrongSession = await call({
    method: "GET",
    host: "mac.tail12345.ts.net",
    path: `${OAUTH_CALLBACK_PATH}?code=c1&state=${encodeURIComponent(state)}`,
  });
  assert.equal(wrongSession.status, 403);
  assert.equal(wrongSession.body.code, "session_mismatch");

  // Advancing past the 10-minute TTL expires the state cleanly.
  currentSession = "session-A";
  clock += 10 * 60 * 1000 + 1;
  const expired = await call({
    method: "GET",
    host: "mac.tail12345.ts.net",
    path: `${OAUTH_CALLBACK_PATH}?code=c1&state=${encodeURIComponent(state)}`,
  });
  assert.equal(expired.status, 400); // pruned during lookup -> not_found

  // Direct store expiry check.
  const store = createOAuthPkceStore({ ttlMs: 1000, now: () => clock });
  const tx = store.create({
    provider: "demo",
    origin: "https://mac.tail12345.ts.net",
    redirectUri: "https://mac.tail12345.ts.net/api/oauth/callback",
  });
  clock += 1001;
  assert.deepEqual(store.consume(tx.state, { origin: tx.origin }), { ok: false, reason: "not_found" });
});

test("OAuth provider error on callback consumes state single-use and redirects safely to returnPath", async () => {
  const { call, routes } = setupProxy({ completeFlow: async () => {} });
  const started = await call({
    method: "POST",
    path: "/api/oauth/pkce/start",
    origin: "https://mac.tail12345.ts.net",
    body: {
      provider: "slack-mcp",
      authorizationEndpoint: "https://slack.com/oauth/v2/authorize",
      clientId: "c1",
      returnPath: "/settings/apps",
    },
  });
  const state = started.body.state as string;

  const denied = await call({
    method: "GET",
    path: `${OAUTH_CALLBACK_PATH}?error=access_denied&state=${encodeURIComponent(state)}`,
    headers: { accept: "text/html" },
  });
  assert.equal(denied.status, 303);
  assert.equal(denied.headers.location, "/settings/apps?oauth_error=access_denied");
  assert.equal(routes.store.size(), 0);
});
