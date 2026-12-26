// What crosses the extension's modules. Each module owns its implementation.
import type { BrowserErrorCode, LeaseControl, LeaseSnapshot, LeaseTab, UrlPolicy } from "../../../shared/browser-protocol.mts";
import type { ActionKind } from "./consequential.mts";

export type Bot = { slug: string; instance: string; name: string };

/**
 * The only error that crosses modules. Any code but `ambiguous_outcome` promises that no input reached the page,
 * which is what lets the gateway keep the Bot's permission to act.
 */
export class Refusal extends Error {
  readonly code: BrowserErrorCode;
  constructor(code: BrowserErrorCode, message = "") {
    super(message || code);
    this.code = code;
  }
}

/** chrome.storage.local: outlives the browser. */
export type LocalState = {
  pairing: { address: string; deviceId: string; token: string } | null;
  /** Why it can't connect until the person acts; survives a restart so nothing retries on its own. */
  halted: "unpaired" | "revoked" | "outdated" | "replaced" | null;
  /** The version the gateway refused: another one tries again. */
  haltedVersion?: string;
  /** Bots the person let open groups here. Emptied on pairing and on unpairing. */
  bots: Bot[];
};

/** chrome.storage.session: gone when the browser closes, so an old group is never adopted by mistake. */
export type LeaseRecord = {
  leaseId: string; bot: Bot; epoch: number; control: LeaseControl; tabGroupId: number;
  /** Last reported list, at most MAX_LEASE_TABS. */
  tabs: LeaseTab[];
  /** Tabs the Bot opened, or that those opened. Only these are closed; the person's own are taken out of the group. */
  ownTabs: number[];
};

export type Question =
  | { type: "bot"; host: string }
  | { type: "action"; kind: ActionKind; label: string; host: string }
  | { type: "dialog"; text: string; host: string };
export type AskedQuestion = Question & { id: string; bot: Bot; leaseId: string; expiresAt: number };

/** What a command may do while it runs. */
export type Run = {
  /** Throws human_in_control, lease_ended or stale_epoch, and once the deadline has passed. Right before each input. */
  guard(): void;
  /** Null until the gateway sends it on this connection: with null, nothing runs. */
  policy(): UrlPolicy;
  /** Resolves only on yes; otherwise throws refused_by_user or confirmation_timeout. Restarts the deadline. */
  ask(question: Question): Promise<void>;
};
