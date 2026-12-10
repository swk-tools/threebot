// Bot-proposed GitHub issue feedback: lets Bots propose Threebot bugs, feature requests, or feedback
// as reviewable inline cards, or file them in the background using the user's authenticated `gh` CLI.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FeedbackProposalRow, ThreebotDb } from "./db.mts";
import { run } from "./release.mts";
import type { BotRef, ExtraTools, McpAuth, ToolResult } from "./vault-mcp.mts";

export type GithubFeedbackMode = "ask" | "background" | "off";
export type FeedbackKind = "bug" | "feature" | "feedback";

export type GhAuthStatus = {
  installed: boolean;
  authenticated: boolean;
  login: string | null;
};

export type FeedbackProposal = FeedbackProposalRow & {
  prefilledUrl: string;
};

export const DEFAULT_FEEDBACK_REPO = "swk-tools/threebot";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KINDS = new Set<FeedbackKind>(["bug", "feature", "feedback"]);
const MODES = new Set<GithubFeedbackMode>(["ask", "background", "off"]);

const MAX_TITLE = 140;
const MAX_BODY = 8_000;
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const GH_STATUS_TTL_MS = 60_000;

// Guard against accidentally proposing tokens or private keys into a public GitHub issue.
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/i,
];

export function isGithubFeedbackMode(value: unknown): value is GithubFeedbackMode {
  return typeof value === "string" && MODES.has(value as GithubFeedbackMode);
}

export function normalizeGithubFeedbackMode(value: unknown): GithubFeedbackMode {
  // Opt-in (Settings → Labs): ordinary chats get no bug-report suggestions unless the user asks for them.
  return isGithubFeedbackMode(value) ? value : "off";
}

export function feedbackRepo(env = process.env): string {
  const raw = (env.THREEBOT_FEEDBACK_REPO ?? DEFAULT_FEEDBACK_REPO).trim();
  return REPO_RE.test(raw) ? raw : DEFAULT_FEEDBACK_REPO;
}

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function validateProposalInput(input: { kind?: unknown; title?: unknown; body?: unknown }): {
  kind: FeedbackKind;
  title: string;
  body: string;
} {
  const kindRaw = typeof input.kind === "string" ? input.kind.trim().toLowerCase() : "feedback";
  if (!KINDS.has(kindRaw as FeedbackKind)) {
    throw Object.assign(new Error("kind must be bug, feature, or feedback."), { status: 400 });
  }
  const title = typeof input.title === "string" ? input.title.replace(/[\r\n]+/g, " ").trim() : "";
  if (title.length < 3 || title.length > MAX_TITLE) {
    throw Object.assign(new Error(`Title must be between 3 and ${MAX_TITLE} characters.`), { status: 400 });
  }
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (body.length < 5 || body.length > MAX_BODY) {
    throw Object.assign(new Error(`Description must be between 5 and ${MAX_BODY} characters.`), { status: 400 });
  }
  if (containsSecret(title) || containsSecret(body)) {
    throw Object.assign(new Error("Refused to include what looks like a token or private key in a public GitHub issue."), { status: 400 });
  }
  return { kind: kindRaw as FeedbackKind, title, body };
}

const KIND_HEADER: Record<FeedbackKind, string> = {
  bug: "Bug report",
  feature: "Feature request",
  feedback: "Feedback",
};

export function formatIssueBody(kind: FeedbackKind, body: string, version?: string): string {
  const footer = `_Filed from Threebot${version ? ` v${version}` : ""} (${KIND_HEADER[kind]})_`;
  return body.includes("_Filed from Threebot") ? body : `${body.trim()}\n\n---\n${footer}`;
}

export function prefilledIssueUrl({ repo, kind, title, body, version }: {
  repo: string; kind: FeedbackKind; title: string; body: string; version?: string;
}): string {
  const url = new URL(`https://github.com/${repo}/issues/new`);
  url.searchParams.set("title", title);
  url.searchParams.set("body", formatIssueBody(kind, body, version).slice(0, 3_500));
  return url.toString();
}

export function parseIssueUrl(output: string): { url: string; number: number | null } | null {
  const match = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/(\d+)/.exec(output);
  if (!match) return null;
  const num = Number(match[1]);
  return { url: match[0], number: Number.isInteger(num) ? num : null };
}

export type FeedbackServiceDeps = {
  db: ThreebotDb;
  getMode: () => Promise<GithubFeedbackMode>;
  setMode: (mode: GithubFeedbackMode) => Promise<void>;
  repo?: string;
  version?: string;
  runImpl?: typeof run;
  onChange?: (event: { action: string; id?: string; threadId?: string; mode?: GithubFeedbackMode }) => void;
  recordAudit?: (entry: { botSlug?: string | null; action: string; target?: string | null; status?: "ok" | "error" | "denied"; threadId?: string | null; details?: Record<string, unknown> | null }) => void;
  now?: () => number;
};

export function createFeedbackService({
  db,
  getMode,
  setMode,
  repo = feedbackRepo(),
  version,
  runImpl = run,
  onChange = () => {},
  recordAudit = () => {},
  now = Date.now,
}: FeedbackServiceDeps) {
  let ghCache: { at: number; value: GhAuthStatus } | null = null;
  const inflightSends = new Map<string, Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; gh: GhAuthStatus }>>();

  const enrich = (row: FeedbackProposalRow): FeedbackProposal => ({
    ...row,
    prefilledUrl: prefilledIssueUrl({ repo: row.repo, kind: row.kind, title: row.title, body: row.body, version }),
  });

  async function checkGhAuth(force = false): Promise<GhAuthStatus> {
    if (!force && ghCache && now() - ghCache.at < GH_STATUS_TTL_MS) return ghCache.value;
    let status: GhAuthStatus;
    try {
      const out = await runImpl("gh", ["api", "user", "--jq", ".login"], {
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        signal: AbortSignal.timeout(10_000),
      });
      const login = out.trim().split(/\r?\n/)[0]?.trim() || null;
      status = { installed: true, authenticated: Boolean(login), login };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException & { code?: number | string | null })?.code;
      if (code === "ENOENT") {
        status = { installed: false, authenticated: false, login: null };
      } else {
        status = { installed: true, authenticated: false, login: null };
      }
    }
    ghCache = { at: now(), value: status };
    return status;
  }

  async function createGithubIssue(targetRepo: string, kind: FeedbackKind, title: string, body: string): Promise<{ url: string; number: number | null }> {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-issue-"));
    const bodyFile = path.join(dir, "body.md");
    try {
      await fs.writeFile(bodyFile, formatIssueBody(kind, body, version) + "\n", { mode: 0o600 });
      const out = await runImpl("gh", ["issue", "create", "--repo", targetRepo, "--title", title, "--body-file", bodyFile], {
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        signal: AbortSignal.timeout(30_000),
      });
      const parsed = parseIssueUrl(out);
      if (!parsed) throw new Error("GitHub CLI didn't return an issue URL.");
      return parsed;
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function propose({
    threadId,
    botSlug,
    botName,
    kind,
    title,
    body,
  }: {
    threadId: string;
    botSlug?: string | null;
    botName?: string | null;
    kind?: unknown;
    title?: unknown;
    body?: unknown;
  }): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; deduplicated: boolean }> {
    const mode = await getMode();
    if (mode === "off") {
      throw Object.assign(new Error("GitHub issue feedback is turned off in Settings → Labs."), { status: 403 });
    }
    const clean = validateProposalInput({ kind, title, body });
    const normalizedTitle = clean.title.toLowerCase();
    const cutoff = now() - DEDUPE_WINDOW_MS;
    const recent = db.listFeedbackProposals({ threadId, includeDismissed: false, limit: 25 }).find(
      (item) => item.title.toLowerCase() === normalizedTitle && Date.parse(item.createdAt) >= cutoff,
    );
    if (recent) {
      return { proposal: enrich(recent), mode, deduplicated: true };
    }

    const stamp = new Date(now()).toISOString();
    const row: FeedbackProposalRow = {
      id: randomUUID(),
      threadId,
      botSlug: botSlug ?? null,
      botName: botName ?? null,
      kind: clean.kind,
      title: clean.title,
      body: clean.body,
      repo,
      status: "pending",
      issueUrl: null,
      issueNumber: null,
      error: null,
      createdAt: stamp,
      updatedAt: stamp,
    };

    if (mode === "background") {
      try {
        const filed = await createGithubIssue(repo, clean.kind, clean.title, clean.body);
        row.status = "sent";
        row.issueUrl = filed.url;
        row.issueNumber = filed.number;
        db.saveFeedbackProposal(row);
        recordAudit({ botSlug: row.botSlug, action: "feedback.issue.create", target: filed.url, status: "ok", threadId, details: { kind: clean.kind, mode: "background", title: clean.title } });
        onChange({ action: "sent", id: row.id, threadId, mode });
        return { proposal: enrich(row), mode, deduplicated: false };
      } catch (error) {
        // Fall back to a pending review card when `gh` isn't signed in or offline.
        row.error = error instanceof Error ? error.message : String(error);
        ghCache = null;
      }
    }

    db.saveFeedbackProposal(row);
    recordAudit({ botSlug: row.botSlug, action: "feedback.issue.propose", target: repo, status: "ok", threadId, details: { kind: clean.kind, title: clean.title } });
    onChange({ action: "proposed", id: row.id, threadId, mode });
    return { proposal: enrich(row), mode, deduplicated: false };
  }

  async function sendProposal(id: string, patch: { title?: unknown; body?: unknown; enableBackground?: unknown } = {}): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; gh: GhAuthStatus }> {
    const active = inflightSends.get(id);
    if (active) return active;
    const job = (async () => {
      const existing = db.getFeedbackProposal(id);
      if (!existing) throw Object.assign(new Error("Feedback suggestion not found."), { status: 404 });
      if (existing.status === "sent") {
        return { proposal: enrich(existing), mode: await getMode(), gh: await checkGhAuth() };
      }
      if (existing.status === "dismissed") {
        throw Object.assign(new Error("This feedback suggestion was already dismissed."), { status: 409 });
      }
      const clean = validateProposalInput({
        kind: existing.kind,
        title: patch.title !== undefined ? patch.title : existing.title,
        body: patch.body !== undefined ? patch.body : existing.body,
      });
      const filed = await createGithubIssue(existing.repo, clean.kind, clean.title, clean.body);
      const updated: FeedbackProposalRow = {
        ...existing,
        title: clean.title,
        body: clean.body,
        status: "sent",
        issueUrl: filed.url,
        issueNumber: filed.number,
        error: null,
        updatedAt: new Date(now()).toISOString(),
      };
      db.saveFeedbackProposal(updated);
      let mode = await getMode();
      if (patch.enableBackground === true && mode !== "background") {
        await setMode("background");
        mode = "background";
      }
      recordAudit({ botSlug: updated.botSlug, action: "feedback.issue.create", target: filed.url, status: "ok", threadId: updated.threadId, details: { kind: updated.kind, mode, title: updated.title } });
      onChange({ action: "sent", id: updated.id, threadId: updated.threadId, mode });
      return { proposal: enrich(updated), mode, gh: await checkGhAuth(true) };
    })();
    inflightSends.set(id, job);
    try {
      return await job;
    } finally {
      inflightSends.delete(id);
    }
  }

  async function dismissProposal(id: string, { disableForever = false }: { disableForever?: boolean } = {}): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode }> {
    const existing = db.getFeedbackProposal(id);
    if (!existing) throw Object.assign(new Error("Feedback suggestion not found."), { status: 404 });
    const stamp = new Date(now()).toISOString();
    const updated: FeedbackProposalRow = {
      ...existing,
      status: "dismissed",
      updatedAt: stamp,
    };
    db.saveFeedbackProposal(updated);
    let mode = await getMode();
    if (disableForever) {
      db.dismissAllPendingFeedback(stamp);
      await setMode("off");
      mode = "off";
    }
    onChange({ action: "dismissed", id: updated.id, threadId: updated.threadId, mode });
    return { proposal: enrich(updated), mode };
  }

  async function listForThread(threadId?: string, { freshGh = false }: { freshGh?: boolean } = {}): Promise<{
    mode: GithubFeedbackMode;
    repo: string;
    gh: GhAuthStatus;
    proposals: FeedbackProposal[];
  }> {
    const [mode, gh] = await Promise.all([getMode(), checkGhAuth(freshGh)]);
    const proposals = mode === "off"
      ? []
      : db.listFeedbackProposals({ threadId: threadId || undefined, includeDismissed: false, limit: 30 }).map(enrich);
    return { mode, repo, gh, proposals };
  }

  return {
    checkGhAuth,
    propose,
    sendProposal,
    dismissProposal,
    listForThread,
  };
}

export type FeedbackService = ReturnType<typeof createFeedbackService>;

export const FEEDBACK_TOOLS = [
  {
    name: "threebot_suggest_issue",
    title: "Suggest a Threebot GitHub issue",
    description:
      "Suggest filing a bug report, feature request, or feedback issue for Threebot itself (on GitHub). In Ask mode, this shows a reviewable card in the chat where the user can edit, send with their gh account, enable background sending, or dismiss forever. In Background mode, it files directly via their gh account. Only call this when you hit a real Threebot bug, missing capability, or clear user feedback about Threebot — never for unrelated user repos or work, and never include secrets, tokens, or private data.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["bug", "feature", "feedback"], description: "Type of Threebot issue." },
        title: { type: "string", description: "Short, specific issue title (3-140 characters)." },
        body: { type: "string", description: "Clear Markdown description: what happened or what's requested, steps/context, no secrets or private data." },
        threadId: { type: "string", description: "Your current conversation's T3 thread id (mainThreadId in .bot/bot.json)." },
      },
      required: ["kind", "title", "body", "threadId"],
    },
  },
] as const;

export function createFeedbackTools({ service, log = () => {} }: {
  service: FeedbackService;
  log?: (line: string) => void;
}): ExtraTools {
  return {
    tools: FEEDBACK_TOOLS,
    instructions: "Also Threebot issue feedback (threebot_suggest_issue): propose a Threebot bug report, feature request, or feedback card in chat when you run into a real Threebot issue or the user shares clear feedback about Threebot.",
    async call(name: string, args: Record<string, unknown>, context: { botFor: (threadId: unknown) => Promise<BotRef>; auth: McpAuth }): Promise<ToolResult> {
      if (name !== "threebot_suggest_issue") throw new Error(`Unknown tool ${name}`);
      const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      if (!threadId) return { isError: true, content: [{ type: "text", text: "threadId is required." }] };
      const bot = await context.botFor(threadId);
      try {
        const result = await service.propose({
          threadId,
          botSlug: bot.slug,
          botName: (bot as BotRef & { name?: string }).name ?? bot.slug,
          kind: args.kind,
          title: args.title,
          body: args.body,
        });
        log(`${bot.slug}: threebot_suggest_issue ${result.proposal.status} ${result.proposal.issueUrl ?? result.proposal.title}`);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              id: result.proposal.id,
              status: result.proposal.status,
              mode: result.mode,
              deduplicated: result.deduplicated,
              repo: result.proposal.repo,
              issueUrl: result.proposal.issueUrl,
              issueNumber: result.proposal.issueNumber,
              ...(result.proposal.error ? { note: `Background filing fell back to a review card: ${result.proposal.error}` } : {}),
            }),
          }],
        };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    },
  };
}
