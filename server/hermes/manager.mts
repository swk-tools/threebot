// Keeps 1..N Hermes gateways connected and turns them into Threebot Bots.
//
// Per connection: a probe loop (health, auth, models, cron jobs, sessions), every run this client
// started followed over SSE with Last-Event-ID resume, and the approval/clarify prompts those runs
// raise. Browsers get one SSE stream (/api/hermes/stream) of normalized events (shared/hermes.mts).
// API keys stay on this server: they're masked out of every string a browser or log could see.
import type { StreamMasker } from "../../shared/secret-mask.mts";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  HermesAnswer, HermesBot, HermesDiscovered, HermesItem, HermesSession, HermesStreamEvent,
} from "../../shared/hermes.mts";
import { tr } from "../i18n.mts";
import type { PushPayload } from "../push.mts";
import { createHermesClient, HermesHttpError, type HermesClient, type HermesFetch, type HermesJob, type HermesSessionRow } from "./client.mts";
import { createHermesConnections, gatewayProfileFromUrl, normalizeGatewayUrl, type HermesConnection, type HermesConnectionInput } from "./connections.mts";
import { discoverHermes, type DiscoveredGateway } from "./discovery.mts";
import { isoFrom, messagesToItems, RunTranslator, type Update } from "./translate.mts";

/** The virtual conversation that collects cron (scheduled task) results. */
export const CRON_SESSION = "cron";
const MAX_TEXT = 32_000;
const MAX_CRON_ITEMS = 100;
/** Finished turns whose cards are kept for reopening a transcript (Hermes stores only the messages). */
const MAX_KEPT_RUNS = 20;
const MAX_KEPT_SESSIONS = 50;
const KEPT_KINDS = new Set<HermesItem["kind"]>(["approval", "clarify", "secret", "subagent", "unknown", "notice", "error", "usage"]);

export type HermesManagerOptions = {
  dir: string;
  maskText?: (text: string) => string;
  /** The gateway's streaming masker, so a secret still being streamed is held back until it can be masked. */
  createStreamMasker?: () => StreamMasker;
  addSecret?: (secret: string) => void;
  sendPush?: (payload: PushPayload) => unknown;
  locale?: () => string | Promise<string>;
  hasT3?: () => boolean;
  fetchImpl?: HermesFetch;
  pollMs?: number;
  discoverRoot?: string;
  log?: (message: string) => void;
};

type LiveRun = {
  runId: string; sessionId: string; input: string; translator: RunTranslator; abort: AbortController; done: boolean;
  /** Picked up again after a restart or a key change: its old end is replayed, not news. */
  recovered: boolean;
};
/** `answered` holds answers still in flight, in memory only (never written to runs.json). */
type SavedRun = { runId: string; sessionId: string; input: string; answered?: Array<[string, string]> };
type KeptRun = { input: string; items: HermesItem[] };

type Conn = {
  conn: HermesConnection;
  token: string | null;
  client: HermesClient;
  bot: HermesBot;
  rows: HermesSessionRow[];
  sessions: HermesSession[];
  runs: Map<string, LiveRun>;
  jobs: Map<string, string>;
  jobsPrimed: boolean;
  cron: HermesItem[];
  kept: Map<string, KeptRun[]>;
  activeAgents: number;
  defaultModel: string | null;
  fingerprint: string;
  timer: ReturnType<typeof setTimeout> | null;
  tick: number;
  disposed: boolean;
};

export type HermesProbeResult = { ok: boolean; link: HermesBot["link"]; version: string | null; model: string | null; error: string | null };

const httpError = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export function createHermesManager(options: HermesManagerOptions) {
  const connections = createHermesConnections({ dir: options.dir });
  const fetchImpl = options.fetchImpl ?? fetch;
  const pollMs = options.pollMs ?? 10_000;
  const log = options.log ?? ((message: string) => console.warn(message));
  const conns = new Map<string, Conn>();
  const streams = new Set<ServerResponse>();
  const tokens = new Set<string>();
  let syncing: Promise<void> = Promise.resolve();
  let stopped = false;
  // Turns in flight, saved so a restart (or a new key) picks them back up with their cards.
  const runsFile = path.join(options.dir, "runs.json");
  let savedRuns: Record<string, SavedRun[]> = {};
  let saving: Promise<void> = Promise.resolve();
  function saveRuns() {
    // Runs parked while a connection is off stay saved until it comes back on.
    const data: Record<string, SavedRun[]> = Object.fromEntries(Object.entries(savedRuns).filter(([id, runs]) => conns.has(id) && runs.length)
      .map(([id, runs]) => [id, runs.map(({ runId, sessionId, input }) => ({ runId, sessionId, input }))]));
    for (const [id, c] of conns) {
      const live = [...c.runs.values()].filter((run) => !run.done).map(({ runId, sessionId, input }) => ({ runId, sessionId, input }));
      if (live.length) data[id] = live;
    }
    const text = JSON.stringify(data);
    saving = saving.then(async () => {
      const tmp = `${runsFile}.${process.pid}.tmp`;
      await fs.mkdir(options.dir, { recursive: true });
      await fs.writeFile(tmp, text, { mode: 0o600 });
      await fs.rename(tmp, runsFile);
    }).catch((error) => log(`hermes: saving runs failed: ${(error as Error).message}`));
  }

  /** Masks gateway keys (and everything the gateway masker knows) out of text bound for a browser. */
  function mask(text: string): string {
    let out = options.maskText ? options.maskText(text) : text;
    for (const token of tokens) if (token) out = out.split(token).join("••••••");
    return out;
  }
  function rememberToken(token: string | null | undefined) {
    if (!token) return;
    tokens.add(token);
    options.addSecret?.(token);
  }

  function emit(event: HermesStreamEvent) {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of streams) res.write(frame);
  }

  // ---------- bots & sessions ----------
  function liveRuns(c: Conn, sessionId?: string) {
    return [...c.runs.values()].filter((run) => !run.done && (sessionId === undefined || run.sessionId === sessionId));
  }
  function waitingIn(runs: LiveRun[]) {
    return runs.reduce((n, run) => n + run.translator.pending.size, 0);
  }
  function refreshBot(c: Conn) {
    const runs = liveRuns(c);
    const waiting = waitingIn(runs);
    c.bot.waiting = waiting;
    c.bot.activity = waiting ? "waiting" : runs.length || c.activeAgents > 0 ? "working" : "idle";
  }
  function publicBots(): HermesBot[] {
    return [...conns.values()].map((c) => { refreshBot(c); return { ...c.bot, models: [...c.bot.models], features: { ...c.bot.features } }; });
  }
  let lastBots = "";
  function emitBots(force = false) {
    const bots = publicBots();
    const text = JSON.stringify(bots);
    if (!force && text === lastBots) return;
    lastBots = text;
    emit({ type: "bots", bots });
  }

  function toSession(c: Conn, row: HermesSessionRow): HermesSession {
    const runs = liveRuns(c, row.id);
    const waiting = waitingIn(runs);
    const title = row.title?.trim() || row.preview?.trim().slice(0, 60) || "New chat";
    return {
      id: row.id, title: mask(title), updatedAt: isoFrom(row.last_active) ?? isoFrom(row.started_at),
      activity: waiting ? "waiting" : runs.length ? "working" : "idle", waiting,
      preview: row.preview ? mask(row.preview).slice(0, 160) : null,
    };
  }
  function cronSession(c: Conn): HermesSession | null {
    if (!c.cron.length) return null;
    const last = c.cron[c.cron.length - 1];
    return { id: CRON_SESSION, title: "Cron", updatedAt: last.at, activity: "idle", waiting: 0, preview: last.kind === "cron" ? last.job : null };
  }
  function remapSessions(c: Conn, emitChange = true) {
    const known = new Set(c.rows.map((row) => row.id));
    const rows = [...c.rows];
    // A session this client just created may not be listed yet: keep it visible while it runs.
    for (const run of liveRuns(c)) if (!known.has(run.sessionId)) { rows.unshift({ id: run.sessionId, title: null }); known.add(run.sessionId); }
    const next = rows.map((row) => toSession(c, row));
    const cron = cronSession(c);
    if (cron) next.push(cron);
    const changed = JSON.stringify(next) !== JSON.stringify(c.sessions);
    c.sessions = next;
    const latest = c.rows[0];
    c.bot.preview = latest?.preview ? { text: mask(latest.preview).slice(0, 160), at: isoFrom(latest.last_active), role: "assistant" } : c.bot.preview;
    if (changed && emitChange) emit({ type: "sessions", botId: c.conn.id, sessions: c.sessions });
  }
  async function refreshSessions(c: Conn) {
    const result = await c.client.sessions(50);
    c.rows = (result?.data ?? [])
      .filter((row) => row && typeof row.id === "string" && !row.hidden && !row.archived)
      .sort((a, b) => (Date.parse(isoFrom(b.last_active) ?? "") || 0) - (Date.parse(isoFrom(a.last_active) ?? "") || 0));
    remapSessions(c);
  }

  // ---------- connection lifecycle ----------
  function newBot(conn: HermesConnection, prev?: HermesBot): HermesBot {
    return {
      id: conn.id, name: conn.name, color: conn.color, shape: conn.shape, section: conn.section ?? null,
      link: conn.enabled ? "connecting" : "disabled", activity: "idle", waiting: 0,
      model: prev?.model ?? null, models: prev?.models ?? [], version: prev?.version ?? null,
      profile: conn.profile ?? null, lastError: null,
      features: prev?.features ?? { cron: false, models: false, commands: false },
      preview: prev?.preview ?? null,
    };
  }
  function dispose(c: Conn) {
    c.disposed = true;
    if (c.timer) clearTimeout(c.timer);
    c.timer = null;
    for (const run of c.runs.values()) run.abort.abort();
  }
  async function sync() {
    const list = await connections.list();
    const seen = new Set<string>();
    for (const item of list) {
      seen.add(item.id);
      const token = await connections.token(item.id);
      rememberToken(token);
      const fingerprint = JSON.stringify([item.url, item.profile ?? null, token, item.enabled]);
      const existing = conns.get(item.id);
      if (existing && existing.fingerprint === fingerprint) {
        Object.assign(existing.bot, { name: item.name, color: item.color, shape: item.shape, section: item.section ?? null });
        existing.conn = item;
        continue;
      }
      // Live runs move to the new connection, along with any parked while it was off or saved before a restart.
      const carried: SavedRun[] = [...(existing ? liveRuns(existing).map(({ runId, sessionId, input, translator }) => ({ runId, sessionId, input, answered: [...translator.answered] })) : []), ...(savedRuns[item.id] ?? [])]
        .filter((run, i, all) => all.findIndex((other) => other.runId === run.runId) === i);
      delete savedRuns[item.id];
      // Turned off: park its runs, so turning it back on picks up a prompt that is still waiting.
      if (!item.enabled && carried.length) savedRuns[item.id] = carried;
      if (existing) dispose(existing);
      const c: Conn = {
        conn: item, token, client: createHermesClient({ url: item.url, token, profile: item.profile ?? null }, { fetchImpl }),
        bot: newBot(item, existing?.bot), rows: [], sessions: [], runs: new Map(), jobs: new Map(), jobsPrimed: false,
        cron: existing?.cron ?? [], kept: existing?.kept ?? new Map(), activeAgents: 0, defaultModel: existing?.defaultModel ?? null, fingerprint, timer: null, tick: 0, disposed: false,
      };
      conns.set(item.id, c);
      if (item.enabled && !stopped) {
        for (const saved of carried) {
          const run = track(c, saved.runId, saved.sessionId, saved.input, true);
          for (const [requestId, value] of saved.answered ?? []) run.translator.noteAnswer(requestId, value);
        }
        void loop(c);
      }
    }
    for (const [id, c] of conns) if (!seen.has(id)) { dispose(c); conns.delete(id); delete savedRuns[id]; }
    saveRuns();
    emitBots(true);
  }
  function resync() {
    syncing = syncing.then(sync, sync);
    return syncing;
  }

  async function loop(c: Conn) {
    if (c.disposed || stopped) return;
    await probe(c);
    if (c.disposed || stopped) return;
    c.timer = setTimeout(() => void loop(c), pollMs);
    c.timer.unref?.();
  }

  async function probe(c: Conn) {
    c.tick += 1;
    try {
      const health = await c.client.health();
      c.bot.version = typeof health?.version === "string" ? health.version : c.bot.version;
      // /health is open; /health/detailed checks the key, so a wrong key shows up here.
      const detailed = await c.client.healthDetailed();
      c.activeAgents = typeof detailed?.active_agents === "number" ? detailed.active_agents : 0;
      if (!c.bot.models.length || c.tick % 6 === 1) {
        try {
          const models = await c.client.models();
          c.bot.models = (models?.data ?? []).map((m) => m?.id).filter((id): id is string => typeof id === "string").slice(0, 100);
          c.bot.features.models = c.bot.models.length > 0;
          if (!c.bot.model) c.bot.model = c.defaultModel ?? c.bot.models[0] ?? null;
        } catch { c.bot.features.models = false; }
      }
      try { await pollJobs(c); } catch (error) {
        if (error instanceof HermesHttpError && (error.status === 404 || error.status === 501)) c.bot.features.cron = false;
      }
      try { await refreshSessions(c); } catch { /* keep the last list */ }
      c.bot.link = "online";
      c.bot.lastError = null;
    } catch (error) {
      const status = error instanceof HermesHttpError ? error.status : 0;
      c.bot.link = status === 401 || status === 403 ? "unauthorized" : "offline";
      c.bot.lastError = mask(String((error as Error)?.message ?? error)).slice(0, 300);
      c.activeAgents = 0;
    }
    emitBots();
  }

  async function pollJobs(c: Conn) {
    const result = await c.client.jobs();
    c.bot.features.cron = true;
    const jobs: HermesJob[] = Array.isArray(result?.jobs) ? result.jobs : [];
    for (const job of jobs) {
      if (!job || typeof job.id !== "string") continue;
      const signature = `${job.last_run_at ?? ""}|${job.last_status ?? ""}`;
      const before = c.jobs.get(job.id);
      c.jobs.set(job.id, signature);
      if (!c.jobsPrimed || before === signature || !job.last_run_at) continue;
      const failed = job.last_status !== "ok";
      const name = mask(job.name || job.id).slice(0, 120);
      const item: HermesItem = {
        id: `cron:${job.id}:${job.last_run_at}`, kind: "cron", job: name, status: failed ? "failed" : "done",
        text: job.last_error ? mask(job.last_error).slice(0, 400) : null, at: isoFrom(job.last_run_at) ?? new Date().toISOString(),
      };
      c.cron.push(item);
      if (c.cron.length > MAX_CRON_ITEMS) c.cron.splice(0, c.cron.length - MAX_CRON_ITEMS);
      emit({ type: "item", botId: c.conn.id, sessionId: CRON_SESSION, item });
      remapSessions(c);
      void push(c, CRON_SESSION, tr(await localeNow(), failed ? "hermes.cron.failed" : "hermes.cron.done", { job: name }));
    }
    c.jobsPrimed = true;
  }

  // ---------- push ----------
  async function localeNow() {
    try { return (await options.locale?.()) ?? "en"; } catch { return "en"; }
  }
  async function push(c: Conn, sessionId: string, body: string) {
    if (!options.sendPush) return;
    try {
      await options.sendPush({
        title: c.bot.name, body: mask(body).slice(0, 180), tag: `hermes:${c.conn.id}:${sessionId}`,
        url: `/?hermes=${encodeURIComponent(c.conn.id)}&session=${encodeURIComponent(sessionId)}`,
      });
    } catch (error) { log(`hermes push failed: ${mask(String((error as Error)?.message ?? error))}`); }
  }

  // ---------- runs ----------
  function emitUpdates(c: Conn, run: LiveRun, updates: Array<Update | null>) {
    for (const update of updates) {
      if (!update) continue;
      if (update.type === "item") emit({ type: "item", botId: c.conn.id, sessionId: run.sessionId, item: update.item });
      else emit({ type: "delta", botId: c.conn.id, sessionId: run.sessionId, itemId: update.itemId, kind: update.kind, text: update.text });
    }
  }
  function apply(c: Conn, run: LiveRun, event: Parameters<RunTranslator["apply"]>[0]) {
    const before = run.translator.pending.size;
    emitUpdates(c, run, run.translator.apply(event));
    const after = run.translator.pending.size;
    if (after !== before) { remapSessions(c); emitBots(); }
    if (after > before) void localeNow().then((locale) => push(c, run.sessionId, tr(locale, "push.hermes.waiting", { name: c.bot.name })));
  }
  function track(c: Conn, runId: string, sessionId: string, input: string, recovered = false) {
    // Hold back enough streamed text that the longest key is whole before any of it is sent.
    // Saved keys are held back whole; with the gateway's stream masker, so is any secret pattern still open.
    const stream = options.createStreamMasker ?? null;
    const hold = Math.max(stream ? 1 : 128, ...[...tokens].map((token) => token.length + 1));
    const run: LiveRun = { runId, sessionId, input, translator: new RunTranslator(runId, mask, { hold, stream }), abort: new AbortController(), done: false, recovered };
    c.runs.set(runId, run);
    saveRuns();
    remapSessions(c);
    emitBots();
    void follow(c, run);
    return run;
  }
  async function follow(c: Conn, run: LiveRun) {
    let failures = 0;
    while (!run.translator.terminal && !run.abort.signal.aborted) {
      try {
        await c.client.streamRun(run.runId, (event) => apply(c, run, event), {
          lastSeq: run.translator.lastSeq >= 0 ? run.translator.lastSeq : null, signal: run.abort.signal,
        });
        if (run.translator.terminal) break;
        failures = 0;
        // The stream closed without a terminal event: ask the run itself.
        const info = await c.client.run(run.runId).catch(() => null);
        const status = info?.status;
        if (status && ["completed", "failed", "cancelled", "interrupted"].includes(status)) { apply(c, run, { event: `run.${status}` }); break; }
      } catch (error) {
        if (run.abort.signal.aborted) break;
        if (error instanceof HermesHttpError && error.status === 404) {
          // A recovered turn the gateway has already forgotten just goes away.
          if (!run.recovered) apply(c, run, { event: "run.failed", error: "This turn is no longer on the gateway." });
          break;
        }
        failures += 1;
        if (failures > 40) { apply(c, run, { event: "run.interrupted" }); break; }
      }
      await sleep(Math.min(250 * 2 ** Math.min(failures, 6), 15_000), run.abort.signal);
    }
    run.done = true;
    c.runs.delete(run.runId);
    if (run.abort.signal.aborted && !run.translator.terminal) return;
    saveRuns();
    keep(c, run);
    // The gateway's own count lags a poll behind; this turn is over.
    c.activeAgents = Math.max(0, c.activeAgents - 1);
    remapSessions(c);
    emitBots();
    if (run.translator.terminal === "completed" && !run.recovered) {
      const reply = [...run.translator.snapshot()].reverse().find((item) => item.kind === "assistant" && item.text.trim());
      const body = reply && reply.kind === "assistant" ? reply.text.replace(/\s+/g, " ").trim() : tr(await localeNow(), "push.hermes.finished", { name: c.bot.name });
      void push(c, run.sessionId, body);
    }
    void refreshSessions(c).catch(() => {});
  }

  function keep(c: Conn, run: LiveRun) {
    const items = run.translator.snapshot().filter((item) => KEPT_KINDS.has(item.kind));
    if (!items.length) return;
    const list = c.kept.get(run.sessionId) ?? [];
    list.push({ input: run.input, items });
    if (list.length > MAX_KEPT_RUNS) list.splice(0, list.length - MAX_KEPT_RUNS);
    c.kept.delete(run.sessionId);
    c.kept.set(run.sessionId, list);
    while (c.kept.size > MAX_KEPT_SESSIONS) c.kept.delete(c.kept.keys().next().value!);
  }

  /** Puts each kept turn's cards back after the user message that started it. */
  function withKept(c: Conn, sessionId: string, items: HermesItem[]): HermesItem[] {
    const kept = c.kept.get(sessionId);
    if (!kept?.length) return items;
    const out = [...items];
    let from = 0;
    for (const run of kept) {
      const want = mask(run.input);
      let at = -1;
      for (let i = from; i < out.length; i++) if (out[i].kind === "user" && (out[i] as { text: string }).text === want) { at = i; break; }
      const insertAt = at >= 0 ? at + 1 : out.length;
      out.splice(insertAt, 0, ...run.items);
      from = insertAt + run.items.length;
    }
    return out;
  }

  // ---------- public API ----------
  function need(botId: string): Conn {
    const c = conns.get(botId);
    if (!c) throw httpError(404, "No such Hermes connection.", "not_found");
    return c;
  }
  function needOnline(botId: string): Conn {
    const c = need(botId);
    if (!c.conn.enabled) throw httpError(409, "This Hermes connection is turned off.", "disabled");
    return c;
  }
  function wrap(error: unknown): never {
    if (error instanceof HermesHttpError) {
      const status = error.status === 401 || error.status === 403 ? 502 : error.status >= 400 && error.status < 500 ? error.status : 502;
      throw httpError(status, mask(error.message), error.code ?? "hermes_error");
    }
    if ((error as { status?: number })?.status) throw error;
    throw httpError(502, mask(String((error as Error)?.message ?? error)), "hermes_unreachable");
  }

  async function sessionsFor(botId: string): Promise<HermesSession[]> {
    const c = need(botId);
    if (c.conn.enabled) await refreshSessions(c).catch(() => {});
    return c.sessions;
  }

  async function transcript(botId: string, sessionId: string): Promise<HermesItem[]> {
    const c = need(botId);
    if (sessionId === CRON_SESSION) return [...c.cron];
    let items: HermesItem[] = [];
    try { items = withKept(c, sessionId, messagesToItems((await c.client.messages(sessionId, 200))?.data ?? [], mask)); } catch (error) {
      if (!liveRuns(c, sessionId).length) wrap(error);
    }
    const ids = new Set(items.map((item) => item.id));
    for (const run of liveRuns(c, sessionId)) for (const item of run.translator.snapshot()) if (!ids.has(item.id)) { items.push(item); ids.add(item.id); }
    return items;
  }

  async function send(botId: string, sessionId: string | null, text: unknown): Promise<{ sessionId: string }> {
    const c = needOnline(botId);
    if (typeof text !== "string" || !text.trim()) throw httpError(400, "Write a message first.", "empty");
    if (text.length > MAX_TEXT) throw httpError(413, "That message is too long.", "too_long");
    if (sessionId === CRON_SESSION) throw httpError(400, "Scheduled task results are read-only.", "read_only");
    let sid = sessionId;
    try {
      if (!sid) {
        const created = await c.client.createSession(text.trim().replace(/\s+/g, " ").slice(0, 60));
        sid = created?.session?.id ?? null;
        if (!sid) throw httpError(502, "The gateway didn't create a conversation.", "hermes_error");
        if (c.defaultModel) await c.client.setModel(sid, c.defaultModel).catch(() => {});
      }
      const started = await c.client.startRun(text, sid, randomUUID());
      if (!started?.run_id) throw httpError(502, "The gateway didn't start the turn.", "hermes_error");
      track(c, started.run_id, sid, text);
    } catch (error) { wrap(error); }
    void refreshSessions(c).catch(() => {});
    return { sessionId: sid! };
  }

  function runWith(c: Conn, requestId: string) {
    for (const run of c.runs.values()) if (!run.done && run.translator.pending.has(requestId)) return run;
    return null;
  }

  async function answer(botId: string, sessionId: string, requestId: string, body: HermesAnswer) {
    const c = needOnline(botId);
    const run = runWith(c, requestId);
    if (!run || run.sessionId !== sessionId) throw httpError(409, "This request is no longer waiting.", "request_gone");
    const pending = run.translator.pending.get(requestId)!;
    const item = pending.item;
    if (body?.kind === "unknown" && body.dismiss === true) {
      emitUpdates(c, run, [run.translator.dismiss(requestId)]);
      remapSessions(c); emitBots();
      return;
    }
    // The connection may be replaced (turned off and on, a new key) while Hermes answers:
    // settle whichever run now follows this one, and carry the claim to it.
    const current = () => {
      const now = conns.get(botId);
      const live = now?.runs.get(run.runId);
      return now && live && !live.done ? { c: now, run: live } : { c, run };
    };
    const release = () => { run.translator.noteAnswer(requestId, null); current().run.translator.noteAnswer(requestId, null); };
    const settle = (update: (target: LiveRun) => ReturnType<RunTranslator["resolve"]>) => {
      const target = current();
      emitUpdates(target.c, target.run, [update(target.run)]);
      remapSessions(target.c); emitBots();
    };
    const deliver = async (value: string, call: () => Promise<unknown>) => {
      run.translator.noteAnswer(requestId, value);
      try { await call(); } catch (error) {
        release();
        if (error instanceof HermesHttpError && [404, 409, 410].includes(error.status)) {
          settle((target) => target.translator.expire(requestId));
          throw httpError(409, "This request is no longer waiting.", "request_gone");
        }
        wrap(error);
      }
      settle((target) => target.translator.resolve(requestId, value));
    };
    // The first answer claims the prompt until Hermes replies; a second one can't overwrite it.
    if (current().run.translator.answered.has(requestId)) throw httpError(409, "This request is already being answered.", "answering");
    if (item.kind === "approval") {
      if (body?.kind !== "approval" || !item.choices.includes(body.choice)) throw httpError(400, "Pick one of the offered choices.", "bad_choice");
      const choice = body.choice;
      await deliver(choice, () => c.client.approve(run.runId, requestId, pending.generation, choice));
    } else if (item.kind === "clarify") {
      if (body?.kind !== "clarify" || typeof body.text !== "string" || body.text.length > 4_000) throw httpError(400, "Answer with text.", "bad_answer");
      const text = body.text;
      await deliver(text, () => c.client.clarify(run.runId, requestId, pending.generation, text));
    } else {
      throw httpError(400, "This prompt can only be dismissed here.", "unsupported");
    }
  }

  async function interrupt(botId: string, sessionId: string) {
    const c = needOnline(botId);
    for (const run of liveRuns(c, sessionId)) {
      try { await c.client.stop(run.runId); } catch (error) {
        if (!(error instanceof HermesHttpError && [404, 409].includes(error.status))) wrap(error);
      }
    }
  }

  async function command(botId: string, sessionId: string, name: unknown): Promise<{ sessionId?: string }> {
    const c = needOnline(botId);
    if (name === "reset") {
      try {
        const created = await c.client.createSession("New chat");
        const sid = created?.session?.id;
        if (!sid) throw httpError(502, "The gateway didn't create a conversation.", "hermes_error");
        if (c.defaultModel) await c.client.setModel(sid, c.defaultModel).catch(() => {});
        await refreshSessions(c).catch(() => {});
        return { sessionId: sid };
      } catch (error) { wrap(error); }
    }
    if (name === "compress") throw httpError(501, "Compress needs the Hermes web gateway; this connection uses its API server.", "unsupported");
    void sessionId;
    throw httpError(400, "Unknown command.", "bad_command");
  }

  async function setModel(botId: string, sessionId: string | null, model: unknown) {
    const c = needOnline(botId);
    if (typeof model !== "string" || !model.trim() || model.length > 200) throw httpError(400, "Pick a model.", "bad_model");
    if (sessionId && sessionId !== CRON_SESSION) {
      try { await c.client.setModel(sessionId, model); } catch (error) { wrap(error); }
    }
    c.defaultModel = model;
    c.bot.model = model;
    emitBots();
  }

  async function probeTarget(input: { url?: unknown; token?: unknown; id?: unknown }): Promise<HermesProbeResult> {
    const url = normalizeGatewayUrl(input.url);
    let token = typeof input.token === "string" && input.token.trim() ? input.token.trim() : null;
    const profile = gatewayProfileFromUrl(input.url);
    if (typeof input.id === "string" && input.id && !token) {
      if (await connections.get(input.id)) token = await connections.token(input.id);
    }
    const client = createHermesClient({ url, token, profile }, { fetchImpl, timeoutMs: 8_000 });
    const scrub = (text: string) => { let out = mask(text); if (token) out = out.split(token).join("••••••"); return out.slice(0, 300); };
    try {
      const health = await client.health();
      await client.healthDetailed();
      let model: string | null = null;
      try { model = (await client.models())?.data?.find((m) => typeof m?.id === "string")?.id ?? null; } catch { model = null; }
      return { ok: true, link: "online", version: typeof health?.version === "string" ? health.version : null, model, error: null };
    } catch (error) {
      const status = error instanceof HermesHttpError ? error.status : 0;
      return { ok: false, link: status === 401 || status === 403 ? "unauthorized" : "offline", version: null, model: null, error: scrub(String((error as Error)?.message ?? error)) };
    }
  }

  async function discover(): Promise<{ found: HermesDiscovered[]; raw: DiscoveredGateway[] }> {
    const raw = await discoverHermes(options.discoverRoot);
    const saved = await connections.list();
    const found = raw.map(({ apiKey: _key, multiplexed, ...rest }) => ({
      ...rest,
      added: saved.some((conn) => conn.url === rest.url && (conn.profile ?? null) === (multiplexed ? rest.profile : null) && (multiplexed || !rest.profile || conn.name === rest.name)),
    }));
    return { found, raw };
  }

  async function addDiscovered(key: unknown) {
    const { raw } = await discover();
    const hit = raw.find((entry) => entry.key === key);
    if (!hit) throw httpError(404, "That Hermes gateway isn't on this machine anymore.", "not_found");
    rememberToken(hit.apiKey);
    const created = await connections.create({
      name: hit.name, url: hit.url, token: hit.apiKey ?? undefined, source: "discovered",
      profile: hit.multiplexed ? hit.profile : null,
    });
    await resync();
    return created;
  }

  async function createConnection(input: HermesConnectionInput) {
    if (typeof input.token === "string") rememberToken(input.token.trim());
    const created = await connections.create(input);
    await resync();
    return created;
  }
  async function updateConnection(id: string, input: HermesConnectionInput) {
    if (typeof input.token === "string") rememberToken(input.token.trim());
    const updated = await connections.update(id, input);
    await resync();
    return updated;
  }
  async function removeConnection(id: string) {
    const removed = await connections.remove(id);
    await resync();
    return removed;
  }

  function state() {
    return { bots: publicBots(), config: { t3: options.hasT3 ? options.hasT3() : true, hermes: conns.size > 0 } };
  }

  /** GET /api/hermes/stream: one SSE stream of HermesStreamEvent frames. */
  function handleStream(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no",
    });
    res.write(`data: ${JSON.stringify({ type: "hello" } satisfies HermesStreamEvent)}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "bots", bots: publicBots() } satisfies HermesStreamEvent)}\n\n`);
    streams.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    ping.unref?.();
    const close = () => { clearInterval(ping); streams.delete(res); };
    req.on("close", close);
    res.on("close", close);
  }

  async function start() {
    stopped = false;
    for (const token of await connections.allTokens()) rememberToken(token);
    try { savedRuns = JSON.parse(await fs.readFile(runsFile, "utf8")) ?? {}; } catch { savedRuns = {}; }
    await resync();
  }
  /** Stops every connection; resolves once any pending runs.json write has landed. */
  function stop(): Promise<void> {
    stopped = true;
    for (const c of conns.values()) dispose(c);
    for (const res of streams) res.end();
    streams.clear();
    return saving;
  }

  return {
    start, stop, resync, state, handleStream, connections,
    list: () => connections.list(),
    createConnection, updateConnection, removeConnection, probeTarget, discover: async () => (await discover()).found, addDiscovered,
    sessions: sessionsFor, transcript, send, answer, interrupt, command, setModel,
    /** For tests: probe every connection now instead of waiting for the poll. */
    pollNow: async () => { await Promise.all([...conns.values()].filter((c) => c.conn.enabled).map((c) => probe(c))); },
    mask,
  };
}

export type HermesManager = ReturnType<typeof createHermesManager>;
