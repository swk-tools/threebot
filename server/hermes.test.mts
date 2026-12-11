// Hermes gateway client layer: translation, connection store, discovery, and the manager + routes
// end to end against a mock `hermes gateway` API server (server/hermes/mock-gateway.mts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fsp } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { HermesItem, HermesStreamEvent } from "../shared/hermes.mts";
import { readBody, requireJson, send } from "./gateway-http.mts";
import { createHermesConnections, normalizeGatewayUrl } from "./hermes/connections.mts";
import { discoverHermes, parseDotenv } from "./hermes/discovery.mts";
import { createHermesManager } from "./hermes/manager.mts";
import { LONG_REPLY, startMockHermes, type MockHermes } from "./hermes/mock-gateway.mts";
import { createHermesRoutes } from "./hermes/routes.mts";
import { messagesToItems, RunTranslator } from "./hermes/translate.mts";
import { createSecretMasker } from "../shared/secret-mask.mts";

// ---------- harness ----------

async function harness(t: TestContext, { discoverRoot }: { discoverRoot?: string } = {}) {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "hermes-client-"));
  const pushes: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const manager = createHermesManager({
    dir, pollMs: 60_000, sendPush: (payload) => { pushes.push(payload); }, locale: () => "en", hasT3: () => false,
    log: (message) => logs.push(message), discoverRoot,
  });
  await manager.start();
  const routes = createHermesRoutes({ manager, send, readBody, requireJson });
  const server = http.createServer(async (req, res) => {
    try {
      if (!(await routes.handle(req, res, new URL(req.url!, "http://x")))) send(res, 404, { error: "not found" });
    } catch (error) {
      const e = error as Error & { status?: number; code?: string };
      logs.push(`${req.method} ${req.url} ${e.message}`);
      if (!res.headersSent) send(res, e.status ?? 500, { error: e.message, ...(e.code ? { code: e.code } : {}) });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const events: HermesStreamEvent[] = [];
  const responses: string[] = [];
  let raw = "";
  const abort = new AbortController();
  const stream = await fetch(`${base}/api/hermes/stream`, { signal: abort.signal });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stream.body as unknown as AsyncIterable<Uint8Array>) {
        const text = decoder.decode(chunk, { stream: true });
        raw += text; buffer += text;
        let at: number;
        while ((at = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
          if (data) events.push(JSON.parse(data));
        }
      }
    } catch { /* aborted */ }
  })();

  t.after(async () => {
    abort.abort();
    await manager.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const api = async (route: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + route, {
      method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    responses.push(text);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const waitFor = async <T,>(find: () => T | undefined | null | false | Promise<T | undefined | null | false>, label: string, timeout = 8_000): Promise<T> => {
    const until = Date.now() + timeout;
    for (;;) {
      const value = await find();
      if (value) return value;
      if (Date.now() > until) throw new Error(`timed out waiting for ${label}\nevents: ${JSON.stringify(events.slice(-12))}\nlogs: ${logs.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const items = (sessionId: string) => {
    const map = new Map<string, HermesItem>();
    for (const event of events) if (event.type === "item" && event.sessionId === sessionId) map.set(event.item.id, event.item);
    return [...map.values()];
  };
  const deltas = (sessionId: string) => events.filter((e) => e.type === "delta" && e.sessionId === sessionId).map((e) => (e as { text: string }).text).join("");
  const lastBots = () => [...events].reverse().find((e) => e.type === "bots") as Extract<HermesStreamEvent, { type: "bots" }> | undefined;
  const everything = () => [raw, ...responses, ...logs, JSON.stringify(pushes)].join("\n");
  return { dir, base, manager, api, events, items, deltas, waitFor, pushes, logs, lastBots, everything };
}

async function mock(t: TestContext, options: Parameters<typeof startMockHermes>[0] = {}): Promise<MockHermes> {
  const server = await startMockHermes(options);
  t.after(() => server.close());
  return server;
}

async function connect(h: Awaited<ReturnType<typeof harness>>, gateway: MockHermes, extra: Record<string, unknown> = {}) {
  const added = await h.api("/api/hermes/connections", "POST", { name: "Nas Hermes", url: gateway.url, token: gateway.key, ...extra });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  await h.manager.pollNow();
  return added.body.connection.id as string;
}

// ---------- translation ----------

test("stored Hermes messages become chat rows, with tool results folded into their call", () => {
  const items = messagesToItems([
    { id: 2, role: "assistant", content: "Let me look.", reasoning: "plan", tool_calls: [{ id: "c1", function: { name: "terminal" } }], timestamp: 1_700_000_001 },
    { id: 1, role: "user", content: "hi", timestamp: 1_700_000_000 },
    { id: 3, role: "tool", tool_call_id: "c1", content: "ok: 3 files" },
    { id: 4, role: "assistant", content: [{ type: "text", text: "Done" }] },
    { id: 5, role: "system", content: "hidden prompt", display_kind: "hidden" },
  ]);
  assert.deepEqual(items.map((i) => i.kind), ["user", "reasoning", "assistant", "tool", "assistant"]);
  assert.equal(items[0].at, new Date(1_700_000_000_000).toISOString());
  const tool = items[3] as Extract<HermesItem, { kind: "tool" }>;
  assert.equal(tool.name, "terminal"); assert.equal(tool.detail, "ok: 3 files");
  assert.equal((items[4] as { text: string }).text, "Done");
});

test("run events stream, resolve prompts, ignore replays and fall back to an unknown card", () => {
  const run = new RunTranslator("r1", undefined, { hold: 0 });
  const kinds = (updates: ReturnType<RunTranslator["apply"]>) => updates.map((u) => (u.type === "item" ? u.item.kind : `delta:${u.text}`));
  assert.deepEqual(kinds(run.apply({ event: "message.delta", seq: 0, delta: "Hel" })), ["assistant", "delta:Hel"]);
  assert.deepEqual(kinds(run.apply({ event: "message.delta", seq: 1, delta: "lo" })), ["delta:lo"]);
  assert.deepEqual(run.apply({ event: "message.delta", seq: 1, delta: "lo" }), [], "a replayed seq is ignored");
  assert.deepEqual(kinds(run.apply({ event: "tool.started", seq: 2, tool: "terminal", preview: "ls", tool_call_id: "t" })), ["assistant", "tool"], "a tool call ends the text before it");
  const approval = run.apply({ event: "approval.request", seq: 3, prompt_id: "p1", execution_generation: 4, command: "rm x", choices: ["once", "deny", "bogus"] });
  assert.equal(approval[0].type === "item" && approval[0].item.kind === "approval" && approval[0].item.choices.join(), "once,deny");
  assert.equal(run.pending.get("p1")?.generation, 4);
  const resolved = run.resolve("p1", "once");
  assert.ok(resolved?.type === "item" && resolved.item.kind === "approval" && resolved.item.status === "answered" && resolved.item.answer === "once");
  assert.deepEqual(run.apply({ event: "approval.settled", seq: 4, prompt_id: "p1" }), [], "already settled locally");
  const unknown = run.apply({ event: "vision.frame", seq: 5, url: "x" });
  assert.ok(unknown[0].type === "item" && unknown[0].item.kind === "unknown" && unknown[0].item.eventType === "vision.frame" && !unknown[0].item.needsResponse);
  const asks = run.apply({ event: "handoff.request", seq: 6, prompt_id: "p2", question: "Take over?" });
  assert.ok(asks[0].type === "item" && asks[0].item.kind === "unknown" && asks[0].item.needsResponse && asks[0].item.status === "pending");
  const settled = run.apply({ event: "handoff.settled", seq: 7, prompt_id: "p2" });
  assert.ok(settled[0].type === "item" && settled[0].item.kind === "unknown" && settled[0].item.status === "expired");
  const done = run.apply({ event: "run.completed", seq: 8, usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } });
  const final = done.find((u) => u.type === "item" && u.item.kind === "assistant");
  assert.ok(final?.type === "item" && final.item.kind === "assistant" && final.item.text === "Hello" && !final.item.streaming);
  assert.ok(done.some((u) => u.type === "item" && u.item.kind === "tool" && u.item.status === "done"), "running tools finish with the run");
  assert.ok(done.some((u) => u.type === "item" && u.item.kind === "usage" && u.item.total === 3));
  assert.equal(run.terminal, "completed");
});

test("masking reaches every translated string", () => {
  const run = new RunTranslator("r", (s) => s.replaceAll("sk-secret-value", "••"));
  const out = run.apply({ event: "approval.request", prompt_id: "p", command: "curl -H sk-secret-value", description: "uses sk-secret-value", choices: ["once"] });
  assert.doesNotMatch(JSON.stringify(out), /sk-secret-value/);
  assert.doesNotMatch(JSON.stringify(run.apply({ event: "odd.thing", blob: "sk-secret-value" })), /sk-secret-value/);
});

test("streamed text holds back a split secret, keeps what was sent in the snapshot, and keeps a final output after interim text", () => {
  const key = "sk-live-0123456789abcdef";
  const run = new RunTranslator("r", (s) => s.replaceAll(key, "••••••"), { hold: key.length + 1 });
  const sent: string[] = [];
  const take = (updates: ReturnType<RunTranslator["apply"]>) => { for (const u of updates) if (u.type === "delta") sent.push(u.text); return updates; };
  take(run.apply({ event: "message.delta", seq: 0, delta: "Here is a fairly long preamble before the key: sk-live-0123" }));
  take(run.apply({ event: "message.delta", seq: 1, delta: "456789abcdef and more words after it to push the window along nicely." }));
  assert.doesNotMatch(sent.join(""), /sk-live-0123/, "no part of the key reaches a browser");
  const streamed = run.snapshot().find((i) => i.kind === "assistant") as { text: string };
  assert.equal(streamed.text, sent.join(""), "a reopened chat shows what was streamed, not an empty row");
  const done = run.apply({ event: "run.completed", seq: 2 });
  const final = done.find((u) => u.type === "item" && u.item.kind === "assistant");
  assert.ok(final?.type === "item" && final.item.kind === "assistant" && final.item.text.includes("••••••") && !final.item.text.includes(key));

  // Pattern secrets longer than any hold window: a private key block and a URL credential.
  const masker = createSecretMasker();
  const pem = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(10)}\n-----END PRIVATE KEY-----`;
  const url = `https://admin:${"p4ssw0rd".repeat(25)}@db.internal/app`;
  const bigPem = `-----BEGIN PRIVATE KEY-----\n${"QUJDREVGR0hJSktMTU5PUFFSU1RVVldY".repeat(300)}\n-----END PRIVATE KEY-----`;
  for (const secret of [pem, url, bigPem]) {
    const leak = new RunTranslator("k", masker.maskText, { hold: 1, stream: () => masker.createStreamMasker() });
    const got: string[] = [];
    const cut = secret.length - 40;
    for (const delta of [`Sure, here it is: ${secret.slice(0, cut)}`, secret.slice(cut), " and that's all, with some more words to stream along."]) {
      for (const u of leak.apply({ event: "message.delta", delta })) if (u.type === "delta") got.push(u.text);
    }
    assert.ok(!got.join("").includes(secret.slice(30, 60)), `no part of the secret streams: ${got.join("").slice(0, 80)}`);
  }

  const interim = new RunTranslator("i", undefined, { hold: 0 });
  interim.apply({ event: "message.interim", seq: 0, text: "Let me check." });
  const end = interim.apply({ event: "run.completed", seq: 1, output: "All three files are fine." });
  assert.ok(end.some((u) => u.type === "item" && u.item.kind === "assistant" && u.item.text === "All three files are fine."), "interim commentary doesn't hide the reply");

  const race = new RunTranslator("q");
  race.apply({ event: "approval.request", seq: 0, prompt_id: "p", choices: ["once", "deny"] });
  race.noteAnswer("p", "once");
  const settled = race.apply({ event: "approval.settled", seq: 1, prompt_id: "p" });
  assert.ok(settled[0].type === "item" && settled[0].item.kind === "approval" && settled[0].item.status === "answered" && settled[0].item.answer === "once", "a settle that beats the answer's reply still reads as answered");
});

// ---------- connections & discovery ----------

test("connections keep tokens in a private file and never list them", async (t) => {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "hermes-conn-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const store = createHermesConnections({ dir });
  const created = await store.create({ name: "NAS", url: "nas.local:8642/ignored?x", token: "k".repeat(20) });
  assert.equal(created.url, "http://nas.local:8642");
  assert.equal(created.hasToken, true);
  assert.equal("token" in created, false);
  assert.equal(await store.token(created.id), "k".repeat(20));
  assert.doesNotMatch(await fsp.readFile(path.join(dir, "connections.json"), "utf8"), /kkkk/);
  if (process.platform !== "win32") assert.equal((await fsp.stat(path.join(dir, "tokens.json"))).mode & 0o777, 0o600);
  const kept = await store.update(created.id, { name: "NAS 2" });
  assert.equal(kept.hasToken, true, "leaving the token out keeps it");
  const cleared = await store.update(created.id, { token: "" });
  assert.equal(cleared.hasToken, false);
  assert.throws(() => normalizeGatewayUrl("http://user:pw@nas.local"), /key field/);
  assert.throws(() => normalizeGatewayUrl("file:///etc/passwd"));
});

test("discovery reads only gateway_state.json and .env, never state.db, and keeps keys server-side", async (t) => {
  const gateway = await mock(t, { profiles: { work: "work-profile-key-0123456789" } });
  const root = await fsp.mkdtemp(path.join(tmpdir(), "hermes-home-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const port = Number(new URL(gateway.url).port);
  await fsp.writeFile(path.join(root, "gateway_state.json"), JSON.stringify({ pid: process.pid, served_profiles: ["work"], platforms: { api_server: { state: "connected", metrics: { host: "0.0.0.0", port } } } }));
  await fsp.writeFile(path.join(root, ".env"), `# comment\nexport API_SERVER_KEY="${gateway.key}"\nOPENAI_API_KEY=sk-not-for-us\n`);
  await fsp.writeFile(path.join(root, "state.db"), "SQLite format 3");
  await fsp.mkdir(path.join(root, "profiles", "work"), { recursive: true });
  await fsp.writeFile(path.join(root, "profiles", "work", ".env"), "API_SERVER_KEY=work-profile-key-0123456789\n");
  await fsp.writeFile(path.join(root, "profiles", "work", "state.db"), "SQLite format 3");
  await fsp.mkdir(path.join(root, "profiles", "empty"), { recursive: true });
  await fsp.mkdir(path.join(root, "profiles", "../escape"), { recursive: true }).catch(() => {});

  const touched: string[] = [];
  const realRead = fsp.readFile, realStat = fsp.stat, realOpen = fsp.open;
  (fsp as { readFile: unknown }).readFile = (file: string, ...rest: unknown[]) => { touched.push(String(file)); return (realRead as (...a: unknown[]) => unknown)(file, ...rest); };
  (fsp as { stat: unknown }).stat = (file: string, ...rest: unknown[]) => { touched.push(String(file)); return (realStat as (...a: unknown[]) => unknown)(file, ...rest); };
  (fsp as { open: unknown }).open = (file: string, ...rest: unknown[]) => { touched.push(String(file)); return (realOpen as (...a: unknown[]) => unknown)(file, ...rest); };
  let found;
  try { found = await discoverHermes(root); } finally { Object.assign(fsp, { readFile: realRead, stat: realStat, open: realOpen }); }
  assert.ok(touched.length > 0);
  assert.deepEqual(touched.filter((file) => /state\.db/.test(file)), [], "state.db is never opened");
  assert.deepEqual(found.map((f) => [f.key, f.url, f.running, f.hasKey, f.multiplexed]), [
    ["default", `http://127.0.0.1:${port}`, true, true, false],
    ["profile:work", `http://127.0.0.1:${port}`, true, true, true],
  ]);
  assert.deepEqual(parseDotenv("A='x # y'\nB=z # note\n"), { A: "x # y", B: "z" });

  const h = await harness(t, { discoverRoot: root });
  const listed = await h.api("/api/hermes/discover");
  assert.equal(listed.body.found.length, 2);
  assert.doesNotMatch(JSON.stringify(listed.body), new RegExp(`${gateway.key}|work-profile-key`), "keys never reach the browser");
  const added = await h.api("/api/hermes/discover/add", "POST", { key: "profile:work" });
  assert.equal(added.status, 201);
  assert.equal(added.body.connection.profile, "work");
  await h.manager.pollNow();
  const state = await h.api("/api/hermes");
  assert.equal(state.body.bots[0].link, "online");
  const profiled = gateway.state.requests.filter((r) => r.path.startsWith("/p/work/"));
  assert.ok(profiled.length > 0);
  assert.ok(profiled.every((r) => r.auth === "Bearer work-profile-key-0123456789" && r.origin === null), "a profile uses its own key and no Origin");
  assert.equal((await h.api("/api/hermes/discover")).body.found.find((f: { key: string }) => f.key === "profile:work").added, true);
});

test("a remote profile typed into Settings as /p/<name> connects through that profile", async (t) => {
  const gateway = await mock(t, { profiles: { work: "work-profile-key-0123456789" } });
  const h = await harness(t);
  const url = `${gateway.url}/p/work/`;
  const probe = await h.api("/api/hermes/connections/test", "POST", { url, token: "work-profile-key-0123456789" });
  assert.equal(probe.body.ok, true, JSON.stringify(probe.body));
  const added = await h.api("/api/hermes/connections", "POST", { name: "Work", url, token: "work-profile-key-0123456789" });
  assert.deepEqual([added.status, added.body.connection.url, added.body.connection.profile], [201, gateway.url, "work"]);
  await h.manager.pollNow();
  assert.equal((await h.api("/api/hermes")).body.bots[0].link, "online");
  assert.ok(gateway.state.requests.filter((r) => r.auth === "Bearer work-profile-key-0123456789").every((r) => r.path.startsWith("/p/work/")));
  const moved = await h.api(`/api/hermes/connections/${added.body.connection.id}`, "PATCH", { url: gateway.url });
  assert.equal(moved.body.connection.profile ?? null, null, "a plain address drops the profile");
});

// ---------- manager + routes against the mock gateway ----------

test("several Hermes gateways show up as Bots; a wrong key reads as unauthorized and an outage as offline", async (t) => {
  const a = await mock(t, { version: "0.13.1", models: ["m-large", "m-small"] });
  const b = await mock(t);
  const c = await mock(t);
  const h = await harness(t);
  assert.deepEqual((await h.api("/api/hermes")).body, { bots: [], config: { t3: false, hermes: false } });
  const idA = await connect(h, a);
  await connect(h, b, { name: "Second" });
  const wrong = await h.api("/api/hermes/connections", "POST", { name: "Wrong", url: c.url, token: "definitely-the-wrong-key-123" });
  assert.equal(wrong.status, 201);
  assert.equal((await h.api("/api/hermes/connections", "POST", { url: b.url, token: b.key })).body.code, "duplicate");
  await h.manager.pollNow();
  const state = (await h.api("/api/hermes")).body;
  assert.deepEqual(state.config, { t3: false, hermes: true });
  assert.deepEqual(state.bots.map((bot: { name: string; link: string }) => [bot.name, bot.link]), [["Nas Hermes", "online"], ["Second", "online"], ["Wrong", "unauthorized"]]);
  const botA = state.bots[0];
  assert.equal(botA.version, "0.13.1");
  assert.deepEqual(botA.models, ["m-large", "m-small"]);
  assert.equal(botA.model, "m-large");
  const listed = (await h.api("/api/hermes/connections")).body.connections;
  assert.deepEqual(listed.map((c: { hasToken: boolean }) => c.hasToken), [true, true, true]);

  const probe = await h.api("/api/hermes/connections/test", "POST", { url: a.url, token: "nope-nope-nope-nope" });
  assert.deepEqual([probe.body.ok, probe.body.link], [false, "unauthorized"]);
  const good = await h.api("/api/hermes/connections/test", "POST", { url: a.url, id: idA });
  assert.deepEqual([good.body.ok, good.body.link, good.body.version], [true, "online", "0.13.1"], "testing a saved connection reuses its stored key");

  a.state.down = true;
  await h.manager.pollNow();
  await h.waitFor(() => h.lastBots()?.bots.find((bot) => bot.id === idA)?.link === "offline", "offline");
  a.state.down = false;
  await h.manager.pollNow();
  await h.waitFor(() => h.lastBots()?.bots.find((bot) => bot.id === idA)?.link === "online", "back online");

  const off = await h.api(`/api/hermes/connections/${idA}`, "PATCH", { enabled: false });
  assert.equal(off.body.connection.enabled, false);
  await h.waitFor(() => h.lastBots()?.bots.find((bot) => bot.id === idA)?.link === "disabled", "disabled");
  assert.equal((await h.api(`/api/hermes/connections/${wrong.body.connection.id}`, "DELETE")).status, 200);
  assert.equal((await h.api("/api/hermes")).body.bots.length, 2);
  assert.doesNotMatch(h.everything(), new RegExp(`${a.key}|definitely-the-wrong-key-123|nope-nope-nope`));
});

test("a chat streams deltas to the browser and lands in the stored transcript", async (t) => {
  const gateway = await mock(t);
  const h = await harness(t);
  const id = await connect(h, gateway);
  const sent = await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "hi there" });
  assert.equal(sent.status, 200);
  const sid = sent.body.sessionId as string;
  const final = await h.waitFor(() => h.items(sid).find((i) => i.kind === "assistant" && !i.streaming), "final reply");
  assert.equal((final as { text: string }).text, "Hello from mock Hermes.");
  assert.equal(h.deltas(sid), "", "a reply shorter than the secret hold-back window arrives whole");
  assert.ok(h.items(sid).some((i) => i.kind === "reasoning"));
  assert.ok(h.items(sid).some((i) => i.kind === "usage" && i.total === 17));
  await h.waitFor(() => h.pushes.length > 0, "finished push");
  assert.deepEqual({ ...h.pushes[0] }, { title: "Nas Hermes", body: "Hello from mock Hermes.", tag: `hermes:${id}:${sid}`, url: `/?hermes=${id}&session=${sid}` });
  const transcript = await h.api(`/api/hermes/bots/${id}/sessions/${sid}`);
  assert.deepEqual(transcript.body.items.map((i: HermesItem) => [i.kind, (i as { text?: string }).text]), [["user", "hi there"], ["usage", undefined], ["assistant", "Hello from mock Hermes."]]);
  const sessions = (await h.api(`/api/hermes/bots/${id}/sessions`)).body.sessions;
  assert.equal(sessions[0].id, sid);
  assert.equal(sessions[0].title, "hi there");
  const run = gateway.state.requests.find((r) => r.path === "/v1/runs");
  assert.equal(run?.auth, `Bearer ${gateway.key}`);
});

test("approval cards round-trip the exact choice, prompt id and generation; stale answers are refused", async (t) => {
  const gateway = await mock(t);
  const h = await harness(t);
  const id = await connect(h, gateway);
  const sid = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "please approve the cleanup" })).body.sessionId;
  const card = await h.waitFor(() => h.items(sid).find((i) => i.kind === "approval"), "approval card") as Extract<HermesItem, { kind: "approval" }>;
  assert.deepEqual([card.command, card.description, card.choices, card.status], ["rm -rf /tmp/build", "Delete the build folder", ["once", "session", "always", "deny"], "pending"]);
  await h.waitFor(() => h.lastBots()?.bots[0].waiting === 1 && h.lastBots()?.bots[0].activity === "waiting", "Needs You count");
  await h.waitFor(() => h.pushes.some((p) => p.body === "Nas Hermes needs you"), "waiting push");
  assert.equal((await h.api(`/api/hermes/bots/${id}/sessions/${sid}/requests/${card.requestId}`, "POST", { kind: "approval", choice: "sometimes" })).status, 400);
  assert.equal((await h.api(`/api/hermes/bots/${id}/sessions/${sid}/requests/${card.requestId}`, "POST", { kind: "approval", choice: "session" })).status, 200);
  assert.deepEqual(gateway.state.answers.at(-1), { kind: "approval", body: { request_id: card.requestId, execution_generation: 1, choice: "session" } });
  const answered = await h.waitFor(() => h.items(sid).find((i) => i.kind === "approval" && i.status === "answered"), "answered card");
  assert.equal((answered as { answer: string }).answer, "session");
  await h.waitFor(() => h.items(sid).find((i) => i.kind === "assistant" && i.text === "Done (session)." && !i.streaming), "reply after approval");
  const again = await h.api(`/api/hermes/bots/${id}/sessions/${sid}/requests/${card.requestId}`, "POST", { kind: "approval", choice: "once" });
  assert.deepEqual([again.status, again.body.code], [409, "request_gone"]);
  await h.waitFor(() => h.lastBots()?.bots[0].waiting === 0, "Needs You clears");

  const sid2 = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "approve something else" })).body.sessionId;
  const card2 = await h.waitFor(() => h.items(sid2).find((i) => i.kind === "approval"), "second card") as Extract<HermesItem, { kind: "approval" }>;
  await h.api(`/api/hermes/bots/${id}/sessions/${sid2}/requests/${card2.requestId}`, "POST", { kind: "approval", choice: "deny" });
  await h.waitFor(() => h.items(sid2).find((i) => i.kind === "assistant" && i.text === "Okay, I won't delete it." && !i.streaming), "deny reply");
  assert.ok(h.items(sid2).some((i) => i.kind === "tool" && i.status === "failed"));
});

test("clarify cards send the chosen option back; Stop cancels a run that waits on the user", async (t) => {
  const gateway = await mock(t);
  const h = await harness(t);
  const id = await connect(h, gateway);
  const sid = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "clarify the color" })).body.sessionId;
  const card = await h.waitFor(() => h.items(sid).find((i) => i.kind === "clarify"), "clarify card") as Extract<HermesItem, { kind: "clarify" }>;
  assert.deepEqual([card.question, card.choices, card.allowText], ["Which color?", ["Red", "Blue"], true]);
  assert.equal((await h.api(`/api/hermes/bots/${id}/sessions/${sid}/requests/${card.requestId}`, "POST", { kind: "approval", choice: "once" })).status, 400, "a clarify takes text");
  await h.api(`/api/hermes/bots/${id}/sessions/${sid}/requests/${card.requestId}`, "POST", { kind: "clarify", text: "Blue" });
  assert.deepEqual(gateway.state.answers.at(-1), { kind: "clarify", body: { request_id: card.requestId, execution_generation: 1, answer: "Blue" } });
  await h.waitFor(() => h.items(sid).find((i) => i.kind === "assistant" && i.text === "You chose Blue." && !i.streaming), "clarify reply");

  const sid2 = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "approve then stop" })).body.sessionId;
  await h.waitFor(() => h.items(sid2).find((i) => i.kind === "approval"), "card to stop");
  assert.equal((await h.api(`/api/hermes/bots/${id}/sessions/${sid2}/interrupt`, "POST", {})).status, 200);
  await h.waitFor(() => h.items(sid2).find((i) => i.kind === "approval" && i.status !== "pending"), "card settles on stop");
  assert.ok(gateway.state.requests.some((r) => r.path.endsWith("/stop")));
});

test("unknown Hermes events render as fallback cards; a waiting one can be dismissed", async (t) => {
  const gateway = await mock(t, { promptTimeoutMs: 5_000 });
  const h = await harness(t);
  const id = await connect(h, gateway);
  const sid = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "a mystery and a subagent" })).body.sessionId;
  const info = await h.waitFor(() => h.items(sid).find((i) => i.kind === "unknown" && i.eventType === "browser.handoff"), "info fallback") as Extract<HermesItem, { kind: "unknown" }>;
  assert.equal(info.needsResponse, false);
  assert.match(info.summary, /something new/);
  const ask = await h.waitFor(() => h.items(sid).find((i) => i.kind === "unknown" && i.eventType === "handoff.request"), "waiting fallback") as Extract<HermesItem, { kind: "unknown" }>;
  assert.deepEqual([ask.needsResponse, ask.status], [true, "pending"]);
  await h.waitFor(() => h.lastBots()?.bots[0].waiting === 1, "unknown prompt counts in Needs You");
  await h.api(`/api/hermes/bots/${id}/sessions/${sid}/requests/${ask.requestId}`, "POST", { kind: "unknown", dismiss: true });
  await h.waitFor(() => h.items(sid).find((i) => i.kind === "unknown" && i.eventType === "handoff.request" && i.status === "cancelled"), "dismissed");
  const sub = await h.waitFor(() => h.items(sid).find((i) => i.kind === "subagent" && i.status === "done"), "subagent card");
  assert.equal((sub as { detail: string }).detail, "Found three options.");
  await h.waitFor(() => h.items(sid).find((i) => i.kind === "assistant" && !i.streaming), "reply");
  await h.waitFor(() => h.lastBots()?.bots[0].activity === "idle", "idle once the turn ends");
  // Hermes stores only the messages; reopening the chat still shows this turn's cards, in place.
  const reopened = (await h.api(`/api/hermes/bots/${id}/sessions/${sid}`)).body.items as HermesItem[];
  assert.deepEqual(reopened.map((i) => i.kind), ["user", "unknown", "unknown", "subagent", "usage", "assistant"]);
});

test("a restarted Threebot picks up a run that was waiting on an approval", async (t) => {
  const gateway = await mock(t, { promptTimeoutMs: 60_000 });
  const h = await harness(t);
  const id = await connect(h, gateway);
  const sid = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "please approve the cleanup" })).body.sessionId;
  const card = await h.waitFor(() => h.items(sid).find((i) => i.kind === "approval"), "approval card") as Extract<HermesItem, { kind: "approval" }>;
  await h.manager.stop();
  // Approvals sent by the restarted Threebot wait until the test lets them through.
  const held: Array<() => void> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/approval")) await new Promise<void>((resolve) => held.push(resolve));
    return fetch(input, init);
  };
  const again = createHermesManager({ dir: h.dir, pollMs: 60_000, sendPush: () => {}, locale: () => "en", hasT3: () => false, log: () => {}, fetchImpl });
  t.after(() => again.stop());
  await again.start();
  await again.pollNow();
  const reopened = await h.waitFor(async () => (await again.transcript(id, sid)).find((i) => i.kind === "approval" && i.status === "pending"), "pending card after restart");
  assert.ok(reopened);
  // Turned off and on again, it still waits.
  await again.updateConnection(id, { enabled: false });
  await again.updateConnection(id, { enabled: true });
  await again.pollNow();
  await h.waitFor(async () => (await again.transcript(id, sid)).find((i) => i.kind === "approval" && i.status === "pending"), "pending card after off and on");
  // Two answers at once: the first claims the prompt, the second is refused rather than shown,
  // even when the connection is turned off and on while the first is still on its way.
  const first = again.answer(id, sid, card.requestId, { kind: "approval", choice: "once" });
  await h.waitFor(() => held.length === 1, "approval in flight");
  await again.updateConnection(id, { enabled: false });
  await again.updateConnection(id, { enabled: true });
  await again.pollNow();
  await h.waitFor(async () => (await again.transcript(id, sid)).find((i) => i.kind === "approval"), "card after reconnect");
  await assert.rejects(again.answer(id, sid, card.requestId, { kind: "approval", choice: "deny" }), (error: { status: number; code: string }) => error.status === 409 && error.code === "answering");
  held.shift()!();
  await first;
  const settled = await h.waitFor(async () => (await again.transcript(id, sid)).find((i) => i.kind === "approval" && i.status === "answered"), "answered card");
  assert.equal((settled as { answer: string }).answer, "once");
  assert.deepEqual(gateway.state.answers.at(-1), { kind: "approval", body: { request_id: card.requestId, execution_generation: 1, choice: "once" } });
  assert.equal(gateway.state.answers.length, 1);
  await again.stop();
});

test("a dropped event stream resumes from Last-Event-ID without repeating text", async (t) => {
  const gateway = await mock(t, { pace: 15 });
  const h = await harness(t);
  const id = await connect(h, gateway);
  const sid = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "drop the line once, long reply" })).body.sessionId;
  const final = await h.waitFor(() => h.items(sid).find((i) => i.kind === "assistant" && !i.streaming), "reply after reconnect");
  assert.equal((final as { text: string }).text, LONG_REPLY);
  const streams = gateway.state.requests.filter((r) => r.path.endsWith("/events"));
  assert.ok(streams.length >= 2, "the client reconnected");
  assert.ok(Number(streams.at(-1)!.lastEventId) >= 2, "and resumed from the last seq it saw");
  const streamed = h.deltas(sid);
  assert.ok(streamed.length > 0 && LONG_REPLY.startsWith(streamed), "streamed text is a clean prefix: nothing repeated after the resume");
});

test("a failed turn shows an error row, cron results land in their own conversation, models switch per session", async (t) => {
  const gateway = await mock(t);
  gateway.finishJob("j1", "Morning digest", "ok");
  const h = await harness(t);
  const id = await connect(h, gateway); // primes: runs from before Threebot was watching aren't replayed
  const sid = (await h.api(`/api/hermes/bots/${id}/sessions/new/messages`, "POST", { text: "this will fail" })).body.sessionId;
  const error = await h.waitFor(() => h.items(sid).find((i) => i.kind === "error"), "error row");
  assert.equal((error as { text: string }).text, "Provider error: rate limited");

  await h.manager.pollNow();
  assert.equal(h.items("cron").length, 0);
  gateway.finishJob("j1", "Morning digest", "error", `token ${gateway.key} rejected`);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await h.manager.pollNow();
  const cron = await h.waitFor(() => h.items("cron").find((i) => i.kind === "cron"), "cron row") as Extract<HermesItem, { kind: "cron" }>;
  assert.deepEqual([cron.job, cron.status], ["Morning digest", "failed"]);
  assert.doesNotMatch(cron.text ?? "", new RegExp(gateway.key));
  assert.ok(h.pushes.some((p) => p.body === "Scheduled task “Morning digest” failed"));
  assert.ok((await h.api(`/api/hermes/bots/${id}/sessions`)).body.sessions.some((s: { id: string }) => s.id === "cron"));
  assert.equal((await h.api(`/api/hermes/bots/${id}/sessions/cron/messages`, "POST", { text: "hi" })).status, 400);

  assert.equal((await h.api(`/api/hermes/bots/${id}/model`, "POST", { model: "hermes-fast", sessionId: sid })).status, 200);
  assert.ok(gateway.state.requests.some((r) => r.path === `/api/sessions/${sid}/model`));
  await h.waitFor(() => h.lastBots()?.bots[0].model === "hermes-fast", "model switch");
  const reset = await h.api(`/api/hermes/bots/${id}/sessions/${sid}/command`, "POST", { command: "reset" });
  assert.equal(reset.status, 200);
  assert.notEqual(reset.body.sessionId, sid);
  assert.equal((await h.api(`/api/hermes/bots/${id}/sessions/${sid}/command`, "POST", { command: "compress" })).status, 501);
  assert.doesNotMatch(h.everything(), new RegExp(gateway.key));
});

// ---------- the real gateway, with no T3 Code at all ----------

test("Threebot boots with no T3 Code and serves Hermes Bots", async (t) => {
  const gateway = await mock(t);
  const root = await fsp.mkdtemp(path.join(tmpdir(), "hermes-boot-"));
  const password = "hermes-boot-password";
  const child = spawn(process.execPath, [fileURLToPath(new URL("./gateway.mts", import.meta.url))], {
    env: {
      PATH: path.dirname(process.execPath), HOME: path.join(root, "home"), CODEX_HOME: path.join(root, "codex"), HOST: "127.0.0.1", PORT: "0",
      BOTS_ROOT: path.join(root, "bots"), T3_URL: "http://127.0.0.1:9", BOT_PASSWORD: password, BOT_MCP_TOKEN: "hermes-boot-mcp-token",
      VAULT_FILE: path.join(root, "vault.enc"), VAULT_KEY_FILE: path.join(root, "vault-key"), T3_SECRETS_DIR: path.join(root, "secrets"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  t.after(async () => {
    if (child.exitCode === null) { const exit = once(child, "exit"); child.kill(); await exit; }
    await fsp.rm(root, { recursive: true, force: true });
  });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`gateway didn't start\n${output}`)), 20_000);
    child.once("close", (code) => { clearTimeout(timer); reject(new Error(`gateway exited ${code}\n${output}`)); });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const listening = /bot gateway on http:\/\/[^:]+:(\d+) /.exec(output);
      if (listening) { clearTimeout(timer); resolve(Number(listening[1])); }
    });
  });
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/hermes`)).status, 401, "Hermes routes sit behind the login");
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const call = async (route: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + route, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const config = await call("/api/config");
  assert.equal(config.body.needsT3Setup, true);
  const added = await call("/api/hermes/connections", "POST", { name: "Boot Hermes", url: gateway.url, token: gateway.key });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  let state: { bots: Array<{ link: string }>; config: { t3: boolean; hermes: boolean } } | null = null;
  for (let i = 0; i < 100; i++) {
    state = (await call("/api/hermes")).body;
    if (state?.bots[0]?.link === "online") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(state?.bots[0]?.link, "online");
  assert.deepEqual(state?.config, { t3: false, hermes: true });
  const sent = await call(`/api/hermes/bots/${added.body.connection.id}/sessions/new/messages`, "POST", { text: "hello" });
  assert.equal(sent.status, 200);
  assert.doesNotMatch(output, new RegExp(gateway.key), "the key never reaches the gateway's logs");
});
