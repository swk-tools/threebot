// One question for the person at a time, in order. No answer, nowhere to ask or a lost connection mean no.
import { CONFIRM_MS } from "../../../shared/browser-protocol.mts";
import type { AskedQuestion, Bot, Question } from "./types.mts";

/** `cancelled`: nobody answered because nothing could: no surface, a lost connection, a change of control. */
export type Answer = "yes" | "no" | "timeout" | "cancelled";
/** Where a question shows: the side panel. Null shows nothing. */
export type Surface = (question: AskedQuestion | null) => void;

export function createQuestions({ timeoutMs = CONFIRM_MS, now = Date.now }: { timeoutMs?: number; now?: () => number } = {}) {
  type Entry = { question: AskedQuestion; settle: (answer: Answer) => void };
  const queue: Entry[] = [];
  let surface: Surface | null = null;
  let shown: string | null = null;
  let seq = 0;

  function show() {
    const next = queue[0]?.question ?? null;
    if ((next?.id ?? null) === shown) return;
    shown = next?.id ?? null;
    surface?.(next);
  }

  return {
    setSurface(to: Surface | null) {
      surface = to;
      shown = null;
      if (to) return show();
      for (const entry of [...queue]) entry.settle("cancelled");
    },
    ask(question: Question, bot: Bot, leaseId: string): Promise<Answer> {
      if (!surface) return Promise.resolve("cancelled");
      return new Promise((resolve) => {
        const asked: AskedQuestion = { ...question, id: `q${++seq}`, bot, leaseId, expiresAt: now() + timeoutMs };
        const entry: Entry = {
          question: asked,
          settle(answer) {
            const at = queue.indexOf(entry);
            if (at < 0) return;
            queue.splice(at, 1);
            clearTimeout(timer);
            show();
            resolve(answer);
          },
        };
        const timer = setTimeout(() => entry.settle("timeout"), timeoutMs);
        queue.push(entry);
        show();
      });
    },
    /** Only the question on screen can be answered. */
    answer(id: string, yes: boolean) {
      if (queue[0]?.question.id === id) queue[0].settle(yes ? "yes" : "no");
    },
    cancel(leaseId?: string) {
      for (const entry of [...queue].reverse()) if (leaseId === undefined || entry.question.leaseId === leaseId) entry.settle("cancelled");
    },
    current: (): AskedQuestion | null => queue[0]?.question ?? null,
  };
}
export type Questions = ReturnType<typeof createQuestions>;
