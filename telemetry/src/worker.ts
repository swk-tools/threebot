// Threebot usage-stats collector: a Cloudflare Worker for stats.swk.tools and events.swk.tools, with a separate
// D1 database for each. Requests to events.swk.tools (the threebot.dev visit counter) go to site-counts.ts and
// never touch the pings below; requests to any other host never touch the visit counts.
// POST /v1/ping  stores one validated ping per install ID per UTC day (later ones get 429). No IPs,
//                headers or user agents are read or stored.
// GET  /v1/stats dashboard numbers, only with `Authorization: Bearer <STATS_TOKEN>`.
// GET  /v1/public the public aggregate behind threebot.dev/stats/: daily sums per AI lab and monthly
//                platform shares. No install IDs, install counts, model names or versions.
import { MAX_BODY_BYTES, validatePing, type Ping } from "./schema.ts";
import { COUNTS_HOST, countVisit } from "./site-counts.ts";

// The few D1 calls used here (see @cloudflare/workers-types for the full API).
export interface D1Result<T = Record<string, unknown>> { results: T[]; meta: { changes?: number } }
export interface D1PreparedStatement { bind(...values: unknown[]): D1PreparedStatement; run(): Promise<D1Result>; all<T = Record<string, unknown>>(): Promise<D1Result<T>> }
export interface D1Database { prepare(query: string): D1PreparedStatement; batch(statements: D1PreparedStatement[]): Promise<D1Result[]> }
export interface Env { DB: D1Database; COUNTS?: D1Database; STATS_TOKEN?: string }

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Saves a ping; false when this install already sent one today. */
export async function storePing(db: D1Database, ping: Ping, day: string): Promise<boolean> {
  const inserted = await db.prepare(`INSERT OR IGNORE INTO pings (day, install_id, threebot, t3code, node, os, arch, bots, routines, projects, auto_update, fresh_session_routines, install_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(day, ping.installId, ping.threebot, ping.t3code, ping.node, ping.os, ping.arch, ping.bots, ping.routines,
    Number(ping.features.projects), Number(ping.features.autoUpdate), Number(ping.features.freshSessionRoutines), ping.installType).run();
  if (!inserted.meta.changes) return false;
  const rows = Object.entries(ping.tokens ?? {}).map(([model, u]) => db.prepare(`INSERT OR IGNORE INTO tokens (day, install_id, model, turns, input_tokens, cached_input_tokens, cache_creation_tokens, output_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(day, ping.installId, model, u.turns, u.inputTokens, u.cachedInputTokens, u.cacheCreationTokens, u.outputTokens));
  if (rows.length) await db.batch(rows);
  return true;
}

async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw new Error("too large");
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new Error("too large");
  return JSON.parse(text);
}

function authorized(request: Request, token: string | undefined): boolean {
  if (!token) return false;
  const given = new TextEncoder().encode(request.headers.get("authorization") ?? "");
  const wanted = new TextEncoder().encode(`Bearer ${token}`);
  let diff = given.length ^ wanted.length;
  for (let i = 0; i < wanted.length; i++) diff |= wanted[i] ^ (given[i] ?? 0);
  return diff === 0;
}

/** Installs by version and tokens by model, per day, for the last `days` days. */
/** Retention: keep 400 days (PRIVACY.md). Runs from the daily Cron Trigger. */
export const RETENTION_DAYS = 400;
export async function prune(db: D1Database, today: string): Promise<void> {
  const cutoff = utcDay(Date.parse(`${today}T00:00:00Z`) - RETENTION_DAYS * 86_400_000);
  await db.batch([db.prepare("DELETE FROM pings WHERE day < ?").bind(cutoff), db.prepare("DELETE FROM tokens WHERE day < ?").bind(cutoff)]);
}

export async function stats(db: D1Database, days: number, today: string) {
  const from = utcDay(Date.parse(today) - (days - 1) * 86400000);
  const [installs, versions, byOs, byInstallType, tokens] = await Promise.all([
    db.prepare("SELECT day, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day ORDER BY day").bind(from).all(),
    db.prepare("SELECT day, threebot, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day, threebot ORDER BY day, installs DESC").bind(from).all(),
    db.prepare("SELECT day, os, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day, os ORDER BY day, installs DESC").bind(from).all(),
    db.prepare("SELECT day, COALESCE(install_type, 'unknown') AS install_type, COUNT(*) AS installs FROM pings WHERE day >= ? GROUP BY day, COALESCE(install_type, 'unknown') ORDER BY day, installs DESC").bind(from).all(),
    db.prepare(`SELECT day, model, SUM(turns) AS turns, SUM(input_tokens) AS input_tokens, SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(cache_creation_tokens) AS cache_creation_tokens, SUM(output_tokens) AS output_tokens, COUNT(*) AS installs
      FROM tokens WHERE day >= ? GROUP BY day, model ORDER BY day, output_tokens DESC`).bind(from).all(),
  ]);
  return {
    from,
    to: today,
    installsByDay: installs.results,
    installsByVersion: versions.results,
    installsByOs: byOs.results,
    installsByInstallType: byInstallType.results,
    tokensByModel: tokens.results,
  };
}

// ---------------------------------------------------------------------------------------------------
// The public aggregate (GET /v1/public). threebot.dev copies it into /stats/data.json when the site
// deploys, so browsers never call this Worker. It publishes daily sums per AI lab and monthly shares per
// platform, never install IDs, install counts, model names or versions.
// Platform shares must not give the install count away. Exact ones would (12.5% means 8 installs, or a
// multiple), and so would rounded daily ones, which move whenever one install is missing. Hence one share
// per month, to the nearest 10%. The daily sums are exact on purpose and still hint at the count.
// ---------------------------------------------------------------------------------------------------

export const LABS = ["Anthropic", "OpenAI", "Google", "Z.ai (GLM)", "DeepSeek", "xAI / Other"] as const;
export type Lab = (typeof LABS)[number];
export const OS_LABELS = { darwin: "macOS", linux: "Linux", win32: "Windows" } as const;
export const ARCH_LABELS = { x64: "x64", arm64: "arm64" } as const;
type OsLabel = (typeof OS_LABELS)[keyof typeof OS_LABELS];
type ArchLabel = (typeof ARCH_LABELS)[keyof typeof ARCH_LABELS];
/** Only days that at least this many installs reported are used (for token sums and platform shares separately). */
export const PUBLIC_MIN_INSTALLS = 3;
export const PUBLIC_DAYS = 90;
/** Platform shares cover the last complete calendar months, each with at least this many such days. */
export const PLATFORM_MONTHS = 3;
export const PLATFORM_MIN_DAYS = 14;
const PUBLIC_NOTE = "Aggregate opt-in telemetry only. days: token and output sums and turns (rounded up to the next 10) per AI lab, for complete UTC days on which at least 3 installs reported usage. platformMonths: OS and CPU shares to the nearest 10%, for complete UTC months with at least 14 days on which at least 3 installs on the listed systems reported. No install IDs, install counts, model names, versions, prompts or IPs.";

/** The AI lab behind a model id, as T3 Code reports it (for example `claude-opus-5-5`, `openai/gpt-5.5`, `o3`). */
export function labOf(model: string): Lab {
  const m = model.toLowerCase();
  if (/claude|anthropic|sonnet|opus|haiku/.test(m)) return "Anthropic";
  if (/gemini|google|gemma/.test(m)) return "Google";
  if (/glm|zhipu|z[.-]ai/.test(m)) return "Z.ai (GLM)";
  if (/deepseek/.test(m)) return "DeepSeek";
  if (/gpt|codex|openai|(?:^|[/:])o[134](?:[-.:]|$)/.test(m)) return "OpenAI";
  return "xAI / Other";
}

/** Whole-number counts as percentages in steps of 10 that add up to exactly 100 (largest remainder). */
export function percentages<K extends string>(counts: Record<K, number>, keys: readonly K[]): Record<K, number> {
  const total = keys.reduce((sum, key) => sum + counts[key], 0);
  const out = Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
  if (!total) return out;
  const parts = keys.map((key) => { const exact = (counts[key] * 10) / total; return { key, units: Math.floor(exact), rest: exact - Math.floor(exact) }; });
  let left = 10 - parts.reduce((sum, p) => sum + p.units, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest)) { if (left <= 0) break; if (p.rest > 0) { p.units++; left--; } }
  for (const p of parts) out[p.key] = p.units * 10;
  return out;
}

type LabDay = { day: string; tokens: Record<Lab, number>; output: Record<Lab, number>; turns: Record<Lab, number> };
type PlatformMonth = { month: string; os: Record<OsLabel, number>; arch: Record<ArchLabel, number> };
/** The first day of the UTC month `back` months before the one `day` is in. */
const monthStart = (day: string, back: number) => utcDay(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 - back, 1));
const zeroLabs = () => Object.fromEntries(LABS.map((lab) => [lab, 0])) as Record<Lab, number>;

/** Complete UTC days only: the day in progress is left out, so successive snapshots can't be subtracted to isolate one ping. */
export async function publicStats(db: D1Database, today: string, now = Date.now()) {
  const from = utcDay(Date.parse(`${today}T00:00:00Z`) - PUBLIC_DAYS * 86_400_000);
  const [tokenRows, platformRows] = await Promise.all([
    // Summed per day and model in SQL, only for days that at least PUBLIC_MIN_INSTALLS installs reported actual usage
    // for (rows with no turns or tokens don't count toward it), so install IDs never leave D1.
    db.prepare(
      `WITH used AS (SELECT * FROM tokens WHERE day >= ? AND day < ? AND (turns > 0 OR input_tokens > 0 OR output_tokens > 0)),
            shown AS (SELECT day FROM used GROUP BY day HAVING COUNT(DISTINCT install_id) >= ?)
       SELECT day, model, SUM(turns) AS turns, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
       FROM used WHERE day IN (SELECT day FROM shown) GROUP BY day, model`,
    ).bind(from, today, PUBLIC_MIN_INSTALLS)
      .all<{ day: string; model: string; turns: number; input_tokens: number; output_tokens: number }>(),
    // Whole months only, so a published month stays the same until it drops out.
    db.prepare("SELECT day, os, arch, COUNT(*) AS n FROM pings WHERE day >= ? AND day < ? GROUP BY day, os, arch").bind(monthStart(today, PLATFORM_MONTHS), monthStart(today, 0))
      .all<{ day: string; os: string; arch: string; n: number }>(),
  ]);

  const byDay = new Map<string, LabDay>();
  for (const row of tokenRows.results) {
    const entry = byDay.get(row.day) ?? { day: row.day, tokens: zeroLabs(), output: zeroLabs(), turns: zeroLabs() };
    byDay.set(row.day, entry);
    const lab = labOf(row.model);
    entry.tokens[lab] += Number(row.input_tokens) + Number(row.output_tokens);
    entry.output[lab] += Number(row.output_tokens);
    entry.turns[lab] += Number(row.turns);
  }
  const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  // An exact turn sum caps the installs behind it: 3 turns on a published day would be exactly 3 installs. Rounded up,
  // so a lab that was used never shows 0.
  for (const entry of days) for (const lab of LABS) entry.turns[lab] = Math.ceil(entry.turns[lab] / 10) * 10;

  const osKeys = Object.values(OS_LABELS), archKeys = Object.values(ARCH_LABELS);
  const platforms = new Map<string, { os: Record<OsLabel, number>; arch: Record<ArchLabel, number> }>();
  for (const row of platformRows.results) {
    const counts = platforms.get(row.day) ?? { os: { macOS: 0, Linux: 0, Windows: 0 }, arch: { x64: 0, arm64: 0 } };
    platforms.set(row.day, counts);
    const os = OS_LABELS[row.os as keyof typeof OS_LABELS], arch = ARCH_LABELS[row.arch as keyof typeof ARCH_LABELS];
    if (os) counts.os[os] += Number(row.n);
    if (arch) counts.arch[arch] += Number(row.n);
  }
  const sumOf = <K extends string>(rows: Record<K, number>[], keys: readonly K[]) =>
    Object.fromEntries(keys.map((key) => [key, rows.reduce((sum, row) => sum + row[key], 0)])) as Record<K, number>;
  const total = (counts: Record<string, number>) => Object.values(counts).reduce((sum, n) => sum + n, 0);
  const platformMonths: PlatformMonth[] = [];
  for (let back = PLATFORM_MONTHS; back > 0; back--) {
    const month = monthStart(today, back).slice(0, 7);
    const reported = [...platforms].filter(([day, c]) => day.startsWith(month) && total(c.os) >= PUBLIC_MIN_INSTALLS && total(c.arch) >= PUBLIC_MIN_INSTALLS).map(([, c]) => c);
    if (reported.length < PLATFORM_MIN_DAYS) continue;
    platformMonths.push({ month, os: percentages(sumOf(reported.map((c) => c.os), osKeys), osKeys), arch: percentages(sumOf(reported.map((c) => c.arch), archKeys), archKeys) });
  }

  return {
    schema: 1 as const,
    generatedAt: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"),
    note: PUBLIC_NOTE,
    firstDay: days[0]?.day ?? null,
    latestDay: days.at(-1)?.day ?? null,
    labs: [...LABS],
    days,
    platformMonths,
    // Always empty: the site's deploy step and older copies of the page still expect the list.
    platformDays: [] as [],
  };
}

const PUBLIC_HEADERS = { "cache-control": "public, max-age=900", "access-control-allow-origin": "https://threebot.dev" };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === COUNTS_HOST) return countVisit(request, env.COUNTS);
    if (url.pathname === "/v1/ping") {
      if (request.method !== "POST") return json(405, { error: "use POST" });
      let body: unknown;
      try { body = await readBody(request); } catch { return json(400, { error: "invalid body" }); }
      const result = validatePing(body);
      if (!result.ok) return json(400, { error: result.error });
      const stored = await storePing(env.DB, result.ping, utcDay(Date.now()));
      return stored ? new Response(null, { status: 204 }) : json(429, { error: "one ping per install per day" });
    }
    if (url.pathname === "/v1/public") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "use GET" });
      const now = Date.now();
      return json(200, await publicStats(env.DB, utcDay(now), now), PUBLIC_HEADERS);
    }
    if (url.pathname === "/v1/stats" && request.method === "GET") {
      if (!authorized(request, env.STATS_TOKEN)) return json(404, { error: "not found" });
      const days = Math.min(90, Math.max(1, Number.parseInt(url.searchParams.get("days") ?? "30", 10) || 30));
      return json(200, await stats(env.DB, days, utcDay(Date.now())));
    }
    return json(404, { error: "not found" });
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await prune(env.DB, utcDay(Date.now()));
  },
};
