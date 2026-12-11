// Reverting a conversation to before one of your messages, the way T3 Code does it.
// T3 records a checkpoint after every run (appRunOrdinal = run ordinal; the thread start is 0).
// Reverting the message that started run N rolls the thread back to checkpoint N - 1 with
// `checkpoint.rollback`: runs after it become `rolled_back` and leave the conversation, and the
// workspace files go back too only when the user asks for it.
import { checkpointReverted, runtimeWork, type Checkpoint } from "./runtimeApi";
import { t3, uuid } from "./t3";
import type { Run } from "./types";

/** The run states T3's rollback marks `rolled_back` (CheckpointRollbackService). */
const UNDONE_RUN_STATES = new Set(["completed", "interrupted", "failed", "cancelled"]);

export type RevertTarget = {
  /** The checkpoint the thread goes back to: the one recorded just before this message's run. */
  checkpoint: Checkpoint;
  /** Turns the revert undoes, this message's own included. */
  turns: number;
  /** The newest ready checkpoint, the far end of the files the revert could restore. */
  latestTurn: number;
};

export type RevertGuard = {
  working: boolean;
  offline: boolean;
  /** A read-only view: an archived Bot or a saved copy painted before the live thread. */
  readOnly: boolean;
  /** T3 is waiting on an approval or answer in this thread. */
  waiting: boolean;
  /** A thread on another machine: its checkpoints aren't read here. */
  remote: boolean;
  /** The conversation's provider says it can't roll back (Antigravity, Cursor, Grok in T3 Code). */
  unsupported: boolean;
};

/** Whether this conversation can be reverted at all right now. */
export function canRevertConversation(guard: RevertGuard): boolean {
  return !guard.working && !guard.offline && !guard.readOnly && !guard.waiting && !guard.remote && !guard.unsupported;
}

/**
 * Where reverting this user message goes, or null when it can't be reverted: no run, a steer into a
 * run another message started, or no ready checkpoint before it (a workspace that isn't a Git repo,
 * or an older T3 that doesn't record the run ordinal).
 */
export function revertTarget(
  message: { runId: string | null; messageId?: string },
  runs: Record<string, Run> | readonly Run[],
  checkpoints: readonly Checkpoint[],
): RevertTarget | null {
  if (!message.runId) return null;
  const list: readonly Run[] = Array.isArray(runs) ? runs : Object.values(runs);
  const run = list.find((candidate) => candidate.id === message.runId);
  if (!run || !UNDONE_RUN_STATES.has(run.status)) return null;
  // A steer joins the run an earlier message started; reverting it would also undo that message.
  if (run.userMessageId && message.messageId && run.userMessageId !== message.messageId) return null;
  const turn = run.ordinal - 1;
  if (!Number.isInteger(turn) || turn < 0) return null;
  const checkpoint = checkpoints.findLast((candidate) => candidate.turn === turn && candidate.status === "ready");
  if (!checkpoint) return null;
  const turns = list.filter((candidate) => candidate.ordinal > turn && UNDONE_RUN_STATES.has(candidate.status)).length;
  if (turns === 0) return null;
  const latestTurn = checkpoints.reduce(
    (latest, candidate) => (candidate.status === "ready" && candidate.turn !== null && candidate.turn > latest ? candidate.turn : latest),
    turn,
  );
  return { checkpoint, turns, latestTurn };
}

/** Rolled-back turns stay in T3's history but are no longer part of the conversation. */
export function withoutRolledBack<T extends { runId: string | null }>(items: T[], runs: Record<string, Run> | undefined): T[] {
  if (!runs) return items;
  const hidden = new Set(Object.values(runs).flatMap((run) => (run.status === "rolled_back" ? [run.id] : [])));
  return hidden.size ? items.filter((item) => !item.runId || !hidden.has(item.runId)) : items;
}

export class RevertError extends Error {
  constructor(message: string, readonly reason: "failed" | "timeout" | "rejected") {
    super(message);
  }
}

/**
 * Asks T3 to roll the thread back to `checkpoint` and resolves once the later turns are rolled back.
 * T3 accepts the command first and runs the rollback after, so success and failure both arrive on
 * the thread: every later run turns `rolled_back`, or `rollbackFailure` names this command.
 */
export async function rollbackConversation(
  threadId: string,
  checkpoint: Checkpoint,
  restoreFiles: boolean,
  { timeoutMs = 90_000 }: { timeoutMs?: number } = {},
): Promise<void> {
  const commandId = uuid();
  const source = runtimeWork(threadId);
  let accepted = false;
  let settle: { resolve: () => void; reject: (error: RevertError) => void } | null = null;
  const outcome = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
  outcome.catch(() => {}); // Awaited below; never an unhandled rejection if dispatch throws first.
  const check = () => {
    const state = source.getSnapshot();
    if (state.rollbackFailure?.requestId === commandId)
      settle?.reject(new RevertError(state.rollbackFailure.message, "failed"));
    else if (accepted && checkpointReverted(state, checkpoint)) settle?.resolve();
  };
  const unsubscribe = source.subscribe(check);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    try {
      await t3.dispatch(
        { type: "checkpoint.rollback", threadId, commandId, scopeId: checkpoint.scopeId, checkpointId: checkpoint.id, restoreFiles },
        { timeoutMs: 30_000 },
      );
    } catch (error) {
      throw new RevertError(error instanceof Error ? error.message : String(error), "rejected");
    }
    accepted = true;
    // The stream stays authoritative; a direct read also catches events sent before the ACK.
    await source.refresh().catch(() => {});
    check();
    timer = setTimeout(() => settle?.reject(new RevertError("", "timeout")), timeoutMs);
    await outcome;
  } finally {
    if (timer) clearTimeout(timer);
    unsubscribe();
  }
}
