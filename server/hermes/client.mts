// One Hermes gateway's API server (the `api_server` platform, default :8642), spoken over HTTP and SSE.
// Wire reference: docs/hermes-client-parity.md (citations into NousResearch/hermes-agent).
//
// Auth is `Authorization: Bearer <API_SERVER_KEY>`. A profile served by a multiplexing gateway lives
// under `/p/<profile>/` and takes that profile's own key. Requests never carry an Origin header, so
// the gateway's CORS check doesn't apply; the key never reaches a browser.

export type HermesTarget = { url: string; token: string | null; profile?: string | null };

export class HermesHttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) { super(message); this.status = status; this.code = code; }
}

export type HermesFetch = typeof fetch;

export type HermesSessionRow = {
  id: string; title?: string | null; source?: string | null; model?: string | null;
  started_at?: number | string | null; last_active?: number | string | null; message_count?: number | null; preview?: string | null;
  hidden?: boolean; archived?: boolean;
};
export type HermesMessageRow = {
  id: number | string; role: string; content?: unknown; tool_call_id?: string | null; tool_name?: string | null;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } ; name?: string }> | null;
  timestamp?: number | string | null; reasoning?: string | null; reasoning_content?: string | null; display_kind?: string | null;
};
export type HermesJob = {
  id: string; name?: string; enabled?: boolean; state?: string;
  last_run_at?: string | null; last_status?: string | null; last_error?: string | null; next_run_at?: string | null;
};
export type HermesRunEvent = { event: string; run_id?: string; seq?: number; timestamp?: number; [key: string]: unknown };

const MAX_ERROR = 300;

function errorText(body: unknown, status: number): { message: string; code: string | null } {
  if (body && typeof body === "object") {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return { message: error.slice(0, MAX_ERROR), code: null };
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      const code = (error as { code?: unknown }).code;
      return { message: typeof message === "string" ? message.slice(0, MAX_ERROR) : `HTTP ${status}`, code: typeof code === "string" ? code : null };
    }
  }
  return { message: `HTTP ${status}`, code: null };
}

export function createHermesClient(target: HermesTarget, { fetchImpl = fetch, timeoutMs = 15_000 }: { fetchImpl?: HermesFetch; timeoutMs?: number } = {}) {
  const base = target.url.replace(/\/+$/, "") + (target.profile ? `/p/${encodeURIComponent(target.profile)}` : "");
  const headers = (extra: Record<string, string> = {}) => ({
    accept: "application/json",
    ...(target.token ? { authorization: `Bearer ${target.token}` } : {}),
    ...extra,
  });

  async function request<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
    const response = await fetchImpl(base + path, {
      method,
      headers: headers(body === undefined ? extra : { "content-type": "application/json", ...extra }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const text = await response.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!response.ok) {
      const { message, code } = errorText(parsed, response.status);
      throw new HermesHttpError(message, response.status, code);
    }
    return parsed as T;
  }

  /**
   * Reads one run's SSE stream (`GET /v1/runs/{id}/events`): frames are `id: <seq>` + `data: <json>`
   * with the event name inside the JSON. Resolves when the stream ends; `lastSeq` resumes it.
   */
  async function streamRun(runId: string, onEvent: (event: HermesRunEvent) => void, { lastSeq, signal }: { lastSeq?: number | null; signal?: AbortSignal } = {}) {
    const extra: Record<string, string> = { accept: "text/event-stream" };
    if (lastSeq != null && lastSeq >= 0) extra["last-event-id"] = String(lastSeq);
    const response = await fetchImpl(`${base}/v1/runs/${encodeURIComponent(runId)}/events`, { headers: headers(extra), signal, redirect: "error" });
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
      const { message, code } = errorText(parsed, response.status);
      throw new HermesHttpError(message, response.status, code);
    }
    const decoder = new TextDecoder();
    let buffer = "";
    const flush = (block: string) => {
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (!data.length) return;
      let event: unknown;
      try { event = JSON.parse(data.join("\n")); } catch { return; }
      if (event && typeof event === "object" && typeof (event as HermesRunEvent).event === "string") onEvent(event as HermesRunEvent);
    };
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, "");
        flush(block);
      }
    }
    if (buffer.trim()) flush(buffer);
  }

  return {
    base,
    health: () => request<{ status?: string; version?: string; platform?: string }>("GET", "/health"),
    healthDetailed: () => request<{ active_agents?: number; gateway_busy?: boolean; version?: string; gateway_state?: string }>("GET", "/health/detailed"),
    capabilities: () => request<{ model?: string; features?: Record<string, unknown> }>("GET", "/v1/capabilities"),
    models: () => request<{ data?: Array<{ id?: string }> }>("GET", "/v1/models"),
    sessions: (limit = 50) => request<{ data?: HermesSessionRow[] }>("GET", `/api/sessions?limit=${limit}`),
    createSession: (title: string) => request<{ session?: HermesSessionRow }>("POST", "/api/sessions", { title, source: "api_server" }),
    messages: (sessionId: string, limit = 200) => request<{ data?: HermesMessageRow[] }>("GET", `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}&order=latest&tool_preview_chars=400`),
    setModel: (sessionId: string, model: string) => request<unknown>("POST", `/api/sessions/${encodeURIComponent(sessionId)}/model`, { model }),
    startRun: (input: string, sessionId: string | null, idempotencyKey: string) => request<{ run_id: string; status?: string }>(
      "POST", "/v1/runs", { input, ...(sessionId ? { session_id: sessionId } : {}) }, { "idempotency-key": idempotencyKey }),
    run: (runId: string) => request<{ status?: string; session_id?: string; pending_controls?: unknown[] }>("GET", `/v1/runs/${encodeURIComponent(runId)}`),
    approve: (runId: string, promptId: string, generation: number, choice: string) => request<{ status?: string }>(
      "POST", `/v1/runs/${encodeURIComponent(runId)}/approval`, { request_id: promptId, execution_generation: generation, choice }),
    clarify: (runId: string, promptId: string, generation: number, answer: string) => request<{ status?: string }>(
      "POST", `/v1/runs/${encodeURIComponent(runId)}/clarify`, { request_id: promptId, execution_generation: generation, answer }),
    stop: (runId: string) => request<{ status?: string }>("POST", `/v1/runs/${encodeURIComponent(runId)}/stop`, {}),
    jobs: () => request<{ jobs?: HermesJob[] }>("GET", "/api/jobs?include_disabled=true"),
    streamRun,
  };
}

export type HermesClient = ReturnType<typeof createHermesClient>;
