// Owner locks (`<!-- yours -->`) and external-taint gating for Bot memory (`MEMORY.md`, shared
// memory, and topic notes).
//
// 1. Owner locks: lines marked `<!-- yours -->` belong to the user. Automated/bot writes cannot
//    delete, edit, or strip the marker from them; callers can either reject tampering with a clear
//    error + diff, or cleanly re-inject the original locked lines.
// 2. External-taint queue: facts derived from untrusted external inputs (web pages, emails,
//    external files, webhooks, MCP outputs) are held in `PendingMemoryStore` until the user
//    explicitly clicks Keep or Discard in the "Keep it?" banner.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { MEMORY_LIMITS, normalizeText, type MemoryScope } from "../shared/memory-snapshot.mts";
import { memoryFilePath, memoryTextError, revisionOf, saveMemoryFile, writeTextAtomic } from "./memory.mts";
import { createRouter, type RouteContext, type SendFn } from "./routes/router.mts";

export const OWNER_LOCK_MARKER = "<!-- yours -->";
const OWNER_LOCK_RE = /<!--\s*yours\s*-->/i;
const OWNER_LOCK_STRIP_RE = /\s*<!--\s*yours\s*-->\s*/gi;

export const EXTERNAL_TAINT_SOURCES = ["web", "email", "external-file", "webhook", "mcp"] as const;
export type TaintSource = (typeof EXTERNAL_TAINT_SOURCES)[number];
export type MemoryOrigin = TaintSource | "user" | "local";

const TAINT_SOURCE_SET = new Set<string>(EXTERNAL_TAINT_SOURCES);
const BOT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NOTE_NAME_RE = /^[\p{L}\p{N}_ -]+\.md$/u;
const PROPOSAL_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const MAX_FACT_CHARS = 2_000;
const MAX_LABEL_CHARS = 200;
const MAX_EXCERPT_CHARS = 400;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PENDING = 200;

export type OwnerLockedLine = {
  /** Zero-based line index in the normalized document. */
  index: number;
  /** One-based line number for human-readable errors and diffs. */
  lineNumber: number;
  /** Original line text (trailing whitespace trimmed). */
  line: string;
  /** Line content with the `<!-- yours -->` marker stripped, for detecting marker-stripping edits. */
  stripped: string;
};

export type OwnerLockViolationKind = "deleted" | "modified" | "marker-removed";

export type OwnerLockViolation = {
  kind: OwnerLockViolationKind;
  lineNumber: number;
  previousIndex: number;
  previousLine: string;
  nextIndex: number | null;
  nextLine: string | null;
};

export type EnforceOwnerLocksMode = "reject" | "reinject";

export type EnforceOwnerLocksOptions = {
  /** `"reject"` (default) refuses tampering with an error + diff; `"reinject"` restores locked lines. */
  mode?: EnforceOwnerLocksMode;
  /** `"bot"` (default) enforces owner locks; `"user"` lets the owner edit or delete their own locks. */
  actor?: "bot" | "user";
};

export type EnforceOwnerLocksResult =
  | {
      ok: true;
      mode: EnforceOwnerLocksMode;
      content: string;
      violations: OwnerLockViolation[];
      reinjected: string[];
      diff: string;
    }
  | {
      ok: false;
      mode: "reject";
      content: string;
      violations: OwnerLockViolation[];
      reinjected: [];
      diff: string;
      error: string;
    };

export class OwnerLockViolationError extends Error {
  status: number;
  code: string;
  violations: OwnerLockViolation[];
  diff: string;

  constructor(message: string, violations: OwnerLockViolation[], diff: string) {
    super(message);
    this.name = "OwnerLockViolationError";
    this.status = 409;
    this.code = "owner_lock_violation";
    this.violations = violations;
    this.diff = diff;
  }
}

function httpError(status: number, message: string, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/** True when a line carries an owner lock (`<!-- yours -->`). */
export function isOwnerLockedLine(line: string): boolean {
  return OWNER_LOCK_RE.test(line);
}

/** Strip the `<!-- yours -->` marker from a line and normalize surrounding whitespace. */
export function stripOwnerLockMarker(line: string): string {
  return line.replace(OWNER_LOCK_STRIP_RE, " ").replace(/\s+/g, " ").trim();
}

/** Extract every owner-locked line in a memory file or topic note. */
export function extractOwnerLockedLines(content: string): OwnerLockedLine[] {
  const lines = normalizeText(content).split("\n");
  const locked: OwnerLockedLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trimEnd();
    if (!isOwnerLockedLine(trimmed)) continue;
    locked.push({
      index: i,
      lineNumber: i + 1,
      line: trimmed,
      stripped: stripOwnerLockMarker(trimmed),
    });
  }
  return locked;
}

function formatOwnerLockDiff(violations: OwnerLockViolation[]): string {
  if (violations.length === 0) return "";
  return violations
    .map((v) => {
      const header = `@@ line ${v.lineNumber} (${v.kind}) @@`;
      if (v.nextLine === null) return `${header}\n- ${v.previousLine}`;
      return `${header}\n- ${v.previousLine}\n+ ${v.nextLine}`;
    })
    .join("\n");
}

function formatViolationError(violations: OwnerLockViolation[]): string {
  const count = violations.length;
  const noun = count === 1 ? "owner-locked line" : "owner-locked lines";
  const detail = violations
    .slice(0, 3)
    .map((v) => `line ${v.lineNumber} (${v.kind})`)
    .join(", ");
  const more = count > 3 ? ` and ${count - 3} more` : "";
  return `Bot write cannot modify or delete ${count} ${noun} (${OWNER_LOCK_MARKER}): ${detail}${more}.`;
}

function significantTokens(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu);
  return new Set(matches ?? []);
}

function tokenSimilarity(a: string, b: string): number {
  const ta = significantTokens(a);
  const tb = significantTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared++;
  return shared / Math.max(ta.size, tb.size);
}

/**
 * Protect `<!-- yours -->` owner-locked lines across bot writes to `MEMORY.md` and topic notes.
 *
 * - Exact copies of every owner-locked line from `previousContent` must remain present (counting
 *   duplicates accurately). Non-locked lines may freely be added, edited, or reordered.
 * - In `"reject"` mode (default), any deletion, modification, or marker removal returns
 *   `{ ok: false, error, diff, violations }` without accepting `nextContent`.
 * - In `"reinject"` mode, tampered lines are reverted in place and deleted locked lines are
 *   re-injected near their original positions while preserving the bot's other non-locked edits.
 */
export function enforceOwnerLocks(
  previousContent: string,
  nextContent: string,
  options: EnforceOwnerLocksOptions = {},
): EnforceOwnerLocksResult {
  const mode: EnforceOwnerLocksMode = options.mode ?? "reject";
  const actor = options.actor ?? "bot";
  const prevNormalized = normalizeText(previousContent);
  const nextNormalized = normalizeText(nextContent);

  if (actor === "user") {
    return { ok: true, mode, content: nextNormalized, violations: [], reinjected: [], diff: "" };
  }

  const locked = extractOwnerLockedLines(prevNormalized);
  if (locked.length === 0) {
    return { ok: true, mode, content: nextNormalized, violations: [], reinjected: [], diff: "" };
  }

  const prevTrimmedSet = new Set(prevNormalized.split("\n").map((line) => line.trimEnd()));
  const nextLines = nextNormalized.split("\n");
  const nextTrimmed = nextLines.map((line) => line.trimEnd());
  // Pass 1: Reserve exact matches first (preferring same index when duplicate copies exist).
  const matchedNextIndices = new Set<number>();
  let remainingLocks: OwnerLockedLine[] = [];

  for (const lock of locked) {
    if (lock.index < nextTrimmed.length && nextTrimmed[lock.index] === lock.line && !matchedNextIndices.has(lock.index)) {
      matchedNextIndices.add(lock.index);
      continue;
    }
    const found = nextTrimmed.findIndex((line, idx) => line === lock.line && !matchedNextIndices.has(idx));
    if (found >= 0) {
      matchedNextIndices.add(found);
      continue;
    }
    remainingLocks.push(lock);
  }

  if (remainingLocks.length === 0) {
    return { ok: true, mode, content: nextNormalized, violations: [], reinjected: [], diff: "" };
  }

  // Classify unmatched locked lines in priority passes so shifted lines never steal better matches.
  const claimedTampered = new Set<number>();
  const violations: OwnerLockViolation[] = [];

  // Pass 2: Marker-removed — the bot kept the exact line text but stripped `<!-- yours -->`.
  {
    const stillUnmatched: OwnerLockedLine[] = [];
    for (const lock of remainingLocks) {
      const strippedMatch = lock.stripped
        ? nextTrimmed.findIndex(
            (line, idx) =>
              !matchedNextIndices.has(idx) &&
              !claimedTampered.has(idx) &&
              !isOwnerLockedLine(line) &&
              stripOwnerLockMarker(line) === lock.stripped,
          )
        : -1;
      if (strippedMatch >= 0) {
        claimedTampered.add(strippedMatch);
        violations.push({
          kind: "marker-removed",
          lineNumber: lock.lineNumber,
          previousIndex: lock.index,
          previousLine: lock.line,
          nextIndex: strippedMatch,
          nextLine: nextTrimmed[strippedMatch]!,
        });
      } else {
        stillUnmatched.push(lock);
      }
    }
    remainingLocks = stillUnmatched;
  }

  // Pass 3: Edited lines that still carry `<!-- yours -->` — global best-pair matching so a
  // deleted earlier lock never steals a closer/higher-similarity match from a later lock.
  {
    const candidates: Array<{ lock: OwnerLockedLine; idx: number; score: number }> = [];
    for (const lock of remainingLocks) {
      for (let idx = 0; idx < nextTrimmed.length; idx++) {
        if (matchedNextIndices.has(idx) || claimedTampered.has(idx)) continue;
        const candidate = nextTrimmed[idx]!;
        if (!isOwnerLockedLine(candidate)) continue;
        const sim = tokenSimilarity(lock.stripped, stripOwnerLockMarker(candidate));
        const proximity = 1 / (1 + Math.abs(idx - lock.index));
        candidates.push({ lock, idx, score: sim * 10 + proximity });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const matchedLocks = new Set<OwnerLockedLine>();
    for (const pair of candidates) {
      if (matchedLocks.has(pair.lock) || claimedTampered.has(pair.idx)) continue;
      matchedLocks.add(pair.lock);
      claimedTampered.add(pair.idx);
      violations.push({
        kind: "modified",
        lineNumber: pair.lock.lineNumber,
        previousIndex: pair.lock.index,
        previousLine: pair.lock.line,
        nextIndex: pair.idx,
        nextLine: nextTrimmed[pair.idx]!,
      });
    }
    remainingLocks = remainingLocks.filter((lock) => !matchedLocks.has(lock));
  }

  // Pass 4: Edited lines where both the marker was stripped AND wording changed noticeably
  // (global best-pair matching requiring >= 0.5 token overlap so unrelated bot lines are never overwritten).
  {
    const candidates: Array<{ lock: OwnerLockedLine; idx: number; score: number }> = [];
    for (const lock of remainingLocks) {
      for (let idx = 0; idx < nextTrimmed.length; idx++) {
        if (matchedNextIndices.has(idx) || claimedTampered.has(idx)) continue;
        const candidate = nextTrimmed[idx]!;
        if (!candidate.trim() || prevTrimmedSet.has(candidate)) continue;
        const sim = tokenSimilarity(lock.stripped, candidate);
        if (sim >= 0.5) {
          const proximity = 1 / (1 + Math.abs(idx - lock.index));
          candidates.push({ lock, idx, score: sim * 10 + proximity });
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const matchedLocks = new Set<OwnerLockedLine>();
    for (const pair of candidates) {
      if (matchedLocks.has(pair.lock) || claimedTampered.has(pair.idx)) continue;
      matchedLocks.add(pair.lock);
      claimedTampered.add(pair.idx);
      violations.push({
        kind: "modified",
        lineNumber: pair.lock.lineNumber,
        previousIndex: pair.lock.index,
        previousLine: pair.lock.line,
        nextIndex: pair.idx,
        nextLine: nextTrimmed[pair.idx]!,
      });
    }
    remainingLocks = remainingLocks.filter((lock) => !matchedLocks.has(lock));
  }

  // Pass 5: Everything still unmatched was deleted.
  for (const lock of remainingLocks) {
    violations.push({
      kind: "deleted",
      lineNumber: lock.lineNumber,
      previousIndex: lock.index,
      previousLine: lock.line,
      nextIndex: null,
      nextLine: null,
    });
  }

  violations.sort((a, b) => a.previousIndex - b.previousIndex);

  const diff = formatOwnerLockDiff(violations);
  if (mode === "reject") {
    return {
      ok: false,
      mode: "reject",
      content: prevNormalized,
      violations,
      reinjected: [],
      diff,
      error: formatViolationError(violations),
    };
  }

  // Reinject mode: restore modified/marker-removed lines in place, then re-insert deleted ones.
  const hadTrailingNewline = nextNormalized.endsWith("\n");
  const working = hadTrailingNewline ? nextLines.slice(0, -1) : [...nextLines];
  // Treat an empty `nextContent` cleanly as 0 lines instead of [""] so re-injected lines don't gain a bogus blank line.
  if (working.length === 1 && working[0] === "" && nextNormalized === "") working.length = 0;

  const reinjected: string[] = [];
  const toInsert: OwnerLockViolation[] = [];

  for (const violation of violations) {
    if (violation.nextIndex !== null && violation.nextIndex < working.length) {
      working[violation.nextIndex] = violation.previousLine;
      reinjected.push(violation.previousLine);
    } else {
      toInsert.push(violation);
    }
  }

  // Insert deleted lines in ascending original index order so relative order is preserved.
  toInsert.sort((a, b) => a.previousIndex - b.previousIndex);
  for (const violation of toInsert) {
    const target = Math.max(0, Math.min(violation.previousIndex, working.length));
    working.splice(target, 0, violation.previousLine);
    reinjected.push(violation.previousLine);
  }

  const restored = working.length === 0 ? "" : `${working.join("\n")}${hadTrailingNewline || prevNormalized.endsWith("\n") ? "\n" : ""}`;
  return {
    ok: true,
    mode: "reinject",
    content: restored,
    violations,
    reinjected,
    diff,
  };
}

/** Convenience assertion wrapper that throws `OwnerLockViolationError` if a bot write tampers with locked lines. */
export function assertOwnerLocks(previousContent: string, nextContent: string): string {
  const result = enforceOwnerLocks(previousContent, nextContent, { mode: "reject", actor: "bot" });
  if (!result.ok) throw new OwnerLockViolationError(result.error, result.violations, result.diff);
  return result.content;
}

/**
 * Guard a bot/automated write to `MEMORY.md` or a topic note: enforces both `memoryTextError`
 * (secrets, control/bidi chars, prompt overrides) and `enforceOwnerLocks`.
 */
export function guardMemoryWrite({
  previousContent,
  nextContent,
  actor = "bot",
  mode = "reject",
}: {
  previousContent: string;
  nextContent: string;
  actor?: "bot" | "user";
  mode?: EnforceOwnerLocksMode;
}): EnforceOwnerLocksResult | { ok: false; mode: EnforceOwnerLocksMode; content: string; violations: []; reinjected: []; diff: ""; error: string } {
  const normalized = normalizeText(nextContent);
  if (normalized.length > MEMORY_LIMITS.fileChars) {
    return {
      ok: false,
      mode,
      content: normalizeText(previousContent),
      violations: [],
      reinjected: [],
      diff: "",
      error: `Memory is limited to ${MEMORY_LIMITS.fileChars.toLocaleString("en-US")} characters.`,
    };
  }
  const textErr = memoryTextError(normalized);
  if (textErr) {
    return {
      ok: false,
      mode,
      content: normalizeText(previousContent),
      violations: [],
      reinjected: [],
      diff: "",
      error: textErr,
    };
  }
  return enforceOwnerLocks(previousContent, normalized, { actor, mode });
}

// ---------- External-taint pending memory queue ----------

export function isExternalTaintSource(source: unknown): source is TaintSource {
  return typeof source === "string" && TAINT_SOURCE_SET.has(source);
}

export type PendingMemoryStatus = "pending" | "kept" | "discarded";

export type PendingMemoryProposal = {
  id: string;
  botSlug: string;
  scope: MemoryScope;
  noteName: string | null;
  fact: string;
  source: TaintSource;
  sourceLabel?: string;
  sourceUrl?: string;
  excerpt?: string;
  createdAt: string;
  expiresAt: string;
  status: PendingMemoryStatus;
  resolvedAt?: string;
};

export type ProposeMemoryInput = {
  botSlug: string;
  fact: string;
  source: TaintSource;
  scope?: MemoryScope;
  noteName?: string | null;
  sourceLabel?: string;
  sourceUrl?: string;
  excerpt?: string;
};

export type PendingMemoryStoreOptions = {
  /** Optional path to persist proposals atomically as JSON. Omit for in-memory operation. */
  file?: string;
  /** Proposal lifetime in ms (default: 7 days). */
  ttlMs?: number;
  /** Maximum pending proposals kept in the queue (default: 200). */
  maxPending?: number;
  /** Clock function (injectable for deterministic tests). */
  now?: () => number;
};

type PersistedQueue = {
  version: 1;
  proposals: PendingMemoryProposal[];
};

function sanitizeSourceUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 2_048) throw httpError(400, "Invalid source URL.");
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw httpError(400, "Source URL must be a valid http(s) URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw httpError(400, "Source URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw httpError(400, "Source URL cannot include credentials.");
  }
  return parsed.href;
}

function sanitizeOptionalText(raw: unknown, maxChars: number, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw httpError(400, `${fieldName} must be text.`);
  const cleaned = normalizeText(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxChars);
}

function proposalDedupeKey(p: Pick<PendingMemoryProposal, "botSlug" | "scope" | "noteName" | "fact">): string {
  return `${p.botSlug}\0${p.scope}\0${p.noteName ?? ""}\0${p.fact.trim().toLowerCase()}`;
}

/**
 * Lightweight review queue for memory proposals derived from untrusted external inputs
 * (web pages, emails, external files, webhooks, MCP tool outputs). Proposals wait here until
 * the owner explicitly clicks `Keep` or `Discard` in `MemoryTaintBanner`.
 */
export class PendingMemoryStore {
  private readonly file: string | null;
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;
  private loaded = false;
  private proposals: PendingMemoryProposal[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: PendingMemoryStoreOptions = {}) {
    this.file = options.file ?? null;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.now = options.now ?? Date.now;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = await fs.readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedQueue>;
      if (Array.isArray(parsed.proposals)) {
        this.proposals = parsed.proposals.filter(
          (item): item is PendingMemoryProposal =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof item.id === "string" &&
            typeof item.botSlug === "string" &&
            typeof item.fact === "string" &&
            isExternalTaintSource(item.source),
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // Corrupted queue file starts clean rather than crashing the gateway.
      this.proposals = [];
    }
  }

  private pruneExpired(): boolean {
    const cutoff = this.now();
    const before = this.proposals.length;
    this.proposals = this.proposals.filter((item) => {
      if (item.status !== "pending") return true;
      const exp = Date.parse(item.expiresAt);
      return Number.isNaN(exp) || exp > cutoff;
    });
    return this.proposals.length !== before;
  }

  private async persist(): Promise<void> {
    if (!this.file) return;
    const payload: PersistedQueue = { version: 1, proposals: this.proposals };
    await writeTextAtomic(this.file, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  /** Add an externally-tainted memory proposal to the review queue (deduplicating identical pending facts). */
  propose(input: ProposeMemoryInput): Promise<PendingMemoryProposal> {
    return this.serial(async () => {
      await this.ensureLoaded();
      this.pruneExpired();

      const botSlug = typeof input.botSlug === "string" ? input.botSlug.trim() : "";
      if (!BOT_SLUG_RE.test(botSlug)) throw httpError(400, "Invalid bot slug.");

      const scope: MemoryScope = input.scope ?? "bot";
      if (scope !== "bot" && scope !== "shared") throw httpError(400, "Memory scope must be 'bot' or 'shared'.");

      const noteName = input.noteName === undefined || input.noteName === null || input.noteName === "" ? null : String(input.noteName).trim();
      if (noteName !== null) {
        if (scope !== "bot") throw httpError(400, "Topic notes belong to a Bot's own memory, not shared memory.");
        if (!NOTE_NAME_RE.test(noteName)) throw httpError(400, "Invalid topic note filename.");
      }

      if (!isExternalTaintSource(input.source)) {
        throw httpError(400, `Unsupported external taint source. Expected one of: ${EXTERNAL_TAINT_SOURCES.join(", ")}.`);
      }

      if (typeof input.fact !== "string") throw httpError(400, "Memory proposal fact must be text.");
      const fact = normalizeText(input.fact).trim();
      if (!fact) throw httpError(400, "Memory proposal cannot be empty.");
      if (fact.length > MAX_FACT_CHARS) throw httpError(400, `Memory proposal exceeds ${MAX_FACT_CHARS} characters.`);
      if (isOwnerLockedLine(fact)) throw httpError(400, `External memory proposals cannot contain ${OWNER_LOCK_MARKER}.`);
      const textErr = memoryTextError(fact);
      if (textErr) throw httpError(400, textErr);

      const sourceUrl = sanitizeSourceUrl(input.sourceUrl);
      const sourceLabel = sanitizeOptionalText(input.sourceLabel, MAX_LABEL_CHARS, "sourceLabel");
      const excerpt = sanitizeOptionalText(input.excerpt, MAX_EXCERPT_CHARS, "excerpt");

      const key = proposalDedupeKey({ botSlug, scope, noteName, fact });
      const existing = this.proposals.find((item) => item.status === "pending" && proposalDedupeKey(item) === key);
      if (existing) return structuredClone(existing);

      const nowMs = this.now();
      const proposal: PendingMemoryProposal = {
        id: randomUUID(),
        botSlug,
        scope,
        noteName,
        fact,
        source: input.source,
        ...(sourceLabel ? { sourceLabel } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(excerpt ? { excerpt } : {}),
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
        status: "pending",
      };

      this.proposals.push(proposal);
      // Enforce bounded pending queue size by dropping oldest pending entries past maxPending.
      let pendingCount = this.proposals.filter((item) => item.status === "pending").length;
      if (pendingCount > this.maxPending) {
        const next: PendingMemoryProposal[] = [];
        for (const item of this.proposals) {
          if (item.status === "pending" && pendingCount > this.maxPending) {
            pendingCount--;
            continue;
          }
          next.push(item);
        }
        this.proposals = next;
      }

      await this.persist();
      return structuredClone(proposal);
    });
  }

  /** List proposals (defaults to currently pending proposals in FIFO order). */
  list(filter: { botSlug?: string; status?: PendingMemoryStatus | "all" } = {}): Promise<PendingMemoryProposal[]> {
    return this.serial(async () => {
      await this.ensureLoaded();
      const pruned = this.pruneExpired();
      if (pruned) await this.persist();
      const wantedStatus = filter.status ?? "pending";
      return this.proposals
        .filter((item) => {
          if (filter.botSlug && item.botSlug !== filter.botSlug) return false;
          if (wantedStatus !== "all" && item.status !== wantedStatus) return false;
          return true;
        })
        .map((item) => structuredClone(item));
    });
  }

  /** Look up a single proposal by id. */
  get(id: string): Promise<PendingMemoryProposal | null> {
    return this.serial(async () => {
      await this.ensureLoaded();
      const pruned = this.pruneExpired();
      if (pruned) await this.persist();
      const found = this.proposals.find((item) => item.id === id);
      return found ? structuredClone(found) : null;
    });
  }

  /**
   * Approve a pending proposal (`Keep`). If `commit` is supplied, it runs before the proposal is
   * marked kept so any write failure leaves the proposal pending for retry.
   */
  keep(
    id: string,
    commit?: (proposal: PendingMemoryProposal) => Promise<void>,
  ): Promise<{ proposal: PendingMemoryProposal; committed: boolean }> {
    return this.serial(async () => {
      await this.ensureLoaded();
      this.pruneExpired();
      const entry = this.proposals.find((item) => item.id === id);
      if (!entry) throw httpError(404, "Memory proposal not found or expired.", "not_found");
      if (entry.status !== "pending") throw httpError(409, `Memory proposal was already ${entry.status}.`, "already_resolved");

      let committed = false;
      if (commit) {
        await commit(structuredClone(entry));
        committed = true;
      }

      entry.status = "kept";
      entry.resolvedAt = new Date(this.now()).toISOString();
      await this.persist();
      return { proposal: structuredClone(entry), committed };
    });
  }

  /** Reject a pending proposal (`Discard`) so it is never written to permanent memory. */
  discard(id: string): Promise<PendingMemoryProposal> {
    return this.serial(async () => {
      await this.ensureLoaded();
      this.pruneExpired();
      const entry = this.proposals.find((item) => item.id === id);
      if (!entry) throw httpError(404, "Memory proposal not found or expired.", "not_found");
      if (entry.status !== "pending") throw httpError(409, `Memory proposal was already ${entry.status}.`, "already_resolved");

      entry.status = "discarded";
      entry.resolvedAt = new Date(this.now()).toISOString();
      await this.persist();
      return structuredClone(entry);
    });
  }

  /** Count pending proposals, optionally scoped to one Bot. */
  async countPending(botSlug?: string): Promise<number> {
    return (await this.list({ ...(botSlug ? { botSlug } : {}), status: "pending" })).length;
  }

  /** Remove already-resolved (`kept` / `discarded`) proposals from the store. */
  clearResolved(): Promise<number> {
    return this.serial(async () => {
      await this.ensureLoaded();
      const before = this.proposals.length;
      this.proposals = this.proposals.filter((item) => item.status === "pending");
      const removed = before - this.proposals.length;
      if (removed > 0) await this.persist();
      return removed;
    });
  }
}

export function createPendingMemoryStore(options: PendingMemoryStoreOptions = {}): PendingMemoryStore {
  return new PendingMemoryStore(options);
}

/**
 * Commit an approved (`Keep`) proposal to permanent memory (`MEMORY.md`, shared memory, or a topic
 * note) while enforcing `enforceOwnerLocks` and `memoryTextError`.
 */
export async function commitProposalToMemory({
  proposal,
  botDir,
  sharedFile,
}: {
  proposal: PendingMemoryProposal;
  botDir: string;
  sharedFile: string;
}): Promise<{ file: string; revision: string }> {
  const line = proposal.fact.startsWith("- ") || proposal.fact.startsWith("#") ? proposal.fact : `- ${proposal.fact}`;

  if (proposal.noteName) {
    if (!NOTE_NAME_RE.test(proposal.noteName)) throw httpError(400, "Invalid topic note filename.");
    const notesRoot = path.join(botDir, "memory", "notes");
    await fs.mkdir(notesRoot, { recursive: true });
    const [realBot, realNotes] = await Promise.all([fs.realpath(botDir), fs.realpath(notesRoot)]);
    if (realNotes !== path.join(realBot, "memory", "notes")) {
      throw httpError(400, "Notes directory cannot resolve outside the Bot folder.");
    }
    const target = path.join(realNotes, proposal.noteName);
    let current = "";
    try {
      const stat = await fs.lstat(target);
      if (!stat.isFile()) throw httpError(400, "Topic note must be a regular file.");
      current = await fs.readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const base = normalizeText(current).trimEnd();
    const next = base ? `${base}\n${line}\n` : `${line}\n`;
    const guarded = guardMemoryWrite({ previousContent: current, nextContent: next, actor: "bot", mode: "reject" });
    if (!guarded.ok) throw httpError(409, guarded.error);
    await writeTextAtomic(target, guarded.content);
    return { file: target, revision: revisionOf(guarded.content) };
  }

  const file = memoryFilePath(botDir, sharedFile, proposal.scope);
  let current = "";
  try {
    current = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const base = normalizeText(current).trimEnd();
  const next = base ? `${base}\n${line}\n` : `${line}\n`;
  const guarded = guardMemoryWrite({ previousContent: current, nextContent: next, actor: "bot", mode: "reject" });
  if (!guarded.ok) throw httpError(409, guarded.error);

  const saved = await saveMemoryFile({
    botDir,
    sharedFile,
    scope: proposal.scope,
    text: guarded.content,
    expectedRevision: revisionOf(current),
    source: "automated",
  });
  if (!saved.ok) {
    throw httpError(saved.code === "conflict" ? 409 : 400, saved.message);
  }
  return { file, revision: saved.revision };
}

// ---------- Gateway route factory (ready for Wave 1+ wiring without touching gateway.mts) ----------

export type MemoryGuardRoutesOptions = {
  store: PendingMemoryStore;
  commitProposal?: (proposal: PendingMemoryProposal) => Promise<void>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  requireJson: (req: IncomingMessage) => void;
  authed?: (req: IncomingMessage) => Promise<boolean> | boolean;
  checkOrigin?: (req: IncomingMessage) => boolean;
};

/**
 * Composable HTTP routes for the external-taint memory review queue:
 * - `GET  /api/memory/pending` (optional `?bot=<slug>`)
 * - `POST /api/memory/pending`
 * - `POST /api/memory/pending/:id/keep`
 * - `POST /api/memory/pending/:id/discard`
 */
export function createMemoryGuardRoutes({
  store,
  commitProposal,
  send,
  readBody,
  requireJson,
  authed,
  checkOrigin,
}: MemoryGuardRoutesOptions) {
  const router = createRouter();

  const guard = async (ctx: RouteContext, mutate: boolean): Promise<boolean> => {
    if (authed && !(await authed(ctx.req))) {
      send(ctx.res, 401, { error: "Sign in to Threebot first." }, { "cache-control": "no-store" });
      return false;
    }
    if (mutate && checkOrigin && !checkOrigin(ctx.req)) {
      send(ctx.res, 403, { error: "Cross-origin memory requests are not allowed." }, { "cache-control": "no-store" });
      return false;
    }
    return true;
  };

  const run = (mutate: boolean, handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    if (!(await guard(ctx, mutate))) return;
    try {
      const payload = await handler(ctx);
      return send(ctx.res, 200, payload, { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status === 500 ? "Something went wrong updating pending memory." : String((error as Error).message);
      return send(ctx.res, status, { error: message }, { "cache-control": "no-store" });
    }
  };

  router.get(
    "/api/memory/pending",
    run(false, async ({ url }) => {
      const botSlug = url.searchParams.get("bot") || undefined;
      if (botSlug && !BOT_SLUG_RE.test(botSlug)) throw httpError(400, "Invalid bot slug.");
      const proposals = await store.list({ ...(botSlug ? { botSlug } : {}), status: "pending" });
      return { proposals };
    }),
  );

  router.post(
    "/api/memory/pending",
    run(true, async ({ req }) => {
      requireJson(req);
      const body = await readBody(req, 32 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw httpError(400, "Send the memory proposal as a JSON object.");
      }
      const record = body as Record<string, unknown>;
      const proposal = await store.propose({
        botSlug: String(record.botSlug ?? ""),
        fact: String(record.fact ?? ""),
        source: record.source as TaintSource,
        scope: (record.scope as MemoryScope | undefined) ?? "bot",
        noteName: record.noteName === undefined ? null : (record.noteName as string | null),
        sourceLabel: record.sourceLabel as string | undefined,
        sourceUrl: record.sourceUrl as string | undefined,
        excerpt: record.excerpt as string | undefined,
      });
      return { proposal };
    }),
  );

  router.post(
    /^\/api\/memory\/pending\/([a-zA-Z0-9_-]{1,128})\/keep$/,
    run(true, async ({ match }) => {
      const id = match![1]!;
      if (!PROPOSAL_ID_RE.test(id)) throw httpError(400, "Invalid proposal id.");
      const result = await store.keep(id, commitProposal);
      return { ok: true, proposal: result.proposal, committed: result.committed };
    }),
  );

  router.post(
    /^\/api\/memory\/pending\/([a-zA-Z0-9_-]{1,128})\/discard$/,
    run(true, async ({ match }) => {
      const id = match![1]!;
      if (!PROPOSAL_ID_RE.test(id)) throw httpError(400, "Invalid proposal id.");
      const proposal = await store.discard(id);
      return { ok: true, proposal };
    }),
  );

  return { handle: router.handle };
}
