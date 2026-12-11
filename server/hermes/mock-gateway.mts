// A small stand-in for `hermes gateway`'s API server (Listener B), used by tests and by
// scripts/hermes-mock.mts for browser checks. It speaks the same wire shapes the real one does
// (see docs/hermes-client-parity.md): Bearer auth, /api/sessions, /v1/runs with an SSE event
// stream that resumes from Last-Event-ID, approval/clarify answers and /api/jobs.
//
// What a run does depends on words in its input:
//   "approve"  a tool asks for approval (once/session/always/deny) before it runs
//   "clarify"  the agent asks a multiple-choice question
//   "mystery"  an event type no client models, plus a prompt that waits
//   "subagent" a delegated subagent starts and finishes
//   "drop"     the event stream is cut once mid-turn (the client must resume)
//   "fail"     the turn fails
//   "long"     the reply runs past the client's secret hold-back window, so it streams
//   anything else: a short streamed reply
import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const LONG_REPLY = "Here is a longer answer from mock Hermes. ".repeat(8).trim();

type Event = { event: string; seq: number; run_id: string; timestamp: number; [key: string]: unknown };
type Waiter = { kind: "approval" | "clarify"; promptId: string; generation: number; choices: string[]; resolve: (answer: string) => void };
type Run = {
  id: string; sessionId: string | null; input: string; status: string; events: Event[];
  listeners: Set<(event: Event) => void>; waiter: Waiter | null; stopped: boolean; dropped: boolean;
};
type Message = { id: number; session_id: string; role: string; content: string; timestamp: number; tool_calls?: unknown; tool_call_id?: string | null; tool_name?: string | null };
type Session = { id: string; title: string | null; source: string; model: string | null; started_at: number; last_active: number; message_count: number; preview: string | null };

export type MockHermesOptions = {
  key?: string;
  version?: string;
  models?: string[];
  /** Profiles served under /p/<name>/, each with its own key. */
  profiles?: Record<string, string>;
  /** Milliseconds between streamed events. */
  pace?: number;
  /** Approval/clarify timeout before the run gives up (fails closed). */
  promptTimeoutMs?: number;
};

export type MockHermes = Awaited<ReturnType<typeof startMockHermes>>;

const now = () => Date.now() / 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startMockHermes(options: MockHermesOptions = {}) {
  const key = options.key ?? "mock-hermes-key-0123456789";
  const pace = options.pace ?? 5;
  const keys: Record<string, string> = { "": key, ...(options.profiles ?? {}) };
  const state = {
    sessions: new Map<string, Session>(),
    messages: new Map<string, Message[]>(),
    runs: new Map<string, Run>(),
    jobs: [] as Array<Record<string, unknown>>,
    answers: [] as Array<{ kind: string; body: Record<string, unknown> }>,
    requests: [] as Array<{ method: string; path: string; auth: string | null; origin: string | null; lastEventId: string | null }>,
    activeAgents: 0,
    down: false,
  };
  let messageId = 0;

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, message: string, code = "error") => json(res, status, { error: { message, type: "invalid_request_error", code } });
  const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
  };

  function addMessage(sessionId: string, role: string, content: string, extra: Partial<Message> = {}) {
    const list = state.messages.get(sessionId) ?? [];
    list.push({ id: ++messageId, session_id: sessionId, role, content, timestamp: now(), ...extra });
    state.messages.set(sessionId, list);
    const session = state.sessions.get(sessionId);
    if (session) { session.last_active = now(); session.message_count = list.length; if (role === "assistant") session.preview = content.slice(0, 120); }
  }

  function emit(run: Run, event: string, fields: Record<string, unknown> = {}) {
    const frame: Event = { event, seq: run.events.length, run_id: run.id, timestamp: now(), ...fields };
    run.events.push(frame);
    for (const listener of run.listeners) listener(frame);
  }

  function ask(run: Run, kind: Waiter["kind"], choices: string[]): Promise<string> {
    const promptId = `p_${randomUUID().slice(0, 8)}`;
    return new Promise<string>((resolve) => {
      const timer = setTimeout(() => { if (run.waiter?.promptId === promptId) { run.waiter = null; emit(run, `${kind}.settled`, { prompt_id: promptId, outcome: "timeout" }); resolve(kind === "approval" ? "deny" : ""); } }, options.promptTimeoutMs ?? 300_000);
      run.waiter = { kind, promptId, generation: 1, choices, resolve: (answer) => { clearTimeout(timer); run.waiter = null; emit(run, `${kind}.settled`, { prompt_id: promptId, outcome: "answered" }); resolve(answer); } };
    });
  }

  async function script(run: Run) {
    state.activeAgents += 1;
    const text = run.input.toLowerCase();
    let reply = text.includes("long") ? LONG_REPLY : "Hello from mock Hermes.";
    const stream = async (words: string) => {
      for (const part of words.split(/(?<= )/)) {
        if (run.stopped) return;
        emit(run, "message.delta", { delta: part });
        await sleep(pace);
        if (text.includes("drop") && !run.dropped && run.events.length >= 3) { run.dropped = true; for (const l of run.listeners) l({ event: "__drop__" } as Event); }
      }
    };
    try {
      emit(run, "run.started", {});
      if (text.includes("approve")) {
        emit(run, "tool.started", { tool: "terminal", preview: "rm -rf /tmp/build", tool_call_id: "call_1" });
        const answer = ask(run, "approval", ["once", "session", "always", "deny"]);
        const waiter = run.waiter!;
        emit(run, "approval.request", { kind: "approval", prompt_id: waiter.promptId, execution_generation: 1, command: "rm -rf /tmp/build", description: "Delete the build folder", choices: waiter.choices, timeout_s: 300 });
        const choice = await answer;
        if (choice === "deny") { emit(run, "tool.completed", { tool: "terminal", tool_call_id: "call_1", error: true, preview: "denied", duration: 0 }); reply = "Okay, I won't delete it."; }
        else { emit(run, "tool.completed", { tool: "terminal", tool_call_id: "call_1", error: false, preview: "removed 12 files", duration: 0.2 }); reply = `Done (${choice}).`; }
      }
      if (text.includes("clarify")) {
        const answer = ask(run, "clarify", ["Red", "Blue"]);
        const waiter = run.waiter!;
        emit(run, "clarify.request", { prompt_id: waiter.promptId, execution_generation: 1, question: "Which color?", choices: ["Red", "Blue"], multi_select: false, timeout_s: 90 });
        const chosen = await answer;
        reply = chosen ? `You chose ${chosen}.` : "No answer, moving on.";
      }
      if (text.includes("mystery")) {
        emit(run, "browser.handoff", { url: "https://example.test", note: "something new" });
        const answer = ask(run, "approval", ["ok"]);
        emit(run, "handoff.request", { prompt_id: run.waiter!.promptId, question: "Take over the browser?" });
        await Promise.race([answer, sleep(Math.min(options.promptTimeoutMs ?? 1_500, 1_500))]);
        if (run.waiter) { const w = run.waiter; run.waiter = null; emit(run, "handoff.settled", { prompt_id: w.promptId }); }
        reply = "Carried on without it.";
      }
      if (text.includes("subagent")) {
        emit(run, "subagent.start", { subagent_id: "sa1", goal: "Research the options" });
        await sleep(pace);
        emit(run, "subagent.complete", { subagent_id: "sa1", goal: "Research the options", status: "completed", summary: "Found three options." });
      }
      if (run.stopped) { emit(run, "run.cancelled", { interrupted: true }); run.status = "cancelled"; return; }
      if (text.includes("fail")) { emit(run, "run.failed", { error: "Provider error: rate limited" }); run.status = "failed"; return; }
      emit(run, "reasoning.available", { text: "Thinking it through." });
      await stream(reply);
      if (run.stopped) { emit(run, "run.cancelled", { interrupted: true }); run.status = "cancelled"; return; }
      if (run.sessionId) { addMessage(run.sessionId, "assistant", reply); }
      emit(run, "run.completed", { output: reply, usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } });
      run.status = "completed";
    } finally {
      state.activeAgents -= 1;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://mock");
    let p = url.pathname;
    let profile = "";
    const prefixed = /^\/p\/([^/]+)(\/.*)$/.exec(p);
    if (prefixed) { profile = decodeURIComponent(prefixed[1]); p = prefixed[2]; }
    state.requests.push({ method: req.method ?? "GET", path: url.pathname + url.search, auth: (req.headers.authorization as string) ?? null, origin: (req.headers.origin as string) ?? null, lastEventId: (req.headers["last-event-id"] as string) ?? null });
    if (state.down) { req.socket.destroy(); return; }
    if (profile && !(profile in keys)) return fail(res, 404, "Unknown profile", "profile_not_found");
    if (p === "/health" && req.method === "GET") return json(res, 200, { status: "ok", platform: "hermes-agent", version: options.version ?? "0.13.0" });
    if (req.headers.authorization !== `Bearer ${keys[profile]}`) return fail(res, 401, "Invalid API key", "invalid_api_key");
    const method = req.method ?? "GET";

    if (p === "/health/detailed") return json(res, 200, { status: "ok", version: options.version ?? "0.13.0", active_agents: state.activeAgents, gateway_busy: state.activeAgents > 0 });
    if (p === "/v1/models") return json(res, 200, { object: "list", data: (options.models ?? ["hermes-default", "hermes-fast"]).map((id) => ({ id, object: "model" })) });
    if (p === "/v1/capabilities") return json(res, 200, { model: (options.models ?? ["hermes-default"])[0], features: { runs: true } });
    if (p === "/api/jobs" && method === "GET") return json(res, 200, { jobs: state.jobs });
    if (p === "/api/sessions" && method === "GET") {
      const data = [...state.sessions.values()].sort((a, b) => b.last_active - a.last_active);
      return json(res, 200, { data, total: data.length });
    }
    if (p === "/api/sessions" && method === "POST") {
      const input = await body(req);
      const session: Session = { id: `s_${randomUUID().slice(0, 12)}`, title: typeof input.title === "string" ? input.title : null, source: "api_server", model: null, started_at: now(), last_active: now(), message_count: 0, preview: null };
      state.sessions.set(session.id, session);
      return json(res, 200, { session });
    }
    let m = /^\/api\/sessions\/([^/]+)\/messages$/.exec(p);
    if (m && method === "GET") {
      if (!state.sessions.has(m[1])) return fail(res, 404, "Session not found", "session_not_found");
      return json(res, 200, { data: state.messages.get(m[1]) ?? [] });
    }
    m = /^\/api\/sessions\/([^/]+)\/model$/.exec(p);
    if (m && method === "POST") {
      const session = state.sessions.get(m[1]);
      if (!session) return fail(res, 404, "Session not found", "session_not_found");
      session.model = String((await body(req)).model ?? "");
      return json(res, 200, { ok: true, model: session.model });
    }
    if (p === "/v1/runs" && method === "POST") {
      const input = await body(req);
      const sessionId = typeof input.session_id === "string" ? input.session_id : null;
      if (sessionId && !state.sessions.has(sessionId)) return fail(res, 404, "Session not found", "session_not_found");
      const run: Run = { id: `run_${randomUUID().slice(0, 12)}`, sessionId, input: String(input.input ?? ""), status: "running", events: [], listeners: new Set(), waiter: null, stopped: false, dropped: false };
      state.runs.set(run.id, run);
      if (sessionId) addMessage(sessionId, "user", run.input);
      setTimeout(() => void script(run), pace);
      return json(res, 202, { run_id: run.id, status: "started", replayed: false });
    }
    m = /^\/v1\/runs\/([^/]+)(\/[a-z]+)?$/.exec(p);
    const run = m ? state.runs.get(m[1]) : undefined;
    if (m && !run) return fail(res, 404, "Run not found", "run_not_found");
    if (run && !m![2] && method === "GET") return json(res, 200, { run_id: run.id, status: run.status, session_id: run.sessionId });
    if (run && m![2] === "/events" && method === "GET") {
      const last = Number(req.headers["last-event-id"] ?? url.searchParams.get("last_seq") ?? -1);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": open\n\n");
      const write = (event: Event) => {
        if (event.event === "__drop__") { res.destroy(); return; }
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        if (/^run\.(completed|failed|cancelled|interrupted)$/.test(event.event)) { run.listeners.delete(write); res.end(": stream closed\n\n"); }
      };
      for (const event of run.events) if (event.seq > last) write(event);
      if (res.writableEnded || res.destroyed) return;
      run.listeners.add(write);
      req.on("close", () => run.listeners.delete(write));
      return;
    }
    if (run && (m![2] === "/approval" || m![2] === "/clarify") && method === "POST") {
      const input = await body(req);
      const kind = m![2].slice(1);
      state.answers.push({ kind, body: input });
      const waiter = run.waiter;
      if (!waiter || waiter.kind !== kind || input.request_id !== waiter.promptId) return fail(res, 409, "No matching pending request", "request_not_pending");
      if (input.execution_generation !== waiter.generation) return fail(res, 409, "Stale execution generation", "stale_generation");
      if (kind === "approval" && !waiter.choices.includes(String(input.choice))) return fail(res, 400, "Choice not offered", "invalid_choice");
      waiter.resolve(kind === "approval" ? String(input.choice) : String(input.answer ?? ""));
      return json(res, 200, { status: "resolved" });
    }
    if (run && m![2] === "/stop" && method === "POST") {
      run.stopped = true;
      if (run.waiter) run.waiter.resolve(run.waiter.kind === "approval" ? "deny" : "");
      return json(res, 200, { status: "stopping" });
    }
    return fail(res, 404, "Not found", "not_found");
  }

  const server = http.createServer((req, res) => { handle(req, res).catch((error) => { if (!res.headersSent) fail(res, 500, String(error)); else res.destroy(); }); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    key,
    state,
    /** Records a finished cron job run, as the scheduler would. */
    finishJob(id: string, name: string, status: "ok" | "error", error: string | null = null) {
      const existing = state.jobs.find((job) => job.id === id);
      const job = { id, name, enabled: true, state: "scheduled", last_run_at: new Date().toISOString(), last_status: status, last_error: error, next_run_at: null };
      if (existing) Object.assign(existing, job); else state.jobs.push(job);
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
