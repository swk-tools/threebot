// Settings → Permissions → "Allow without asking", enforced.
//
// A rule saved from an approval card ("Always") is one line, `<kind>: <target>`, and until now it
// only went into each Bot's managed AGENTS.md as prose: nothing answered a pending T3 request with
// it, so the same tool asked again next time (threebot#597). Harnesses that offer only Allow once /
// Deny, like Antigravity's MCP tools, have no native "always" to fall back on, so the gateway has to
// be the one that answers.
//
// This watcher follows T3's shell stream (shared with push, routine history and model failover).
// When a Bot's thread is waiting on an approval, it reads that one thread, and answers the request
// with T3's own `runtime-request.respond` when — and only when — the line the card would have saved
// for it is exactly one of the saved rules. Everything else is left asking:
//
// - an "always ask" rule for the same line wins over any allow rule;
// - a rule that isn't a structured `<kind>: <target>` line (the prose rules Settings has always
//   accepted) is guidance for the Bot's instructions and matches nothing;
// - a request whose kind or target a card can't express (no prompt, a target too long to store, a
//   credential in it) is never matched, and neither is a saved rule that holds one;
// - only approvals are answered: questions, secret cards, links and moves stay with the person;
// - only threads a Bot owns are considered, and nothing is answered while Settings → Permissions →
//   Approvals is "Full access", where the rules are already inactive.
//
// "Never" rules are not acted on: auto-declining a Bot's work is a different promise to make, and
// the card's own Deny stays the person's decision.
import { randomUUID } from "node:crypto";
import type { AuditInput } from "./db.mts";
import {
  approvalTarget, commandTexts, decideApprovalRule, isApprovalRequestKind, readRules, withCommandText,
  type ApprovalTextItem, type CommandTextItem,
} from "../shared/approval-rules.mts";
import { isProjectEnrichmentSnapshot, type SharedT3Streams, type StreamHandleLike } from "./t3-observations.mts";
import { createThrottledLog, isTransientT3Error } from "./t3-transient.mts";

type Bot = { slug: string; projectId?: string | null; mainThreadId?: string | null; adopted?: boolean };

/** A thread from T3's shell, as far as this file reads it. */
export type ShellThread = {
  id: string;
  projectId?: string | null;
  archivedAt?: string | null;
  pendingRuntimeRequest?: unknown;
  pendingRuntimeRequests?: unknown;
  lineage?: { rootThreadId?: string | null; parentThreadId?: string | null } | null;
};
type ShellEvent = { kind?: string; snapshot?: { threads?: ShellThread[] | null } | null; thread?: ShellThread; threadId?: string; location?: string; resolvedRepositoryIdentityRoots?: unknown };

/** T3's thread projection, as far as an approval is read out of it. */
type PendingRequest = { id?: unknown; kind?: unknown; status?: unknown; responseCapability?: { type?: unknown } | null };
type ProjectionItem = CommandTextItem & ApprovalTextItem & { requestId?: unknown; status?: unknown };
type Projection = { turnItems?: (ProjectionItem | null | undefined)[] | null; visibleTurnItems?: ({ item?: ProjectionItem | null } | null | undefined)[] | null; runtimeRequests?: PendingRequest[] | null };

type Rpc = { call: (tag: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> };

const ACTIVE_CARD = new Set(["waiting", "pending", "running"]);

/** How many requests a thread's answer is remembered for, so one is never answered twice. */
const REMEMBERED = 200;

/** A shell thread waiting on an approval, by the request kinds T3 says it is waiting on. */
export function awaitsApproval(thread: ShellThread): boolean {
  if (thread.archivedAt) return false;
  const one = thread.pendingRuntimeRequest;
  if (isApprovalPending(one)) return true;
  const many = thread.pendingRuntimeRequests;
  return Array.isArray(many) && many.some(isApprovalPending);
}

function isApprovalPending(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const request = value as PendingRequest;
  if (request.status !== undefined && request.status !== "pending") return false;
  // A T3 that names no kind is worth a look: the projection is what decides whether it is an approval.
  return request.kind === undefined || request.kind === null || request.kind === "" || isApprovalRequestKind(request.kind);
}

/** The Bot a thread belongs to: its own chat, anything in its project, or what descends from its chat. */
export function botThreadOwner(bots: readonly Bot[], thread: ShellThread): Bot | null {
  const own = bots.find((bot) => bot.mainThreadId && bot.mainThreadId === thread.id);
  if (own) return own;
  // An adopted Bot shares its project with the person's own threads, so only its chat and descendants are its own.
  const project = bots.find((bot) => !bot.adopted && !!bot.projectId && bot.projectId === thread.projectId);
  if (project) return project;
  return bots.find((bot) => !!bot.mainThreadId
    && (thread.lineage?.rootThreadId === bot.mainThreadId || thread.lineage?.parentThreadId === bot.mainThreadId)) ?? null;
}

export function createAutoApprover({
  streams,
  rpc,
  bots,
  settings,
  audit,
  maskText = (text) => text,
  log = console.error,
  now = () => new Date(),
  retryMs = 1_000,
  maxRetryMs = 30_000,
}: {
  streams: Pick<SharedT3Streams, "subscribeShell">;
  rpc: () => Promise<Rpc>;
  bots: () => Promise<readonly Bot[]>;
  settings: () => Promise<{ autoReview?: boolean; rules?: unknown }>;
  audit?: (entry: AuditInput) => void;
  maskText?: (text: string) => string;
  log?: (line: string) => void;
  now?: () => Date;
  retryMs?: number;
  maxRetryMs?: number;
}) {
  const previous = new Map<string, ShellThread>();
  const answered = new Set<string>();
  const quiet = createThrottledLog(log, { now: () => now().getTime() });
  const queues = new Map<string, Promise<void>>();
  let failures = 0;
  let stopped = false;
  let shell: StreamHandleLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  let started: Promise<void> | null = null;

  function inOrder(threadId: string, work: () => Promise<void>): Promise<void> {
    const run = (queues.get(threadId) ?? Promise.resolve()).then(work).catch((error) => {
      if (isTransientT3Error(error)) quiet.warn("work", `auto-approve: T3 unreachable: ${(error as Error).message}`);
      else log(`auto-approve: ${(error as Error).message}`);
    });
    queues.set(threadId, run);
    void run.finally(() => { if (queues.get(threadId) === run) queues.delete(threadId); });
    return run;
  }

  /** Answers the pending approvals of one thread that a saved rule exactly matches. */
  async function handle(thread: ShellThread) {
    if (thread.archivedAt) return;
    const config = await settings();
    // Rules are only in force while the reviewer runs: with Full access nothing asks in the first place.
    if (config.autoReview === false) return;
    const rules = readRules(config.rules);
    // Nothing saved that could answer anything: don't read a thread for it.
    if (!rules.allowWithoutAsking.length) return;
    const owner = botThreadOwner(await bots(), thread);
    if (!owner) return;
    const client = await rpc();
    const projection = (await client.call("orchestration.getThreadProjection", { threadId: thread.id }, 20_000)
      .catch((error) => { if (isTransientT3Error(error)) throw error; return null; })) as Projection | null;
    if (!projection) return;
    const items = (projection.turnItems ?? projection.visibleTurnItems ?? [])
      .map((row) => (row as { item?: ProjectionItem | null })?.item ?? (row as ProjectionItem | null))
      .filter((item): item is ProjectionItem => !!item);
    const commands = commandTexts(items);
    for (const request of projection.runtimeRequests ?? []) {
      if (request.status !== "pending" || !isApprovalRequestKind(request.kind)) continue;
      // A request T3 can't resume can't be answered either.
      if (request.responseCapability?.type === "not_resumable") continue;
      if (typeof request.id !== "string" || !request.id) continue;
      const key = `${thread.id}:${request.id}`;
      if (answered.has(key)) continue;
      const card = items.find((item) => item.requestId === request.id && item.type === "approval_request" && (!item.status || ACTIVE_CARD.has(String(item.status))));
      // No card means no prompt to match, so there is nothing to be exact about.
      if (!card) continue;
      const decision = decideApprovalRule({
        requestKind: card.requestKind ?? request.kind,
        target: approvalTarget(withCommandText(card, commands)),
        allowWithoutAsking: rules.allowWithoutAsking,
        alwaysAsk: rules.alwaysAsk,
      });
      if (!decision) continue;
      let accepted = true;
      try {
        await client.call("orchestration.dispatchCommand", {
          commandId: randomUUID(),
          type: "runtime-request.respond",
          threadId: thread.id,
          requestId: request.id,
          decision: "accept",
        }, 20_000);
      } catch (error) {
        // T3 unreachable: nothing was answered, so the next event tries again.
        if (isTransientT3Error(error)) throw error;
        // A refusal is final for this request: remember it rather than asking T3 again on every event.
        accepted = false;
        log(`auto-approve: T3 didn't take the answer for ${request.id}: ${(error as Error).message}`);
      }
      answered.add(key);
      while (answered.size > REMEMBERED) {
        const oldest = answered.values().next().value;
        if (oldest === undefined) break;
        answered.delete(oldest);
      }
      if (!accepted) continue;
      const detail = { requestKind: card.requestKind ?? request.kind, requestId: request.id, rule: decision.rule };
      try { audit?.({ botSlug: owner.slug, action: "approval.auto", target: maskText(decision.rule), status: "ok", threadId: thread.id, details: detail }); }
      catch (error) { log(`auto-approve: couldn't record the audit entry: ${(error as Error).message}`); }
      log(`auto-approve: ${owner.slug} ${thread.id} matched "${decision.rule}"`);
    }
  }

  /** Queues a thread's approvals behind whatever this watcher is already doing for it. */
  function handleSoon(thread: ShellThread): Promise<void> {
    if (!awaitsApproval(thread)) return Promise.resolve();
    return inOrder(thread.id, async () => {
      try { await handle(previous.get(thread.id) ?? thread); quiet.recover(`handle:${thread.id}`); }
      catch (error) {
        if (stopped || !isTransientT3Error(error)) throw error;
        // T3 is restarting: the reconnect's snapshot brings the request back and it is tried again then.
        quiet.warn(`handle:${thread.id}`, `auto-approve: T3 unreachable while reading ${thread.id} (${(error as Error).message})`);
      }
    });
  }

  function onShell(event: ShellEvent) {
    if (isProjectEnrichmentSnapshot(event)) return;
    if (event.kind === "snapshot") {
      previous.clear();
      for (const thread of event.snapshot?.threads ?? []) {
        if (typeof thread?.id !== "string" || !thread.id) continue;
        previous.set(thread.id, thread);
        // Still waiting while the gateway was away (a restart or a reconnect): answer it now.
        void handleSoon(thread);
      }
      return;
    }
    if (event.kind === "thread.removed" && typeof event.threadId === "string") { previous.delete(event.threadId); return; }
    if (event.kind !== "thread.updated" || !event.thread || typeof event.thread.id !== "string") return;
    const next = event.thread;
    previous.set(next.id, next);
    if (event.location === "archive" || next.archivedAt) return;
    void handleSoon(next);
  }

  async function run() {
    while (!stopped) {
      let delivered = false;
      const arrived = () => {
        if (delivered) return;
        delivered = true;
        quiet.recover("streams", `auto-approve: T3 streams back${failures ? ` after ${failures} failed reconnect${failures === 1 ? "" : "s"}` : ""}`);
        failures = 0;
      };
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          const fail = (error: unknown) => { if (!settled) { settled = true; reject(error); } };
          shell = streams.subscribeShell((event: unknown) => { arrived(); onShell(event as ShellEvent); });
          if (shell) shell.done.then(done, fail);
        });
      } catch (error) {
        if (!stopped) quiet.warn("streams", `auto-approve: T3 stream ended: ${(error as Error).message}`);
      } finally {
        try { shell?.cancel(); } catch {}
        shell = null;
      }
      if (stopped) break;
      if (!delivered) failures += 1;
      // A T3 restart takes 5–15 s: the first retries stay quick, then a longer outage backs off.
      const delay = failures <= 3 ? retryMs : Math.min(maxRetryMs, retryMs * 2 ** (failures - 3));
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(() => { timer = null; wake = null; resolve(); }, delay);
        timer.unref?.();
      });
    }
  }

  return {
    start() {
      if (!started) started = run();
      return started;
    },
    stop() {
      stopped = true;
      try { shell?.cancel(); } catch {}
      if (timer) { clearTimeout(timer); timer = null; }
      wake?.();
      wake = null;
    },
    /** For tests: the work queued for one thread. */
    idle(threadId: string) { return queues.get(threadId) ?? Promise.resolve(); },
  };
}

export type AutoApprover = ReturnType<typeof createAutoApprover>;
