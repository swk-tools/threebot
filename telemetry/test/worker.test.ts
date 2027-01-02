import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { validatePing } from "../src/schema.ts";
import worker, { LABS, PUBLIC_MIN_INSTALLS, labOf, percentages, prune, publicStats, stats, storePing, type D1Database, type D1PreparedStatement, type D1Result } from "../src/worker.ts";

const ID = "3f6c2a51-8d1e-4b7a-9c0f-2e5d7a1b4c93";
const ping = (extra: Record<string, unknown> = {}) => ({
  schema: 1, installId: ID, threebot: "0.1.5", t3code: "0.1.8-nightly.20261106.4275", node: "22.18.0", os: "linux", arch: "x64",
  bots: "2-5", routines: "1", features: { projects: true, autoUpdate: false, freshSessionRoutines: true },
  tokens: { "claude-opus-5-5": { turns: 3, inputTokens: 1200, cachedInputTokens: 900, cacheCreationTokens: 100, outputTokens: 300 } },
  ...extra,
});

/** D1 over node:sqlite, running the real schema.sql. */
function fakeD1(schema = "schema.sql"): D1Database & { sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL(`../${schema}`, import.meta.url), "utf8"));
  const statement = (query: string, values: unknown[] = []): D1PreparedStatement => ({
    bind: (...next) => statement(query, next),
    run: async (): Promise<D1Result> => ({ results: [], meta: { changes: Number(sqlite.prepare(query).run(...(values as never[])).changes) } }),
    all: async <T,>() => ({ results: sqlite.prepare(query).all(...(values as never[])) as T[], meta: {} }),
  });
  return { sqlite, prepare: (query) => statement(query), batch: async (list) => Promise.all(list.map((s) => s.run())) };
}
const post = (body: unknown, headers: Record<string, string> = {}) => new Request("https://collector.example/v1/ping", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("validation keeps only documented fields", () => {
  const result = validatePing({ ...ping({ installType: "runtime" }), hostname: "nas.local", email: "a@b.c", features: { ...ping().features, vault: true }, tokens: { m: { ...ping().tokens["claude-opus-5-5"], title: "x" } } });
  assert.ok(result.ok);
  assert.deepEqual(Object.keys(result.ping).sort(), ["arch", "bots", "features", "installId", "installType", "node", "os", "routines", "schema", "t3code", "threebot", "tokens"]);
  assert.equal(result.ping.installType, "runtime");
  assert.deepEqual(Object.keys(result.ping.features).sort(), ["autoUpdate", "freshSessionRoutines", "projects"]);
  assert.deepEqual(Object.keys(result.ping.tokens!.m).sort(), ["cacheCreationTokens", "cachedInputTokens", "inputTokens", "outputTokens", "turns"]);
  // No tokens section or installType (older clients), and invalid installType, stay schema-1 compatible.
  const { tokens: _, ...noTokens } = ping();
  const older = validatePing({ ...noTokens, t3code: null, routines: null });
  assert.ok(older.ok); assert.equal(older.ping.tokens, null); assert.equal(older.ping.installType, null);
  const unknownInstall = validatePing(ping({ installType: "brew" }));
  assert.ok(unknownInstall.ok); assert.equal(unknownInstall.ping.installType, null);
});

test("validation refuses anything outside the documented forms", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["schema", { schema: 2 }], ["installId", { installId: "nas-hostname" }], ["installId", { installId: "3f6c2a51-8d1e-1b7a-9c0f-2e5d7a1b4c93" }],
    ["version", { threebot: "my laptop" }], ["t3code", { t3code: 5 }], ["os", { os: "jaimes-mac" }], ["arch", { arch: "" }],
    ["bots", { bots: 3 }], ["bots", { bots: "3" }], ["routines", { routines: "12" }], ["features", { features: { projects: "yes" } }],
    ["model", { tokens: { "/Users/sam/secret": ping().tokens["claude-opus-5-5"] } }], ["model", { tokens: { "has space": ping().tokens["claude-opus-5-5"] } }],
    ["negative", { tokens: { m: { ...ping().tokens["claude-opus-5-5"], outputTokens: -1 } } }], ["fraction", { tokens: { m: { ...ping().tokens["claude-opus-5-5"], turns: 1.5 } } }],
    ["huge", { tokens: { m: { ...ping().tokens["claude-opus-5-5"], inputTokens: 1e15 } } }],
    ["models", { tokens: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`m${i}`, ping().tokens["claude-opus-5-5"]])) }],
  ];
  for (const [label, change] of bad) assert.equal(validatePing(ping(change)).ok, false, label);
  assert.equal(validatePing(null).ok, false); assert.equal(validatePing([]).ok, false);
});

test("the Worker stores one ping per install per day, with no request data", async () => {
  const db = fakeD1();
  const env = { DB: db, STATS_TOKEN: "dashboard-secret" };
  assert.equal((await worker.fetch(post(ping(), { "cf-connecting-ip": "203.0.113.9", "user-agent": "secret-agent" }), env)).status, 204);
  assert.equal((await worker.fetch(post(ping()), env)).status, 429, "second ping the same day");
  assert.equal((await worker.fetch(post({ ...ping(), installId: "not-a-uuid" }), env)).status, 400);
  assert.equal((await worker.fetch(post("{not json"), env)).status, 400);
  assert.equal((await worker.fetch(post("x".repeat(20000)), env)).status, 400, "too large");
  assert.equal((await worker.fetch(new Request("https://collector.example/v1/ping"), env)).status, 405);
  const rows = db.sqlite.prepare("SELECT * FROM pings").all();
  assert.equal(rows.length, 1);
  const stored = JSON.stringify([rows, db.sqlite.prepare("SELECT * FROM tokens").all()]);
  assert.doesNotMatch(stored, /203\.0\.113\.9|secret-agent/);
  assert.deepEqual(db.sqlite.prepare("SELECT model, turns, input_tokens, cached_input_tokens, cache_creation_tokens, output_tokens FROM tokens").all().map((r) => ({ ...r })),
    [{ model: "claude-opus-5-5", turns: 3, input_tokens: 1200, cached_input_tokens: 900, cache_creation_tokens: 100, output_tokens: 300 }]);
});

test("stats need the token and sum installs and tokens per day", async () => {
  const db = fakeD1();
  const env = { DB: db, STATS_TOKEN: "dashboard-secret" };
  await worker.fetch(post(ping({ os: "win32", installType: "exe" })), env);
  await worker.fetch(post(ping({ installId: "0b8e4f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b", threebot: "0.1.4", os: "darwin" })), env);
  assert.equal((await worker.fetch(new Request("https://collector.example/v1/stats"), env)).status, 404);
  assert.equal((await worker.fetch(new Request("https://collector.example/v1/stats", { headers: { authorization: "Bearer wrong" } }), env)).status, 404);
  assert.equal((await worker.fetch(new Request("https://collector.example/v1/stats"), { DB: db })).status, 404, "no token configured");
  const response = await worker.fetch(new Request("https://collector.example/v1/stats?days=7", { headers: { authorization: "Bearer dashboard-secret" } }), env);
  assert.equal(response.status, 200);
  const body = await response.json() as Awaited<ReturnType<typeof stats>>;
  assert.equal((body.installsByDay[0] as { installs: number }).installs, 2);
  assert.deepEqual(body.installsByVersion.map((r) => (r as { threebot: string }).threebot).sort(), ["0.1.4", "0.1.5"]);
  assert.deepEqual(body.installsByOs.map((r) => ({ os: (r as { os: string }).os, installs: (r as { installs: number }).installs })).sort((a, b) => a.os.localeCompare(b.os)), [
    { os: "darwin", installs: 1 },
    { os: "win32", installs: 1 },
  ]);
  assert.deepEqual(body.installsByInstallType.map((r) => ({ install_type: (r as { install_type: string }).install_type, installs: (r as { installs: number }).installs })).sort((a, b) => a.install_type.localeCompare(b.install_type)), [
    { install_type: "exe", installs: 1 },
    { install_type: "unknown", installs: 1 },
  ]);
  assert.deepEqual(body.tokensByModel.map((r) => ({ ...r as object, day: undefined })), [{ day: undefined, model: "claude-opus-5-5", turns: 6, input_tokens: 2400, cached_input_tokens: 1800, cache_creation_tokens: 200, output_tokens: 600, installs: 2 }]);
});

test("dashboard queries run against the schema", () => {
  const db = fakeD1();
  const queries = readFileSync(new URL("../queries.sql", import.meta.url), "utf8").split(";").map((q) => q.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean);
  assert.ok(queries.length >= 8);
  for (const query of queries) db.sqlite.prepare(query).all();
});

test("the daily prune drops rows older than 400 days and keeps the rest", async () => {
  const db = fakeD1();
  const old = validatePing(ping()); assert.ok(old.ok);
  await storePing(db, old.ping, "2025-10-01");
  await storePing(db, old.ping, "2026-11-07");
  await prune(db, "2026-11-07");
  const days = (table: string) => (db.sqlite.prepare(`SELECT day FROM ${table} ORDER BY day`).all() as { day: string }[]).map((r) => r.day);
  assert.deepEqual(days("pings"), ["2026-11-07"]);
  assert.deepEqual(days("tokens"), ["2026-11-07"]);
});

// ---------------------------------------------------------------------------------------------------
// GET /v1/public: the aggregate threebot.dev/stats/ publishes.
// ---------------------------------------------------------------------------------------------------

const uuid = (n: number) => `${n.toString(16).padStart(8, "0")}-1c2d-4e3f-8a9b-0c1d2e3f4a5b`;
const usage = (turns: number, inputTokens: number, outputTokens: number) => ({ turns, inputTokens, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens });
async function seed(db: D1Database, day: string, n: number, extra: (i: number) => Record<string, unknown>) {
  for (let i = 0; i < n; i++) {
    const result = validatePing(ping({ installId: uuid(i + 1), ...extra(i) }));
    assert.ok(result.ok, result.ok ? "" : result.error);
    await storePing(db, result.ping, day);
  }
}

test("labOf groups raw model ids into the six public labs", () => {
  const cases: Record<string, string> = {
    "claude-opus-5-5": "Anthropic", "anthropic/claude-sonnet-4.5": "Anthropic", "haiku-4": "Anthropic",
    "gpt-5.5": "OpenAI", "gpt-5-codex": "OpenAI", "openai/gpt-oss-120b": "OpenAI", "o3": "OpenAI", "o4-mini": "OpenAI", "o1-preview": "OpenAI",
    "gemini-3-pro": "Google", "google/gemma-3": "Google",
    "glm-4.6": "Z.ai (GLM)", "zhipu-chat": "Z.ai (GLM)", "z.ai/coder": "Z.ai (GLM)", "z-ai/coder": "Z.ai (GLM)",
    "deepseek-v3.2": "DeepSeek",
    "grok-code-fast-1": "xAI / Other", "llama-3.1-405b": "xAI / Other", "qwen3-coder": "xAI / Other", "kimi-k2-0905": "xAI / Other", "mistral-large": "xAI / Other", "minimax-m2": "xAI / Other", "other": "xAI / Other",
    "foo3": "xAI / Other", "AIDC-AI/Marco-o1": "xAI / Other", "stepfun/step-o1": "xAI / Other", "openai/o3-mini": "OpenAI",
  };
  for (const [model, lab] of Object.entries(cases)) assert.equal(labOf(model), lab, model);
});

test("percentages are in steps of 10 and always add up to 100", () => {
  assert.deepEqual(percentages({ a: 1, b: 1, c: 1 }, ["a", "b", "c"]), { a: 40, b: 30, c: 30 });
  assert.deepEqual(percentages({ a: 4, b: 3, c: 1 }, ["a", "b", "c"]), { a: 50, b: 40, c: 10 });
  assert.deepEqual(percentages({ a: 999, b: 1, c: 1 }, ["a", "b", "c"]), { a: 100, b: 0, c: 0 });
  assert.deepEqual(percentages({ a: 0, b: 0 }, ["a", "b"]), { a: 0, b: 0 });
});

test("a platform row fits every install count from 10 up", () => {
  // Every split of 3 to 60 installs, and the counts that could have produced each published row.
  const MOST = 60;
  const os = new Map<string, Set<number>>(), arch = new Map<string, Set<number>>();
  const add = (map: Map<string, Set<number>>, row: Record<string, number>, n: number) => { const key = Object.values(row).join("/"); map.set(key, (map.get(key) ?? new Set<number>()).add(n)); };
  for (let n = PUBLIC_MIN_INSTALLS; n <= MOST; n++) for (let a = 0; a <= n; a++) {
    add(arch, percentages({ x64: a, arm64: n - a }, ["x64", "arm64"]), n);
    for (let b = 0; b <= n - a; b++) add(os, percentages({ macOS: a, Linux: b, Windows: n - a - b }, ["macOS", "Linux", "Windows"]), n);
  }
  assert.equal(os.size * arch.size, 66 * 11, "every row there can be");
  for (const [osKey, osCounts] of os) for (const [archKey, archCounts] of arch) {
    for (let n = 10; n <= MOST; n++) assert.ok(osCounts.has(n) && archCounts.has(n), `${osKey} with ${archKey} rules out ${n} installs`);
  }
});

test("platform shares are one row per complete UTC month, the same in every later snapshot", async () => {
  const db = fakeD1();
  const month = async (name: string, from: number, to: number, installs: string[], arch = "x64") => {
    for (let day = from; day <= to; day++) await seed(db, `${name}-${String(day).padStart(2, "0")}`, installs.length, (i) => ({ os: installs[i], arch: i ? "x64" : arch }));
  };
  const months = async (today: string) => (await publicStats(db, today)).platformMonths;
  const row = (name: string, macOS: number, Linux: number, Windows: number) => ({ month: name, os: { macOS, Linux, Windows }, arch: { x64: 100, arm64: 0 } });
  const october = row("2026-10", 40, 40, 20), december = row("2026-12", 0, 0, 100), january = row("2027-01", 0, 100, 0);

  // Five installs for 28 days, then silence. The month appears once it has ended, and no row follows it.
  await month("2026-10", 1, 28, ["darwin", "darwin", "linux", "linux", "win32"]);
  assert.deepEqual(await months("2026-10-31"), []);
  const quiet = await publicStats(db, "2026-11-18");
  assert.deepEqual(quiet.platformMonths, [october]);
  assert.equal(quiet.latestDay, "2026-10-28", "the platform month doesn't move the newest day");

  // November has 13 days with 3 installs on a listed system and CPU, one too few; the others have 2.
  await month("2026-11", 16, 16, ["linux", "linux", "freebsd"]);
  await month("2026-11", 17, 17, ["linux", "linux", "linux"], "riscv64");
  await month("2026-11", 18, 30, ["linux", "linux", "linux"]);
  await month("2026-12", 1, 31, ["win32", "win32", "win32"]);
  assert.deepEqual(await months("2026-12-31"), [october]);
  await month("2027-01", 1, 31, ["linux", "linux", "linux"]);
  for (const today of ["2027-01-01", "2027-01-02", "2027-01-31"]) assert.deepEqual(await months(today), [october, december], today);
  for (const today of ["2027-02-01", "2027-02-28"]) assert.deepEqual(await months(today), [december, january], `${today}: October is out of range`);
});

test("GET /v1/public publishes lab sums, cached for threebot.dev", async () => {
  const db = fakeD1();
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  // Yesterday, 4 installs: all on Claude, 3 on GPT, 1 on DeepSeek, 2 on Grok.
  await seed(db, yesterday, 4, (i) => ({
    os: ["darwin", "linux", "win32", "linux"][i], arch: ["arm64", "x64", "x64", "arm64"][i],
    tokens: {
      "claude-opus-5-5": usage(10, 1000, 100),
      ...(i < 3 ? { "gpt-5.5": usage(5, 500, 50) } : {}),
      ...(i === 0 ? { "deepseek-v3.2": usage(2, 200, 20) } : {}),
      ...(i >= 2 ? { "grok-code-fast-1": usage(1, 100, 10) } : {}),
    },
  }));
  // Today is still in progress, so none of it is published.
  await seed(db, today, 3, (i) => ({ installId: uuid(20 + i) }));
  const response = await worker.fetch(new Request("https://collector.example/v1/public"), { DB: db });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(response.headers.get("cache-control"), "public, max-age=900");
  assert.equal(response.headers.get("access-control-allow-origin"), "https://threebot.dev");
  const text = await response.text();
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body), ["schema", "generatedAt", "note", "firstDay", "latestDay", "labs", "days", "platformMonths", "platformDays"]);
  assert.equal(body.schema, 1);
  assert.match(body.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(body.labs, [...LABS]);
  assert.equal(body.firstDay, yesterday); assert.equal(body.latestDay, yesterday);
  assert.equal(body.days.length, 1);
  const [day] = body.days;
  for (const metric of ["tokens", "output", "turns"]) assert.deepEqual(Object.keys(day[metric]), [...LABS], metric);
  assert.equal(day.tokens.Anthropic, 4 * 1100);
  assert.equal(day.tokens.OpenAI, 3 * 550);
  assert.equal(day.output.OpenAI, 3 * 50);
  assert.equal(day.turns.Anthropic, 40);
  assert.equal(day.turns.OpenAI, 20, "15 turns, rounded up to the next 10");
  // The threshold is per day, not per lab: labs are coarse enough to publish once the day has 3 installs.
  assert.equal(day.tokens.DeepSeek, 220);
  assert.equal(day.tokens["xAI / Other"], 2 * 110);
  assert.equal(day.turns["xAI / Other"], 10, "2 turns are never 0");
  assert.equal(day.tokens.Google, 0); assert.equal(day.turns.Google, 0);
  // The copy in the repo, shown until the site's first deploy, describes the numbers the same way.
  assert.equal(JSON.parse(readFileSync(new URL("../../web/public/welcome/stats/data.json", import.meta.url), "utf8")).note, body.note);
  // Nothing identifying: no install IDs, raw model ids, versions or install counts.
  assert.doesNotMatch(text, /install_?id|"installs"|claude-opus|gpt-5|deepseek-v|grok-code|0\.1\.5|22\.18|nightly/i);
  for (let i = 1; i <= 4; i++) assert.ok(!text.includes(uuid(i)), `install ${i}`);
  assert.equal((await worker.fetch(new Request("https://collector.example/v1/public", { method: "POST" }), { DB: db })).status, 405);
});

test("GET /v1/public leaves out days with fewer installs than the threshold", async () => {
  const db = fakeD1();
  assert.equal(PUBLIC_MIN_INSTALLS, 3);
  // Day 1: two installs only: nothing about it is published.
  await seed(db, "2026-12-01", 2, () => ({}));
  // Day 2: three installs (one also on Gemini): published whole.
  await seed(db, "2026-12-02", 3, (i) => ({ tokens: { "claude-opus-5-5": usage(1, 10, 1), ...(i === 0 ? { "gemini-3-pro": usage(9, 900, 90) } : {}) } }));
  await seed(db, "2026-12-03", 3, () => ({}));
  const body = await publicStats(db, "2026-12-04", Date.parse("2026-12-04T12:00:00Z"));
  assert.equal(body.generatedAt, "2026-12-04T12:00:00Z");
  assert.deepEqual(body.days.map((d) => d.day), ["2026-12-02", "2026-12-03"]);
  assert.equal(body.days[0].tokens.Google, 990);
  assert.equal(body.days[0].tokens["xAI / Other"], 0);
  assert.equal(body.days[0].tokens.Anthropic, 33);
  // Day 4: only two installs sent tokens, though three pinged: no lab sums for it.
  await seed(db, "2026-12-04", 3, (i) => (i === 2 ? { tokens: undefined } : {}));
  // Day 5: one install with usage and two with none: rows without turns or tokens don't count toward the threshold.
  await seed(db, "2026-12-05", 3, (i) => (i ? { tokens: { "claude-opus-5-5": usage(0, 0, 0) } } : {}));
  const later = await publicStats(db, "2026-12-06");
  assert.ok(!later.days.some((d) => d.day === "2026-12-04" || d.day === "2026-12-05"));
  assert.ok(!(await publicStats(db, "2026-12-04")).days.some((d) => d.day === "2026-12-04"), "the day in progress is left out");
  assert.equal(body.firstDay, "2026-12-02"); assert.equal(body.latestDay, "2026-12-03");
  // Older than 90 days is out of range; an empty database answers with empty lists.
  const empty = await publicStats(fakeD1(), "2026-12-03");
  assert.deepEqual([empty.days, empty.platformMonths, empty.firstDay, empty.latestDay], [[], [], null, null]);
  const old = fakeD1();
  await seed(old, "2026-08-01", 3, () => ({}));
  assert.deepEqual((await publicStats(old, "2026-12-03")).days, []);
});

const visit = { event: "view", page: "home", source: "direct" };
const count = (body: unknown = visit, headers: Record<string, string> = {}, url = "https://events.swk.tools/v1/count") => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(url, { method: "POST", headers: { origin: "https://threebot.dev", "content-type": "text/plain", "content-length": String(text.length), ...headers }, body: text });
};

test("events.swk.tools adds each visit to a daily total in its own database", async () => {
  const env = { DB: fakeD1(), COUNTS: fakeD1("site-counts.sql") };
  for (const body of [visit, visit, { ...visit, event: "github" }]) {
    const response = await worker.fetch(count(body, { "cf-connecting-ip": "203.0.113.9", "user-agent": "secret-agent" }), env);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://threebot.dev");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const day = env.COUNTS.sqlite.prepare("SELECT date('now') AS day").get()!.day;
  assert.deepEqual(env.COUNTS.sqlite.prepare("SELECT * FROM counts ORDER BY event").all().map((r) => ({ ...r })),
    [{ day, ...visit, event: "github", n: 1 }, { day, ...visit, n: 2 }]);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM pings").get()!.n, 0);
});

test("events.swk.tools refuses anything but a listed count from threebot.dev, and honours opt-outs", async () => {
  const env = { DB: fakeD1(), COUNTS: fakeD1("site-counts.sql") };
  const cases: [string, number, Request][] = [
    ["Do Not Track", 204, count(visit, { dnt: "1" })], ["Global Privacy Control", 204, count(visit, { "sec-gpc": "1" })],
    ["another site", 403, count(visit, { origin: "https://example.com" })], ["JSON type", 415, count(visit, { "content-type": "application/json" })],
    ["too long", 413, count(visit, { "content-length": "161" })], ["not JSON", 400, count("{")], ["null", 400, count("null")],
    ["unlisted page", 400, count({ ...visit, page: "/docs/secret" })], ["extra field", 400, count({ ...visit, id: "x" })], ["missing field", 400, count({ event: "view", page: "home" })],
    ["a query", 404, count(visit, {}, "https://events.swk.tools/v1/count?x=1")], ["GET", 404, new Request("https://events.swk.tools/v1/count")],
  ];
  for (const [label, status, request] of cases) assert.equal((await worker.fetch(request, env)).status, status, label);
  assert.equal(env.COUNTS.sqlite.prepare("SELECT COUNT(*) AS n FROM counts").get()!.n, 0);
  assert.equal((await worker.fetch(new Request("https://events.swk.tools/health"), env)).status, 204);
  assert.equal((await worker.fetch(count(), { DB: env.DB })).status, 503, "no database for the counts");
});

test("each hostname answers only its own paths", async () => {
  const env = { DB: fakeD1(), COUNTS: fakeD1("site-counts.sql"), STATS_TOKEN: "dashboard-secret" };
  const events = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://events.swk.tools${path}`, init), env);
  assert.equal((await events("/v1/ping", { method: "POST", body: JSON.stringify(ping()) })).status, 404);
  assert.equal((await events("/v1/public")).status, 404);
  assert.equal((await events("/v1/stats", { headers: { authorization: "Bearer dashboard-secret" } })).status, 404);
  assert.equal((await worker.fetch(count(visit, {}, "https://stats.swk.tools/v1/count"), env)).status, 404);
  assert.equal((await worker.fetch(new Request("https://stats.swk.tools/health"), env)).status, 404);
  for (const [db, table] of [[env.DB, "pings"], [env.COUNTS, "counts"]] as const) assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
});

test("the deployed entry point exports nothing but the Worker", async () => {
  const entry = await import("../src/index.ts");
  assert.deepEqual(Object.keys(entry), ["default"]);
  assert.equal(entry.default, worker);
});
