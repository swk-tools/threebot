// Hermes Bots in the web app: their own small store, fed by /api/hermes/stream (SSE).
// Kept apart from the T3 store so a Threebot with no T3 Code still works, and so this branch
// stays easy to merge with main.
import { create } from "zustand";
import type {
  HermesAnswer, HermesBot, HermesDiscovered, HermesItem, HermesSession, HermesStreamEvent,
} from "../../../shared/hermes.mts";
import { hermesItemWaiting } from "../../../shared/hermes.mts";

export type HermesConnectionView = {
  id: string; name: string; url: string; color: string; shape: string; enabled: boolean;
  hasToken: boolean; source: "manual" | "discovered"; profile?: string | null; section?: string | null;
};
export type HermesConfig = { t3: boolean; hermes: boolean };
export type HermesProbe = { ok: boolean; link: HermesBot["link"]; version: string | null; model: string | null; error: string | null };

type Transcript = { items: HermesItem[]; loaded: boolean; error: string | null };

type HermesState = {
  loaded: boolean;
  bots: Record<string, HermesBot>;
  order: string[];
  sessions: Record<string, HermesSession[]>;
  transcripts: Record<string, Transcript>;
  /** The open Hermes chat; null when a T3 Bot, a room or a page is open instead. */
  selected: { botId: string; sessionId: string | null } | null;
  config: HermesConfig;
};

export const useHermes = create<HermesState>(() => ({
  loaded: false, bots: {}, order: [], sessions: {}, transcripts: {}, selected: null, config: { t3: true, hermes: false },
}));

export const transcriptKey = (botId: string, sessionId: string) => `${botId}\u0000${sessionId}`;

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init.headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`), { status: res.status, code: body.code });
  return body as T;
}
const json = (method: string, body?: unknown): RequestInit => ({ method, body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

export const hermesApi = {
  state: () => req<{ bots: HermesBot[]; config: HermesConfig }>("/api/hermes"),
  connections: () => req<{ connections: HermesConnectionView[] }>("/api/hermes/connections"),
  addConnection: (input: { name?: string; url: string; token?: string }) => req<{ connection: HermesConnectionView }>("/api/hermes/connections", json("POST", input)),
  updateConnection: (id: string, input: { name?: string; url?: string; token?: string | null; enabled?: boolean; color?: string }) => req<{ connection: HermesConnectionView }>(`/api/hermes/connections/${enc(id)}`, json("PATCH", input)),
  removeConnection: (id: string) => req<{ ok: true }>(`/api/hermes/connections/${enc(id)}`, json("DELETE")),
  test: (input: { url: string; token?: string; id?: string }) => req<HermesProbe>("/api/hermes/connections/test", json("POST", input)),
  discover: () => req<{ found: HermesDiscovered[] }>("/api/hermes/discover"),
  addDiscovered: (key: string) => req<{ connection: HermesConnectionView }>("/api/hermes/discover/add", json("POST", { key })),
  sessions: (botId: string) => req<{ sessions: HermesSession[] }>(`/api/hermes/bots/${enc(botId)}/sessions`),
  transcript: (botId: string, sessionId: string) => req<{ items: HermesItem[] }>(`/api/hermes/bots/${enc(botId)}/sessions/${enc(sessionId)}`),
  send: (botId: string, sessionId: string | null, text: string) => req<{ sessionId: string }>(`/api/hermes/bots/${enc(botId)}/sessions/${enc(sessionId ?? "new")}/messages`, json("POST", { text })),
  interrupt: (botId: string, sessionId: string) => req<{ ok: true }>(`/api/hermes/bots/${enc(botId)}/sessions/${enc(sessionId)}/interrupt`, json("POST", {})),
  answer: (botId: string, sessionId: string, requestId: string, answer: HermesAnswer) => req<{ ok: true }>(`/api/hermes/bots/${enc(botId)}/sessions/${enc(sessionId)}/requests/${enc(requestId)}`, json("POST", answer)),
  command: (botId: string, sessionId: string, command: "reset" | "compress") => req<{ ok: true; sessionId?: string }>(`/api/hermes/bots/${enc(botId)}/sessions/${enc(sessionId)}/command`, json("POST", { command })),
  setModel: (botId: string, sessionId: string | null, model: string) => req<{ ok: true }>(`/api/hermes/bots/${enc(botId)}/model`, json("POST", { model, sessionId })),
};

function setBots(bots: HermesBot[]) {
  useHermes.setState((s) => {
    const next: Record<string, HermesBot> = {};
    for (const bot of bots) next[bot.id] = bot;
    const selected = s.selected && next[s.selected.botId] ? s.selected : null;
    return { bots: next, order: bots.map((b) => b.id), loaded: true, selected };
  });
}

/** Applies one stream event. Exported for tests. */
export function applyHermesEvent(event: HermesStreamEvent) {
  if (event.type === "bots") return setBots(event.bots);
  if (event.type === "sessions") return useHermes.setState((s) => ({ sessions: { ...s.sessions, [event.botId]: event.sessions } }));
  if (event.type === "hello") return;
  const key = transcriptKey(event.botId, event.sessionId);
  if (event.type === "item") loadingTranscripts.get(key)?.add(event.item.id);
  if (event.type === "delta") loadingTranscripts.get(key)?.add(event.itemId);
  if (event.type === "reset") return useHermes.setState((s) => ({ transcripts: { ...s.transcripts, [key]: { items: [], loaded: true, error: null } } }));
  useHermes.setState((s) => {
    const current = s.transcripts[key] ?? { items: [], loaded: false, error: null };
    const items = current.items.slice();
    if (event.type === "item") {
      const at = items.findIndex((it) => it.id === event.item.id);
      if (at >= 0) items[at] = event.item; else items.push(event.item);
    } else if (event.type === "delta") {
      const at = items.findIndex((it) => it.id === event.itemId);
      const old = at >= 0 ? items[at] : null;
      if (old && (old.kind === "assistant" || old.kind === "reasoning")) items[at] = { ...old, text: old.text + event.text, streaming: true };
      else items.push({ id: event.itemId, kind: event.kind, text: event.text, streaming: true, at: new Date().toISOString() });
    } else return s;
    return { transcripts: { ...s.transcripts, [key]: { ...current, items } } };
  });
}

let source: EventSource | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let backoff = 1_000;

export function startHermes() {
  void refreshHermes();
  if (source || typeof EventSource === "undefined") return;
  const open = () => {
    const es = new EventSource("/api/hermes/stream");
    source = es;
    es.onmessage = (message) => {
      backoff = 1_000;
      let event: HermesStreamEvent;
      try { event = JSON.parse(message.data); } catch { return; }
      if (event.type === "hello") { void reloadOpenTranscript(); return; }
      applyHermesEvent(event);
    };
    es.onerror = () => {
      if (source !== es) return;
      es.close();
      source = null;
      retry = setTimeout(() => { retry = null; open(); }, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    };
  };
  open();
}

export function stopHermes() {
  source?.close(); source = null;
  if (retry) clearTimeout(retry);
  retry = null;
}

export async function refreshHermes() {
  try {
    const state = await hermesApi.state();
    setBots(state.bots);
    useHermes.setState({ config: state.config });
  } catch { useHermes.setState({ loaded: true }); }
}

export async function loadSessions(botId: string) {
  try {
    const { sessions } = await hermesApi.sessions(botId);
    useHermes.setState((s) => ({ sessions: { ...s.sessions, [botId]: sessions } }));
    return sessions;
  } catch { return useHermes.getState().sessions[botId] ?? []; }
}

/** Transcripts being fetched, with the ids of items the stream touched meanwhile. */
const loadingTranscripts = new Map<string, Set<string>>();

/** `before` then `after`, without repeating the longest end of `before` that `after` starts with. */
function joinOverlap(before: string, after: string): string {
  for (let k = Math.min(before.length, after.length); k > 0; k--) if (before.endsWith(after.slice(0, k))) return before + after.slice(k);
  return before + after;
}

const isText = (it: HermesItem): it is Extract<HermesItem, { kind: "assistant" | "reasoning" }> => it.kind === "assistant" || it.kind === "reasoning";

/** A fetched transcript plus whatever streamed in while it was on its way. Exported for tests. */
export function mergeLoaded(fetched: HermesItem[], current: HermesItem[], touched: Set<string>): HermesItem[] {
  const live = new Map(current.filter((it) => touched.has(it.id)).map((it) => [it.id, it]));
  const out = fetched.map((it) => {
    const newer = live.get(it.id);
    if (!newer) return it;
    live.delete(it.id);
    // The snapshot holds the deltas sent before it; the stream may hold some of those and the rest.
    if (isText(newer) && isText(it) && newer.kind === it.kind) return { ...newer, text: joinOverlap(it.text, newer.text) };
    return newer;
  });
  // Rows the snapshot already has under its stored id: the optimistic user row, or a reply that
  // finished and was saved while the transcript loaded.
  const said = (kind: string, text: string) => fetched.some((it) => it.kind === kind && "text" in it && typeof it.text === "string" && it.text.trim() === text.trim());
  const extra = [...live.values()].filter((it) => !((it.kind === "user" || (it.kind === "assistant" && !it.streaming)) && said(it.kind, it.text)));
  return [...out, ...extra];
}

export async function loadTranscript(botId: string, sessionId: string) {
  const key = transcriptKey(botId, sessionId);
  if (loadingTranscripts.has(key)) return;
  const touched = new Set<string>();
  loadingTranscripts.set(key, touched);
  try {
    const { items } = await hermesApi.transcript(botId, sessionId);
    useHermes.setState((s) => ({ transcripts: { ...s.transcripts, [key]: { items: mergeLoaded(items, s.transcripts[key]?.items ?? [], touched), loaded: true, error: null } } }));
  } catch (error) {
    useHermes.setState((s) => ({ transcripts: { ...s.transcripts, [key]: { items: s.transcripts[key]?.items ?? [], loaded: true, error: (error as Error).message } } }));
  } finally { loadingTranscripts.delete(key); }
}

async function reloadOpenTranscript() {
  await refreshHermes();
  const open = useHermes.getState().selected;
  if (open?.sessionId) await loadTranscript(open.botId, open.sessionId);
}

/** Opens a Hermes Bot; with no session given, one that waits on the user, else its latest (or a new chat). */
export async function selectHermes(botId: string, sessionId?: string | null) {
  useHermes.setState({ selected: { botId, sessionId: sessionId ?? null } });
  if (sessionId) { void loadTranscript(botId, sessionId); return; }
  const sessions = await loadSessions(botId);
  const current = useHermes.getState().selected;
  if (current?.botId !== botId || current.sessionId) return;
  // The conversation that waits on the user first, so Needs You lands on the card.
  const latest = (sessions.find((session) => session.waiting > 0) ?? sessions[0])?.id ?? null;
  if (latest) {
    useHermes.setState({ selected: { botId, sessionId: latest } });
    void loadTranscript(botId, latest);
  }
}

export function closeHermes() {
  if (useHermes.getState().selected) useHermes.setState({ selected: null });
}

export async function sendHermes(botId: string, sessionId: string | null, text: string) {
  const at = new Date().toISOString();
  const optimistic: HermesItem = { id: `local-${Date.now()}`, kind: "user", text, at };
  if (sessionId) applyHermesEvent({ type: "item", botId, sessionId, item: optimistic });
  const result = await hermesApi.send(botId, sessionId, text);
  if (!sessionId) {
    applyHermesEvent({ type: "item", botId, sessionId: result.sessionId, item: optimistic });
    const open = useHermes.getState().selected;
    if (open?.botId === botId && !open.sessionId) useHermes.setState({ selected: { botId, sessionId: result.sessionId } });
    void loadSessions(botId);
  }
  return result.sessionId;
}

/** Every Hermes request still waiting on the user, for Needs You. */
export function hermesWaiting(state: HermesState = useHermes.getState()) {
  const out: Array<{ botId: string; sessionId: string; item: HermesItem }> = [];
  for (const [key, transcript] of Object.entries(state.transcripts)) {
    const [botId, sessionId] = key.split("\u0000");
    for (const item of transcript.items) if (hermesItemWaiting(item)) out.push({ botId, sessionId, item });
  }
  return out;
}
