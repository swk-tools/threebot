// Hermes wire data -> Threebot chat rows (shared/hermes.mts). Pure: no I/O, so it is tested directly.
// Every run event this file doesn't model becomes an "unknown" row; nothing is dropped silently.
import type { StreamMasker } from "../../shared/secret-mask.mts";
import type { HermesApprovalChoice, HermesItem } from "../../shared/hermes.mts";
import { HERMES_APPROVAL_CHOICES } from "../../shared/hermes.mts";
import type { HermesMessageRow, HermesRunEvent } from "./client.mts";

const SUMMARY_MAX = 600;
/** Events that carry no user-visible change. */
const QUIET_EVENTS = new Set(["run.started", "run.steered", "message.started", "approval.responded", "clarify.responded", "heartbeat"]);

export function isoFrom(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  if (typeof value === "string" && value) {
    const n = Number(value);
    if (Number.isFinite(n) && /^\d+(\.\d+)?$/.test(value)) return isoFrom(n);
    const t = Date.parse(value);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  return null;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("");
  return "";
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** A bounded, readable summary of an event this client doesn't model. */
export function summarize(event: Record<string, unknown>, mask: (s: string) => string = (s) => s): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (["event", "run_id", "seq", "timestamp"].includes(key)) continue;
    rest[key] = typeof value === "string" && value.length > 200 ? `${value.slice(0, 200)}…` : value;
  }
  let out: string;
  try { out = JSON.stringify(rest); } catch { out = ""; }
  out = mask(out ?? "");
  return out.length > SUMMARY_MAX ? `${out.slice(0, SUMMARY_MAX - 1)}…` : out === "{}" ? "" : out;
}

function approvalChoices(value: unknown): HermesApprovalChoice[] {
  const list = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const known = HERMES_APPROVAL_CHOICES.filter((choice) => list.includes(choice));
  return known.length ? known : ["once", "deny"];
}

/** Stored transcript rows -> chat rows. Tool results fold into their call's row. */
export function messagesToItems(rows: HermesMessageRow[], mask: (s: string) => string = (s) => s): HermesItem[] {
  const items: HermesItem[] = [];
  const tools = new Map<string, Extract<HermesItem, { kind: "tool" }>>();
  const ordered = [...rows].sort((a, b) => Number(a.id) - Number(b.id));
  for (const row of ordered) {
    if (row.display_kind === "hidden") continue;
    const at = isoFrom(row.timestamp);
    const id = `m${row.id}`;
    if (row.role === "user") {
      const body = text(row.content);
      if (body) items.push({ id, kind: "user", text: mask(body), at });
    } else if (row.role === "assistant") {
      const reasoning = str(row.reasoning) ?? str(row.reasoning_content);
      if (reasoning) items.push({ id: `${id}:r`, kind: "reasoning", text: mask(reasoning), at });
      const body = text(row.content);
      if (body) items.push({ id, kind: "assistant", text: mask(body), at });
      for (const [index, call] of (row.tool_calls ?? []).entries()) {
        const name = call.function?.name ?? call.name ?? "tool";
        const item: Extract<HermesItem, { kind: "tool" }> = { id: `${id}:t${index}`, kind: "tool", name, title: name, status: "done", at };
        if (call.id) tools.set(call.id, item);
        items.push(item);
      }
    } else if (row.role === "tool") {
      const call = row.tool_call_id ? tools.get(row.tool_call_id) : undefined;
      const body = text(row.content);
      if (call) call.detail = body ? mask(body).slice(0, 400) : null;
      else if (row.tool_name) items.push({ id, kind: "tool", name: row.tool_name, title: row.tool_name, status: "done", detail: body ? mask(body).slice(0, 400) : null, at });
    }
  }
  return items;
}

export type Update =
  | { type: "item"; item: HermesItem }
  | { type: "delta"; itemId: string; kind: "assistant" | "reasoning"; text: string };

type Pending = { requestId: string; kind: "approval" | "clarify"; generation: number; item: HermesItem };

/**
 * Follows one run's events. Holds what it needs to answer prompts (prompt id and execution
 * generation) and to finish rows when the run ends.
 */
/** Where an unclosed private key block starts, or the text's length. */
function openKeyBlock(text: string): number {
  const begin = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/gi;
  let last = -1;
  for (let m = begin.exec(text); m; m = begin.exec(text)) last = m.index;
  if (last < 0 || /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/i.test(text.slice(last))) {
    // A header still arriving ("-----BEGIN PRI") is held too.
    const partial = /-{1,5}(?:B(?:E(?:G(?:I(?:N(?: [A-Z0-9 -]*)?)?)?)?)?)?$/.exec(text);
    return partial ? partial.index : text.length;
  }
  return last;
}

export class RunTranslator {
  private segment = 0;
  private text = new Map<number, string>();
  /** What the browser has of each segment: a masked prefix, held back by `hold` characters. */
  private emitted = new Map<number, string>();
  private reasoningCount = 0;
  private tools = new Map<string, Extract<HermesItem, { kind: "tool" }>>();
  private subagents = new Map<string, Extract<HermesItem, { kind: "subagent" }>>();
  private items = new Map<string, HermesItem>();
  readonly pending = new Map<string, Pending>();
  /** Every prompt id this run raised, so a late settle for one already handled stays quiet. */
  private requests = new Set<string>();
  /** Answers this client sent, so a settle event can say "answered" instead of "expired". */
  readonly answered = new Map<string, string>();
  terminal: "completed" | "failed" | "cancelled" | null = null;
  lastSeq = -1;

  readonly runId: string;
  private readonly mask: (s: string) => string;
  /**
   * Streamed text keeps its last `hold` characters back until more arrives or the segment ends, so a
   * secret split across deltas is whole (and masked) before any of it reaches a browser.
   */
  private readonly hold: number;
  /**
   * The gateway's streaming masker, one per segment: it also holds back a secret whose pattern is
   * still open (a PEM block, a URL credential, a token prefix), however long it runs.
   */
  private readonly stream: (() => StreamMasker) | null;
  private streams = new Map<number, { masker: StreamMasker; safe: string }>();
  constructor(runId: string, mask: (s: string) => string = (s) => s, { hold = 128, stream = null }: { hold?: number; stream?: (() => StreamMasker) | null } = {}) {
    this.runId = runId; this.mask = mask; this.hold = hold; this.stream = stream;
  }

  /** Sends the safe new part of a streaming segment; the snapshot holds exactly what was sent. */
  private streamSegment(segment: number, at: string, delta: string): Update[] {
    const id = `${this.runId}:a${segment}`;
    const out: Update[] = [];
    if (!this.items.has(id)) out.push(this.put({ id, kind: "assistant", text: "", streaming: true, at }));
    let source = this.text.get(segment) ?? "";
    if (this.stream) {
      let state = this.streams.get(segment);
      if (!state) { state = { masker: this.stream(), safe: "" }; this.streams.set(segment, state); }
      state.safe += state.masker.push(delta);
      source = state.safe;
    }
    const masked = this.mask(source);
    const sent = this.emitted.get(segment) ?? "";
    // Fail closed: a private key block still open stays back however long it runs, even past the
    // stream masker's buffer, until the segment ends and the whole text is masked.
    const upto = Math.min(masked.length - this.hold, openKeyBlock(masked));
    // A prefix that masking rewrote waits for the segment's end, which sends the whole text.
    if (upto > sent.length && masked.startsWith(sent)) {
      const next = masked.slice(0, upto);
      this.emitted.set(segment, next);
      const item = this.items.get(id)!;
      this.items.set(id, { ...item, text: next } as HermesItem);
      out.push({ type: "delta", itemId: id, kind: "assistant", text: next.slice(sent.length) });
    }
    return out;
  }
  /** Ends a segment: its whole masked text replaces whatever was streamed. */
  private closeSegment(segment: number, at: string): Update[] {
    const body = this.text.get(segment);
    if (!body) return [];
    const id = `${this.runId}:a${segment}`;
    const masked = this.mask(body);
    this.emitted.set(segment, masked);
    return [this.put({ id, kind: "assistant", text: masked, at: this.items.get(id)?.at ?? at })];
  }

  private put(item: HermesItem): Update {
    this.items.set(item.id, item);
    return { type: "item", item };
  }
  private at(event: HermesRunEvent) { return isoFrom(event.timestamp) ?? new Date().toISOString(); }

  /** Rows that still wait on the user. */
  waiting(): HermesItem[] {
    return [...this.pending.values()].map((p) => p.item);
  }

  apply(event: HermesRunEvent): Update[] {
    if (typeof event.seq === "number") {
      // A resumed stream can repeat what was already applied.
      if (event.seq <= this.lastSeq) return [];
      this.lastSeq = event.seq;
    }
    const name = event.event;
    const at = this.at(event);
    const out: Update[] = [];
    switch (name) {
      case "message.delta": {
        const delta = typeof event.delta === "string" ? event.delta : text(event.text);
        if (!delta) return out;
        this.text.set(this.segment, (this.text.get(this.segment) ?? "") + delta);
        return this.streamSegment(this.segment, at, delta);
      }
      case "message.interim": {
        // Commentary before tool calls ends a segment, whether or not its text came as deltas.
        const body = event.already_streamed === true ? this.text.get(this.segment) ?? "" : text(event.text);
        if (!body) return out;
        this.text.set(this.segment, body);
        out.push(...this.closeSegment(this.segment, at));
        this.segment += 1;
        return out;
      }
      case "reasoning.available":
      case "reasoning.delta": {
        const body = text(event.text);
        if (!body) return out;
        out.push(this.put({ id: `${this.runId}:r${this.reasoningCount++}`, kind: "reasoning", text: this.mask(body), at }));
        return out;
      }
      case "tool.started": {
        const tool = str(event.tool) ?? "tool";
        const key = str(event.tool_call_id) ?? `${tool}:${this.tools.size}`;
        if (this.text.get(this.segment)) { out.push(...this.closeSegment(this.segment, at)); this.segment += 1; }
        const item: Extract<HermesItem, { kind: "tool" }> = { id: `${this.runId}:t:${key}`, kind: "tool", name: tool, title: str(event.preview) ? this.mask(String(event.preview)).slice(0, 160) : tool, status: "running", at };
        this.tools.set(key, item);
        this.tools.set(`name:${tool}`, item);
        out.push(this.put(item));
        return out;
      }
      case "tool.completed":
      case "tool.failed": {
        const tool = str(event.tool) ?? "tool";
        const key = str(event.tool_call_id);
        const current = (key && this.tools.get(key)) || this.tools.get(`name:${tool}`);
        const failed = name === "tool.failed" || event.error === true;
        const detail = str(event.preview) ? this.mask(String(event.preview)).slice(0, 400) : null;
        const item: Extract<HermesItem, { kind: "tool" }> = current
          ? { ...current, status: failed ? "failed" : "done", detail }
          : { id: `${this.runId}:t:${key ?? tool}:${at}`, kind: "tool", name: tool, title: tool, status: failed ? "failed" : "done", detail, at };
        if (key) this.tools.set(key, item);
        this.tools.set(`name:${tool}`, item);
        out.push(this.put(item));
        return out;
      }
      case "subagent.start":
      case "subagent.progress":
      case "subagent.complete": {
        const key = str(event.subagent_id) ?? str(event.delegation_id) ?? str(event.goal) ?? "subagent";
        const title = this.mask(str(event.goal) ?? str(event.preview) ?? "Subagent").slice(0, 200);
        const status = name === "subagent.complete" ? (event.status === "failed" || event.status === "error" ? "failed" : "done") : "running";
        const prev = this.subagents.get(key);
        const item: Extract<HermesItem, { kind: "subagent" }> = {
          id: prev?.id ?? `${this.runId}:s:${key}`, kind: "subagent", title: prev?.title ?? title, status,
          progress: str(event.text) ? this.mask(String(event.text)).slice(0, 200) : prev?.progress ?? null,
          detail: str(event.summary) ? this.mask(String(event.summary)).slice(0, 600) : prev?.detail ?? null,
          at: prev?.at ?? at,
        };
        this.subagents.set(key, item);
        out.push(this.put(item));
        return out;
      }
      case "approval.request": {
        const requestId = str(event.prompt_id) ?? str(event.request_id);
        if (!requestId) break;
        const item: HermesItem = {
          id: `${this.runId}:p:${requestId}`, kind: "approval", requestId,
          command: this.mask(text(event.command)), description: str(event.description) ? this.mask(String(event.description)) : null,
          choices: approvalChoices(event.choices), status: "pending", at,
        };
        this.pending.set(requestId, { requestId, kind: "approval", generation: Number(event.execution_generation ?? 0), item });
        this.requests.add(requestId);
        out.push(this.put(item));
        return out;
      }
      case "clarify.request": {
        const requestId = str(event.prompt_id) ?? str(event.request_id);
        if (!requestId) break;
        const choices = Array.isArray(event.choices) ? event.choices.filter((c): c is string => typeof c === "string").map((c) => this.mask(c)) : [];
        const item: HermesItem = {
          id: `${this.runId}:p:${requestId}`, kind: "clarify", requestId,
          question: this.mask(text(event.question)) || "?", choices, allowText: true, status: "pending", at,
        };
        this.pending.set(requestId, { requestId, kind: "clarify", generation: Number(event.execution_generation ?? 0), item });
        this.requests.add(requestId);
        out.push(this.put(item));
        return out;
      }
      case "approval.settled":
      case "clarify.settled": {
        const requestId = str(event.prompt_id) ?? str(event.request_id);
        const pending = requestId ? this.pending.get(requestId) : undefined;
        if (!pending || !requestId) return out;
        this.pending.delete(requestId);
        const answer = this.answered.get(requestId);
        out.push(this.put(settle(pending.item, answer === undefined ? "expired" : "answered", answer)));
        return out;
      }
      case "run.queued": {
        out.push(this.put({ id: `${this.runId}:queued`, kind: "notice", level: "info", text: this.mask(str(event.message) ?? "Queued behind another turn."), at }));
        return out;
      }
      case "replay.truncated": {
        out.push(this.put({ id: `${this.runId}:truncated`, kind: "notice", level: "warning", text: "Some earlier progress of this turn is no longer available.", at }));
        return out;
      }
      case "run.completed":
      case "run.failed":
      case "run.cancelled":
      case "run.interrupted": {
        this.terminal = name === "run.completed" ? "completed" : name === "run.failed" ? "failed" : "cancelled";
        // The full reply when it wasn't streamed (a non-streaming provider, or only interim commentary came first).
        const output = text(event.output);
        if (output && !this.text.get(this.segment) && ![...this.text.values()].some((body) => body.trim() === output.trim())) this.text.set(this.segment, output);
        for (const segment of this.text.keys()) out.push(...this.closeSegment(segment, at));
        for (const tool of new Set(this.tools.values())) {
          if (tool.status === "running") out.push(this.put({ ...tool, status: this.terminal === "completed" ? "done" : "failed" }));
        }
        for (const pending of this.pending.values()) out.push(this.put(settle(pending.item, "cancelled")));
        this.pending.clear();
        const usage = event.usage && typeof event.usage === "object" ? event.usage as Record<string, unknown> : null;
        if (usage) {
          const n = (k: string) => (typeof usage[k] === "number" ? usage[k] as number : null);
          out.push(this.put({ id: `${this.runId}:usage`, kind: "usage", input: n("input_tokens"), output: n("output_tokens"), total: n("total_tokens"), at }));
        }
        if (name === "run.failed") out.push(this.put({ id: `${this.runId}:error`, kind: "error", text: this.mask(str(event.error) ?? str(event.turn_exit_reason) ?? "The turn failed."), at }));
        return out;
      }
      default: {
        if (QUIET_EVENTS.has(name)) return out;
        // The end of a prompt this client only knew as an unknown card.
        const settledId = /\.(settled|resolved|cancelled|expired)$/.test(name) ? str(event.prompt_id) ?? str(event.request_id) : null;
        const pending = settledId ? this.pending.get(settledId) : undefined;
        if (settledId && pending) {
          this.pending.delete(settledId);
          out.push(this.put(settle(pending.item, this.answered.has(settledId) ? "answered" : "expired")));
          return out;
        }
        if (settledId && this.requests.has(settledId)) return out;
      }
    }
    // Anything else, including a known name missing the fields it needs: the fallback card.
    const waits = /\.(request|prompt)$/.test(name);
    const requestId = waits ? str(event.prompt_id) ?? str(event.request_id) : null;
    const item: HermesItem = {
      id: `${this.runId}:u:${typeof event.seq === "number" ? event.seq : `${name}:${at}`}`, kind: "unknown", eventType: name.slice(0, 80),
      summary: summarize(event, this.mask), needsResponse: waits, requestId, status: waits ? "pending" : undefined, at,
    };
    if (waits && requestId) { this.pending.set(requestId, { requestId, kind: "approval", generation: Number(event.execution_generation ?? 0), item }); this.requests.add(requestId); }
    out.push(this.put(item));
    return out;
  }

  /** Notes an answer before it is sent, so a settle event that beats the HTTP reply reads as answered. */
  noteAnswer(requestId: string, answer: string | null) {
    if (answer === null) this.answered.delete(requestId); else this.answered.set(requestId, answer);
  }

  /** Records the user's answer and settles the row at once (the gateway's settle event may lag). */
  resolve(requestId: string, answer: string): Update | null {
    const pending = this.pending.get(requestId);
    if (!pending) return null;
    this.pending.delete(requestId);
    this.answered.set(requestId, answer);
    return this.put(settle(pending.item, "answered", answer));
  }

  /** The gateway no longer accepts an answer (timed out, or answered elsewhere). */
  expire(requestId: string): Update | null {
    const pending = this.pending.get(requestId);
    if (!pending) return null;
    this.pending.delete(requestId);
    return this.put(settle(pending.item, "expired"));
  }

  /** Marks a pending row dismissed locally (an unknown prompt the user chose to ignore). */
  dismiss(requestId: string): Update | null {
    const pending = this.pending.get(requestId);
    if (!pending) return null;
    this.pending.delete(requestId);
    return this.put(settle(pending.item, "cancelled"));
  }

  /** Every row this run has produced so far, in creation order. */
  snapshot(): HermesItem[] {
    return [...this.items.values()];
  }
}

export function settle(item: HermesItem, status: "answered" | "expired" | "cancelled", answer?: string): HermesItem {
  if (item.kind === "approval") return { ...item, status, answer: status === "answered" && HERMES_APPROVAL_CHOICES.includes(answer as HermesApprovalChoice) ? answer as HermesApprovalChoice : item.answer ?? null };
  if (item.kind === "clarify") return { ...item, status, answer: status === "answered" ? answer ?? null : item.answer ?? null };
  if (item.kind === "secret" || item.kind === "unknown") return { ...item, status };
  return item;
}
