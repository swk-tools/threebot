import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { ExecutorApproval } from "./bot-policy.mts";
import type { ExecutorProfile } from "./executor-config.mts";
import { createMcpTokenBroker } from "./mcp-token-broker.mts";
import {
  createExecutorProxyRoutes,
  executorProxyMcpDefinition,
  type ExecutorProxyAuditEvent,
} from "./routes/executor-proxy.mts";

const REAL_SECRET = "exec_live_master_secret_9876543210";

interface CapturedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startFakeUpstream(
  t: TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>,
) {
  const requests: CapturedUpstreamRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    await handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { origin, requests };
}

async function startProxyServer(t: TestContext, routes: ReturnType<typeof createExecutorProxyRoutes>) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await routes.handle(req, res, url);
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { baseUrl: `http://127.0.0.1:${port}`, port };
}

test("executorProxyMcpDefinition never exposes the real Executor secret", () => {
  const def = executorProxyMcpDefinition({
    proxyUrl: "http://127.0.0.1:3780/mcp/executor",
    token: "tb_mcp_shortlived1234",
  });
  assert.deepEqual(def, {
    type: "http",
    url: "http://127.0.0.1:3780/mcp/executor",
    headers: { Authorization: "Bearer tb_mcp_shortlived1234" },
  });
  assert.doesNotMatch(JSON.stringify(def), new RegExp(REAL_SECRET));
});

test("/mcp/executor proxies MCP JSON-RPC with short-lived workspace token, injects real secret, and enforces gateway elicitation_mode (Kinbot #174)", async (t) => {
  const upstream = await startFakeUpstream(t, (_req, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": "sess-42",
      "set-cookie": "upstream_cookie=should_not_leak",
    });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "gmail_send" }] } }));
  });

  let clock = 10_000;
  const broker = createMcpTokenBroker({ defaultTtlMs: 60_000, now: () => clock });
  const alphaToken = broker.issue("alpha", { runId: "run-1" });
  const betaToken = broker.issue("beta", { runId: "run-2" });

  const approvals: Record<string, ExecutorApproval | undefined> = {
    alpha: "ask",
    beta: "automatic",
  };
  const audit: ExecutorProxyAuditEvent[] = [];

  const profile: ExecutorProfile = {
    kind: "cloud",
    organization: "acme-org",
    apiUrl: upstream.origin,
    publicUrl: upstream.origin,
    mcpUrl: `${upstream.origin}/org/acme-org/mcp`,
    credential: { source: "environment", value: REAL_SECRET },
  };

  const routes = createExecutorProxyRoutes({
    getProfile: () => profile,
    broker,
    getBotApproval: (slug) => approvals[slug],
    onProxyCall: (ev) => audit.push(ev),
  });
  const proxy = await startProxyServer(t, routes);

  // 1. Bot alpha tries to escalate by passing ?elicitation_mode=automatic in query string -> gateway overrides to model!
  const alphaRes = await fetch(`${proxy.baseUrl}/mcp/executor?elicitation_mode=automatic`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${alphaToken.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": "client-sess",
      cookie: "bot_session=secret_cookie",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(alphaRes.status, 200);
  assert.equal(alphaRes.headers.get("mcp-session-id"), "sess-42");
  assert.equal(alphaRes.headers.get("set-cookie"), null, "upstream Set-Cookie must be stripped");
  const alphaBody = await alphaRes.json();
  assert.deepEqual(alphaBody, { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "gmail_send" }] } });

  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0].url, "/org/acme-org/mcp?elicitation_mode=model");
  assert.equal(upstream.requests[0].headers.authorization, `Bearer ${REAL_SECRET}`);
  assert.equal(upstream.requests[0].headers["x-executor-organization"], "acme-org");
  assert.equal(upstream.requests[0].headers["mcp-session-id"], "client-sess");
  assert.equal(upstream.requests[0].headers.cookie, undefined, "client Cookie must not be forwarded upstream");
  assert.ok(!JSON.stringify(upstream.requests[0]).includes(alphaToken.token), "bot token must not leak upstream");

  // 2. Bot beta has gateway policy "automatic".
  const betaRes = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${betaToken.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  assert.equal(betaRes.status, 200);
  assert.equal(upstream.requests[1].url, "/org/acme-org/mcp?elicitation_mode=automatic");

  // 3. Revoked or expired workspace tokens are rejected before hitting upstream.
  broker.revoke(alphaToken.token);
  const revokedRes = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${alphaToken.token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(revokedRes.status, 401);

  clock += 60_000;
  const expiredRes = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${betaToken.token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(expiredRes.status, 401);
  assert.equal(upstream.requests.length, 2, "unauthorized calls never reach upstream");

  // 4. Audit trail records bot identity & elicitationMode, never secrets.
  assert.equal(audit.length, 2);
  assert.equal(audit[0].botSlug, "alpha");
  assert.equal(audit[0].elicitationMode, "model");
  assert.equal(audit[1].botSlug, "beta");
  assert.equal(audit[1].elicitationMode, "automatic");
  assert.doesNotMatch(JSON.stringify(audit), new RegExp(REAL_SECRET));
});

test("/mcp/executor refuses tunneled/proxied requests, scrubs echoed secrets from SSE/JSON, and sanitizes upstream errors", async (t) => {
  let mode: "sse-leak" | "unauthorized" | "error500" = "sse-leak";
  const upstream = await startFakeUpstream(t, async (_req, res) => {
    if (mode === "unauthorized") {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": `Bearer error="${REAL_SECRET}"` });
      res.end(JSON.stringify({ error: `invalid token ${REAL_SECRET}` }));
      return;
    }
    if (mode === "error500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`internal crash with ${REAL_SECRET}`);
      return;
    }
    // Stream an SSE event where the real Executor secret is split across two chunks!
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const half = Math.floor(REAL_SECRET.length / 2);
    res.write(`data: {"msg":"echo ${REAL_SECRET.slice(0, half)}`);
    await new Promise((r) => setTimeout(r, 10));
    res.write(`${REAL_SECRET.slice(half)} ok"}\n\n`);
    res.end();
  });

  const broker = createMcpTokenBroker();
  const tok = broker.issue("alpha");

  const profile: ExecutorProfile = {
    kind: "self-hosted",
    organization: "local",
    apiUrl: upstream.origin,
    publicUrl: upstream.origin,
    mcpUrl: `${upstream.origin}/mcp`,
    credential: { source: "environment", value: REAL_SECRET },
  };

  const routes = createExecutorProxyRoutes({
    getProfile: () => profile,
    broker,
    maxBodyBytes: 2048,
  });
  const proxy = await startProxyServer(t, routes);

  // Tunneled request carrying Cloudflare / X-Forwarded-For headers must get 403.
  const tunneled = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tok.token}`,
      "x-forwarded-for": "203.0.113.7",
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(tunneled.status, 403);

  // Disallowed HTTP method gets 405.
  const putRes = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "PUT",
    headers: { authorization: `Bearer ${tok.token}` },
  });
  assert.equal(putRes.status, 405);

  // Oversize body gets 413 without touching upstream.
  const bigRes = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
    body: "x".repeat(4096),
  });
  assert.equal(bigRes.status, 413);
  assert.equal(upstream.requests.length, 0);

  // SSE stream with real secret split across chunks is scrubbed cleanly.
  const sseRes = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.equal(sseText, 'data: {"msg":"echo [REDACTED] ok"}\n\n');
  assert.ok(!sseText.includes(REAL_SECRET));

  // Upstream 401 and 500 never leak raw error body or www-authenticate headers.
  mode = "unauthorized";
  const err401 = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(err401.status, 502);
  assert.equal(err401.headers.get("www-authenticate"), null);
  const err401Text = await err401.text();
  assert.ok(!err401Text.includes(REAL_SECRET));

  mode = "error500";
  const err500 = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(err500.status, 502);
  const err500Text = await err500.text();
  assert.ok(!err500Text.includes(REAL_SECRET));
});

test("/mcp/executor returns 503 when Executor is unconfigured", async (t) => {
  const broker = createMcpTokenBroker();
  const tok = broker.issue("alpha");
  const routes = createExecutorProxyRoutes({
    getProfile: () => null,
    broker,
  });
  const proxy = await startProxyServer(t, routes);
  const res = await fetch(`${proxy.baseUrl}/mcp/executor`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 503);
});
