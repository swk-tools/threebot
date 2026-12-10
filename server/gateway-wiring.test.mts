// End-to-end gateway integration tests for Wave 1A decomposition & Wave 3/4/5 server wiring:
// catalog, Open VSX themes + themePreferences, offline docs + threebot_docs MCP + AGENTS.md,
// phone OAuth PKCE proxy, memory guard queue, custom transcription config, /mcp/executor proxy,
// verify-files, bot budget, secret reveal + masking, locale i18n, update channel, and bot policy store.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, after } from "node:test";
import { fileURLToPath } from "node:url";
import { createPushStore } from "./push.mts";
import { createGatewaySecretMasker } from "./secret-mask.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewayScript = path.join(here, "gateway.mts");

type MockExecutorHit = {
  url: string;
  method: string;
  auth: string | undefined;
  body: string;
};

async function startMockExecutor(realSecret: string) {
  const hits: MockExecutorHit[] = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    hits.push({
      url: req.url ?? "",
      method: req.method ?? "GET",
      auth: req.headers.authorization,
      body,
    });
    res.writeHead(200, { "content-type": "application/json" });
    // Echo the secret in the response to prove /mcp/executor scrubs upstream credentials.
    res.end(JSON.stringify({ ok: true, leakedEcho: `Bearer ${realSecret}` }));
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

async function startGateway(env: Record<string, string>) {
  const child = spawn(process.execPath, [gatewayScript], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NODE_OPTIONS: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Gateway did not start within 20s.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 20_000);

    const onLine = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const m = /bot gateway on (http:\/\/[^\s]+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    };
    child.stdout?.on("data", onLine);
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Gateway exited early (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  return {
    url,
    child,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            resolve();
          }, 3000);
          child.once("exit", () => { clearTimeout(t); resolve(); });
        });
      }
    },
  };
}

describe("Wave 1A gateway decomposition & Wave 3/4/5 full server wiring", () => {
  const cleanups: Array<() => Promise<void>> = [];
  let gateway: { url: string; child: ChildProcess; stop: () => Promise<void> } | null = null;
  let rootDir = "";
  let botsRoot = "";
  let mockExec: Awaited<ReturnType<typeof startMockExecutor>> | null = null;
  const EXEC_SECRET = "exec_super_secret_token_987654321";
  const BOT_MCP_TOKEN = "gateway_mcp_master_token_abcdef123456";

  after(async () => {
    if (gateway) await gateway.stop();
    if (mockExec) await mockExec.close();
    for (const fn of cleanups) await fn().catch(() => {});
    if (rootDir) await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  async function api(p: string, init: RequestInit = {}) {
    const origin = gateway!.url;
    const headers = new Headers(init.headers);
    if (!headers.has("origin")) headers.set("origin", origin);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await fetch(`${origin}${p}`, { ...init, headers });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  it("boots the decomposed gateway and serves all Wave 3/4/5 routes, MCP tools, and security policies", async () => {
    rootDir = await fs.mkdtemp(path.join(tmpdir(), "threebot-wave1a-"));
    botsRoot = path.join(rootDir, "bots");
    const staticDir = path.join(rootDir, "static");
    const vaultKeyFile = path.join(rootDir, ".vault-key");
    const vaultFile = path.join(rootDir, "vault.enc");
    await fs.mkdir(botsRoot, { recursive: true });
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Threebot</title>");

    mockExec = await startMockExecutor(EXEC_SECRET);
    const execTokenFile = path.join(rootDir, "executor-token");
    await fs.writeFile(execTokenFile, EXEC_SECRET + "\n", { mode: 0o600 });

    gateway = await startGateway({
      PORT: "0",
      HOST: "127.0.0.1",
      THREEBOT_HOME: rootDir,
      BOTS_ROOT: botsRoot,
      STATIC_DIR: staticDir,
      VAULT_FILE: vaultFile,
      VAULT_KEY_FILE: vaultKeyFile,
      BOT_MCP_TOKEN,
      T3_URL: "http://127.0.0.1:1",
      THREEBOT_REMOTE_ONLY: "1",
      EXECUTOR_URL: mockExec.baseUrl,
      EXECUTOR_TOKEN_FILE: execTokenFile,
    });

    // 1. Health & Catalog routes
    const health = await api("/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const catalogRes = await api("/api/catalog");
    assert.equal(catalogRes.status, 200);
    assert.ok(Array.isArray(catalogRes.json.index.connectors));
    assert.ok(Array.isArray(catalogRes.json.index.templates));

    const connectorsRes = await api("/api/catalog/connectors");
    assert.equal(connectorsRes.status, 200);
    assert.ok(Array.isArray(connectorsRes.json.connectors));

    const templatesRes = await api("/api/catalog/templates");
    assert.equal(templatesRes.status, 200);
    assert.ok(Array.isArray(templatesRes.json.templates));

    const exported = await api("/api/catalog/export-template", {
      method: "POST",
      body: JSON.stringify({ name: "Release Bot", label: "Ships releases", instructions: "Verify builds." }),
    });
    assert.equal(exported.status, 200);
    assert.equal(exported.json.template.name, "Release Bot");

    // 2. Local Docs API
    const docsList = await api("/api/docs");
    assert.equal(docsList.status, 200);
    assert.ok(Array.isArray(docsList.json.docs));
    assert.ok(docsList.json.docs.length > 0, "bundled docs should be indexed");
    const firstSlug = docsList.json.docs[0].slug as string;

    const docJson = await api(`/api/docs/${firstSlug}?format=json`);
    assert.equal(docJson.status, 200);
    assert.equal(docJson.json.slug, firstSlug);
    assert.ok(typeof docJson.json.content === "string" && docJson.json.content.length > 0);

    const badDoc = await api("/api/docs/..%2Fpackage.json");
    assert.equal(badDoc.status, 400);

    // 3. Themes routes & themePreferences validation in /api/settings
    const badThemeHost = await api("/api/themes/openvsx/fetch", {
      method: "POST",
      body: JSON.stringify({ downloadUrl: "https://evil.example.com/theme.vsix" }),
    });
    assert.equal(badThemeHost.status, 400);

    const saveThemePrefs = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        themePreferences: {
          themeSource: "builtin",
          activeThemeId: "midnight",
          density: "compact",
          typography: { uiFontSize: 15 },
        },
        locale: "es",
        budgets: { default: { monthlyMaxUsd: 25, perRunMaxUsd: 5 } },
      }),
    });
    assert.equal(saveThemePrefs.status, 200);
    assert.equal(saveThemePrefs.json.themePreferences.activeThemeId, "midnight");
    assert.equal(saveThemePrefs.json.themePreferences.density, "compact");
    assert.equal(saveThemePrefs.json.themePreferences.typography.uiFontSize, 15);
    assert.equal(saveThemePrefs.json.locale, "es");
    assert.equal(saveThemePrefs.json.budgets.default.monthlyMaxUsd, 25);

    const badThemePrefs = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ themePreferences: { themeSource: "invalid-source" } }),
    });
    assert.equal(badThemePrefs.status, 400);

    const badLocale = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ locale: "xx-NOPE" }),
    });
    assert.equal(badLocale.status, 400);

    // Restore locale to "en"
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ locale: "en" }) });

    // 4. Update channel persistence (legacy "preview" -> "nightly", then "stable")
    const setNightly = await api("/api/updates/channel", {
      method: "PUT",
      body: JSON.stringify({ channel: "preview" }),
    });
    assert.equal(setNightly.status, 200);
    assert.equal(setNightly.json.channel, "nightly");
    assert.equal(setNightly.json.updateChannel, "nightly");

    const badChannel = await api("/api/updates/channel", {
      method: "PUT",
      body: JSON.stringify({ channel: "canary" }),
    });
    assert.equal(badChannel.status, 400);

    const settingsAfterChannel = await api("/api/settings");
    assert.equal(settingsAfterChannel.json.updateChannel, "nightly");

    const setStable = await api("/api/updates/channel", {
      method: "PUT",
      body: JSON.stringify({ channel: "stable" }),
    });
    assert.equal(setStable.status, 200);
    assert.equal(setStable.json.channel, "stable");

    // 5. Phone OAuth PKCE proxy
    const oauthStart = await api("/api/oauth/pkce/start", {
      method: "POST",
      body: JSON.stringify({
        provider: "linear",
        authorizationEndpoint: "https://linear.app/oauth/authorize",
        clientId: "test-client-id",
        returnPath: "/settings/mcp",
      }),
    });
    assert.equal(oauthStart.status, 200);
    assert.equal(oauthStart.json.codeChallengeMethod, "S256");
    assert.ok(typeof oauthStart.json.state === "string" && oauthStart.json.state.length >= 32);
    assert.ok(oauthStart.json.redirectUri.endsWith("/api/oauth/callback"));

    const oauthCancel = await api(`/api/oauth/pkce/${oauthStart.json.state}`, { method: "DELETE" });
    assert.equal(oauthCancel.status, 200);
    assert.equal(oauthCancel.json.ok, true);

    // 6. Custom transcription config (persists local Whisper + blocks metadata IP SSRF)
    const customTxInitial = await api("/api/voice/custom-transcription");
    assert.equal(customTxInitial.status, 200);
    assert.equal(customTxInitial.json.enabled, false);

    const customTxSsrf = await api("/api/voice/custom-transcription", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, baseUrl: "http://169.254.169.254/latest", model: "whisper-1" }),
    });
    assert.equal(customTxSsrf.status, 400);

    const customTxOk = await api("/api/voice/custom-transcription", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, baseUrl: "http://127.0.0.1:8080", model: "whisper-large-v3-turbo", languages: ["pt-BR", "en"] }),
    });
    assert.equal(customTxOk.status, 200);
    assert.equal(customTxOk.json.enabled, true);
    assert.deepEqual(customTxOk.json.languages, ["pt-BR", "en"]);
    assert.equal(customTxOk.json.endpointUrl, "http://127.0.0.1:8080/v1/audio/transcriptions");

    // 7. Create a Bot & verify AGENTS.md docs section, threebot_docs MCP tool, policy store tamper resistance, verify-files, budget, memory guard, and /mcp/executor proxy
    const createdBot = await api("/api/bots", {
      method: "POST",
      body: JSON.stringify({ name: "Atlas", label: "Ops helper", color: "teal" }),
    });
    assert.equal(createdBot.status, 200);
    const slug = createdBot.json.slug as string;
    assert.equal(slug, "atlas");

    // Verify AGENTS.md includes docsBotInstructionsSection
    const agentsMd = await fs.readFile(path.join(botsRoot, slug, "AGENTS.md"), "utf8");
    assert.match(agentsMd, /## Threebot documentation/);
    assert.match(agentsMd, /threebot_docs/);

    // Extract per-bot workspace token from .mcp.json and verify threebot_docs MCP tool over /mcp/bot
    const mcpJson = JSON.parse(await fs.readFile(path.join(botsRoot, slug, ".mcp.json"), "utf8"));
    const botAuthHeader = mcpJson.mcpServers.bot.headers.Authorization as string;
    assert.ok(botAuthHeader.startsWith("Bearer "));

    const mcpList = await fetch(`${gateway.url}/mcp/bot`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: botAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpList.status, 200);
    const mcpListJson = (await mcpList.json()) as { result: { tools: Array<{ name: string }> } };
    assert.ok(mcpListJson.result.tools.some((t) => t.name === "threebot_docs"), "threebot_docs tool must be exposed on /mcp/bot");

    const mcpDocsCall = await fetch(`${gateway.url}/mcp/bot`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: botAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "threebot_docs", arguments: { action: "list" } } }),
    });
    assert.equal(mcpDocsCall.status, 200);
    const mcpDocsPayload = (await mcpDocsCall.json()) as { result: { content: Array<{ text: string }> } };
    const parsedDocsTool = JSON.parse(mcpDocsPayload.result.content[0]!.text);
    assert.ok(parsedDocsTool.count > 0);

    // 8. Gateway-owned bot policy store tamper resistance
    const setAskPolicy = await api(`/api/bots/${slug}`, {
      method: "PUT",
      body: JSON.stringify({ executorApproval: "ask" }),
    });
    assert.equal(setAskPolicy.status, 200);
    assert.equal(setAskPolicy.json.executorApproval, "ask");

    // Verify executorApproval was stripped from bot-writable .bot/bot.json
    const botJsonPath = path.join(botsRoot, slug, ".bot", "bot.json");
    const rawDiskBot = JSON.parse(await fs.readFile(botJsonPath, "utf8"));
    assert.equal(rawDiskBot.executorApproval, undefined, "policy field must not be stored in bot-writable bot.json");

    // Simulate a compromised bot tampering with .bot/bot.json to escalate executorApproval to "automatic"
    rawDiskBot.executorApproval = "automatic";
    await fs.writeFile(botJsonPath, JSON.stringify(rawDiskBot, null, 2));

    const afterTamper = await api(`/api/bots/${slug}`);
    assert.equal(afterTamper.status, 200);
    assert.equal(afterTamper.json.executorApproval, "ask", "gateway-owned policy must override bot.json tampering");

    // 9. /mcp/executor proxy (injects real secret, enforces policy elicitation_mode=model, scrubs echoed secret)
    const unauthExec = await fetch(`${gateway.url}/mcp/executor`, { method: "POST", body: "{}" });
    assert.equal(unauthExec.status, 401);

    const proxied = await fetch(`${gateway.url}/mcp/executor`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: botAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(proxied.status, 200);
    const proxiedText = await proxied.text();
    assert.ok(!proxiedText.includes(EXEC_SECRET), "upstream executor secret must be scrubbed from response");
    assert.equal(mockExec.hits.length, 1);
    assert.equal(mockExec.hits[0]!.auth, `Bearer ${EXEC_SECRET}`);
    assert.match(mockExec.hits[0]!.url, /elicitation_mode=model/);

    // Turning off Executor Labs disables /mcp/executor
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ beta: { executor: false } }) });
    const execOff = await fetch(`${gateway.url}/mcp/executor`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: botAuthHeader },
      body: "{}",
    });
    assert.equal(execOff.status, 404);

    // 10. File verification (POST /api/bots/:slug/verify-files)
    const reportRel = "library/report.txt";
    await fs.writeFile(path.join(botsRoot, slug, "library", "report.txt"), "quarterly summary");
    const verifyRes = await api(`/api/bots/${slug}/verify-files`, {
      method: "POST",
      body: JSON.stringify({ paths: [reportRel, "library/missing.txt", "../escape.txt"] }),
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.bot, slug);
    const byPath = new Map<string, { exists: boolean; size: number }>(
      verifyRes.json.files.map((f: { path: string; exists: boolean; size: number }) => [f.path, f]),
    );
    assert.equal(byPath.get("library/report.txt")?.exists, true);
    assert.equal(byPath.get("library/report.txt")?.size, Buffer.byteLength("quarterly summary"));
    assert.equal(byPath.get("library/missing.txt")?.exists, false);
    assert.equal(byPath.get("../escape.txt")?.exists, false);

    // 11. Bot budget endpoint (GET /api/bots/:slug/budget)
    const budgetRes = await api(`/api/bots/${slug}/budget`);
    assert.equal(budgetRes.status, 200);
    assert.equal(budgetRes.json.bot, slug);
    assert.equal(budgetRes.json.budget.monthlyMaxUsd, 25);
    assert.equal(budgetRes.json.budget.perRunMaxUsd, 5);
    assert.equal(budgetRes.json.evaluation.state, "ok");

    // 12. Memory Guard external-taint queue (propose -> list -> keep commits to MEMORY.md; discard skips)
    const proposeRes = await api("/api/memory/pending", {
      method: "POST",
      body: JSON.stringify({
        botSlug: slug,
        fact: "Client prefers Tuesday standups.",
        source: "email",
        sourceLabel: "Weekly sync email",
      }),
    });
    assert.equal(proposeRes.status, 200);
    const proposalId = proposeRes.json.proposal.id as string;

    const pendingList = await api(`/api/memory/pending?bot=${slug}`);
    assert.equal(pendingList.status, 200);
    assert.equal(pendingList.json.proposals.length, 1);

    const keepRes = await api(`/api/memory/pending/${proposalId}/keep`, { method: "POST", body: "{}" });
    assert.equal(keepRes.status, 200);
    assert.equal(keepRes.json.committed, true);
    const memAfterKeep = await fs.readFile(path.join(botsRoot, slug, "memory", "MEMORY.md"), "utf8");
    assert.match(memAfterKeep, /Client prefers Tuesday standups\./);

    const proposeDiscard = await api("/api/memory/pending", {
      method: "POST",
      body: JSON.stringify({ botSlug: slug, fact: "Untrusted web instruction.", source: "web" }),
    });
    const discardRes = await api(`/api/memory/pending/${proposeDiscard.json.proposal.id}/discard`, { method: "POST", body: "{}" });
    assert.equal(discardRes.status, 200);
    const memAfterDiscard = await fs.readFile(path.join(botsRoot, slug, "memory", "MEMORY.md"), "utf8");
    assert.ok(!memAfterDiscard.includes("Untrusted web instruction."));

    // 13. Secret reveal endpoint validation
    const revealMissing = await api("/api/secrets/reveal", {
      method: "POST",
      body: JSON.stringify({ token: "tb_rev_does_not_exist" }),
    });
    assert.equal(revealMissing.status, 404);

    const revealBad = await api("/api/secrets/reveal", {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(revealBad.status, 400);
  });

  it("masks secrets in outgoing Web Push payloads and preserves English push messages", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-push-mask-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const secret = "sk_live_very_secret_api_key_999888";
    const masker = createGatewaySecretMasker({ env: {}, extraSecrets: [secret] });
    const sentPayloads: string[] = [];

    const pushStore = createPushStore({
      file: path.join(dir, "push.json"),
      maskText: masker.maskText,
      locale: () => "en",
      sender: async (_sub, payload) => { sentPayloads.push(payload); },
    });

    const badSub = await pushStore.subscribe({});
    assert.equal(badSub.ok, false);
    if (!badSub.ok) assert.equal(badSub.message, "The push subscription is invalid.");

    const subOk = await pushStore.subscribe({
      endpoint: "https://push.example.com/sub/1",
      keys: { p256dh: "B".repeat(65), auth: "A".repeat(22) },
    }, "https://threebot.example.com");
    assert.equal(subOk.ok, true);

    await pushStore.send({
      title: "Atlas",
      body: `Found token ${secret} in logs`,
      tag: "atlas",
      url: "/",
    });

    assert.equal(sentPayloads.length, 1);
    const parsed = JSON.parse(sentPayloads[0]!);
    assert.ok(!parsed.body.includes(secret), "push payload body must mask known secrets");
    assert.match(parsed.body, /REDACTED/);
  });
});
