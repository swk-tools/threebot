/**
 * Coalesces high-frequency streaming turn-item deltas into at most one state commit
 * per animation frame, with a timer fallback for hidden tabs and a synchronous flush
 * barrier so snapshots, run transitions, and requests never reorder ahead of deltas.
 */

export type TurnItemBatchEntry<T> = [threadId: string, items: Map<string, T>];

export type TurnItemBatcherOptions<T> = {
  /** Invoked once per frame (or on synchronous flush) with all coalesced thread updates. */
  onFlush: (batch: TurnItemBatchEntry<T>[]) => void;
  /** Fallback flush delay when requestAnimationFrame does not fire (e.g. hidden tab). */
  fallbackMs?: number;
};

export type TurnItemBatcher<T> = {
  /** Queue an update for `(threadId, id)`. Later updates in the same frame overwrite earlier ones. */
  queue: (threadId: string, id: string, item: T) => void;
  /** Flush all queued updates immediately and cancel any pending frame or timer. */
  flush: () => void;
  /** Number of pending `(threadId, id)` items awaiting flush. */
  pendingCount: () => number;
  /** Cancel any pending frame or timer and discard queued updates without flushing. */
  clear: () => void;
};

export const DEFAULT_TURN_ITEM_FLUSH_FALLBACK_MS = 100;

export function createTurnItemBatcher<T>({
  onFlush,
  fallbackMs = DEFAULT_TURN_ITEM_FLUSH_FALLBACK_MS,
}: TurnItemBatcherOptions<T>): TurnItemBatcher<T> {
  const pending = new Map<string, Map<string, T>>();
  let scheduled: { frame: number | null; timer: ReturnType<typeof setTimeout> } | null = null;

  const cancelScheduled = () => {
    if (!scheduled) return;
    if (scheduled.frame !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(scheduled.frame);
    }
    clearTimeout(scheduled.timer);
    scheduled = null;
  };

  const flush = () => {
    cancelScheduled();
    if (!pending.size) return;
    const batch: TurnItemBatchEntry<T>[] = [...pending];
    pending.clear();
    onFlush(batch);
  };

  const queue = (threadId: string, id: string, item: T) => {
    let items = pending.get(threadId);
    if (!items) pending.set(threadId, (items = new Map()));
    items.set(id, item);
    if (scheduled) return;
    const frame = typeof globalThis.requestAnimationFrame === "function"
      ? globalThis.requestAnimationFrame(() => flush())
      : null;
    scheduled = { frame, timer: setTimeout(() => flush(), fallbackMs) };
  };

  const pendingCount = () => {
    let total = 0;
    for (const items of pending.values()) total += items.size;
    return total;
  };

  const clear = () => {
    cancelScheduled();
    pending.clear();
  };

  return { queue, flush, pendingCount, clear };
}
