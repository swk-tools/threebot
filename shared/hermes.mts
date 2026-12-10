// The Threebot-side model of a connected Hermes gateway, shared by server/hermes/* and web/src/hermes/*.
// The server translates Hermes' wire protocol into these shapes, so the browser never sees a raw
// Hermes frame, a gateway URL's secret or an API key.

export type HermesLink = "connecting" | "online" | "offline" | "unauthorized" | "disabled";
export type HermesActivity = "idle" | "working" | "waiting";

/** One connected `hermes gateway` (or one profile's gateway), shown as a Bot in the sidebar. */
export type HermesBot = {
  id: string;
  name: string;
  color: string;
  shape: string;
  section: string | null;
  link: HermesLink;
  activity: HermesActivity;
  /** Requests (approvals, questions, unknown prompts) still waiting on the user, across sessions. */
  waiting: number;
  model: string | null;
  models: string[];
  version: string | null;
  profile: string | null;
  lastError: string | null;
  /** What this gateway answered it supports; absent means unknown and the UI hides that control. */
  features: { cron: boolean; models: boolean; commands: boolean };
  preview: { text: string; at: string | null; role: "user" | "assistant" } | null;
};

export type HermesSession = {
  id: string;
  title: string;
  updatedAt: string | null;
  activity: HermesActivity;
  waiting: number;
  preview: string | null;
};

export type HermesApprovalChoice = "once" | "session" | "always" | "deny";
export type HermesRequestStatus = "pending" | "answered" | "expired" | "cancelled";

type Base = { id: string; at: string | null };

/** A row in a Hermes chat, in order. */
export type HermesItem =
  | (Base & { kind: "user"; text: string })
  | (Base & { kind: "assistant"; text: string; streaming?: boolean })
  | (Base & { kind: "reasoning"; text: string; streaming?: boolean })
  | (Base & { kind: "tool"; name: string; title: string; status: "running" | "done" | "failed"; detail?: string | null; progress?: string | null })
  | (Base & { kind: "subagent"; title: string; status: "running" | "done" | "failed"; progress?: string | null; detail?: string | null })
  | (Base & {
      kind: "approval"; requestId: string; command: string; description: string | null;
      choices: HermesApprovalChoice[]; status: HermesRequestStatus; answer?: HermesApprovalChoice | null;
    })
  | (Base & {
      kind: "clarify"; requestId: string; question: string; choices: string[]; allowText: boolean;
      status: HermesRequestStatus; answer?: string | null;
    })
  | (Base & { kind: "secret"; requestId: string; prompt: string; name: string | null; status: HermesRequestStatus })
  | (Base & { kind: "cron"; job: string; status: "started" | "done" | "failed"; text: string | null })
  | (Base & { kind: "notice"; level: "info" | "warning"; text: string })
  | (Base & { kind: "usage"; input: number | null; output: number | null; total: number | null })
  | (Base & { kind: "error"; text: string })
  | (Base & {
      /** Any Hermes event or prompt this client doesn't model. Never dropped silently. */
      kind: "unknown"; eventType: string; summary: string;
      /** A prompt that waits on the user: counts in Needs You until answered or gone. */
      needsResponse: boolean; requestId: string | null; status?: HermesRequestStatus;
    });

export type HermesItemKind = HermesItem["kind"];

/** What the browser receives on `/api/hermes/stream`. */
export type HermesStreamEvent =
  | { type: "hello" }
  | { type: "bots"; bots: HermesBot[] }
  | { type: "sessions"; botId: string; sessions: HermesSession[] }
  | { type: "item"; botId: string; sessionId: string; item: HermesItem }
  | { type: "delta"; botId: string; sessionId: string; itemId: string; kind: "assistant" | "reasoning"; text: string }
  | { type: "reset"; botId: string; sessionId: string };

/** A request the browser answers. `kind` matches the item it answers. */
export type HermesAnswer =
  | { kind: "approval"; choice: HermesApprovalChoice }
  | { kind: "clarify"; text: string }
  | { kind: "secret"; value: string | null }
  | { kind: "unknown"; dismiss: true };

export type HermesDiscovered = {
  key: string;
  name: string;
  profile: string | null;
  url: string;
  hasKey: boolean;
  running: boolean;
  added: boolean;
};

export const HERMES_APPROVAL_CHOICES: readonly HermesApprovalChoice[] = ["once", "session", "always", "deny"];

/** True for a row that still waits on the user. */
export function hermesItemWaiting(item: HermesItem): boolean {
  if (item.kind === "approval" || item.kind === "clarify" || item.kind === "secret") return item.status === "pending";
  if (item.kind === "unknown") return item.needsResponse && (item.status ?? "pending") === "pending";
  return false;
}
