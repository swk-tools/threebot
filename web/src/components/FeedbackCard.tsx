import { useCallback, useEffect, useId, useState } from "react";
import { Bug, Check, ExternalLink, Lightbulb, MessageSquarePlus, RefreshCw, X } from "lucide-react";
import { api, type FeedbackKind, type FeedbackProposal, type GhAuthStatus } from "../lib/api";
import { copyText, t3http, threadTarget } from "../lib/t3";
import type { GithubFeedbackMode } from "../lib/types";
import { toast, useApp } from "../store";
import { subscribeFeedbackEvents } from "../store/events";
import { CardHeader, CardShell } from "./Cards";
import { Row, Select } from "./SettingsParts";
import { Pill } from "./ui";

const KIND_META: Record<FeedbackKind, { title: string; badge: string; icon: React.ReactNode }> = {
  bug: { title: "Suggest a Threebot bug report", badge: "Bug", icon: <Bug size={14} /> },
  feature: { title: "Suggest a Threebot feature", badge: "Feature", icon: <Lightbulb size={14} /> },
  feedback: { title: "Suggest Threebot feedback", badge: "Feedback", icon: <MessageSquarePlus size={14} /> },
};

export const MAX_ISSUE_URL_LENGTH = 7_000;
const TRUNCATED_URL_NOTE = "\n\n_(Truncated to fit URL — full draft copied to clipboard; paste here)_";
const CLEAN_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,48})?$/;

export function buildManualIssueLink(
  repo: string,
  kind: FeedbackKind,
  title: string,
  body: string,
  maxUrlLength = MAX_ISSUE_URL_LENGTH,
): { url: string; truncated: boolean; fullBody: string } {
  const label = kind === "bug" ? "Bug report" : kind === "feature" ? "Feature request" : "Feedback";
  const trimmedBody = body.trim();
  const fullBody = trimmedBody.includes("_Filed from Threebot")
    ? trimmedBody
    : `${trimmedBody}\n\n---\n_Filed from Threebot (${label})_`;
  const build = (candidateBody: string) => {
    const url = new URL(`https://github.com/${repo}/issues/new`);
    url.searchParams.set("title", title.trim());
    url.searchParams.set("body", candidateBody);
    url.searchParams.set("labels", kind);
    return url.toString();
  };
  const fullUrl = build(fullBody);
  if (fullUrl.length <= maxUrlLength) {
    return { url: fullUrl, truncated: false, fullBody };
  }
  let lo = 0;
  let hi = fullBody.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${fullBody.slice(0, mid).trimEnd()}${TRUNCATED_URL_NOTE}`;
    if (build(candidate).length <= maxUrlLength) lo = mid;
    else hi = mid - 1;
  }
  const clamped = lo > 0 ? `${fullBody.slice(0, lo).trimEnd()}${TRUNCATED_URL_NOTE}` : TRUNCATED_URL_NOTE.trim();
  const clampedUrl = build(clamped);
  return { url: clampedUrl.length <= maxUrlLength ? clampedUrl : build(""), truncated: true, fullBody };
}

function friendlyOs(platform?: string | null): string | null {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  if (platform === "freebsd" || platform === "openbsd" || platform === "android") return platform;
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    if (/Macintosh|Mac OS X/i.test(ua)) return "macOS";
    if (/Windows/i.test(ua)) return "Windows";
    if (/Linux/i.test(ua)) return "Linux";
  }
  return null;
}

/** Pre-filled bug report URL with only version strings and OS name (zero secrets or PII). */
export function buildBugReportUrl({
  repo = "swk-tools/threebot",
  threebotVersion,
  t3Version,
  platform,
}: {
  repo?: string;
  threebotVersion?: string | null;
  t3Version?: string | null;
  platform?: string | null;
} = {}): string {
  const url = new URL(`https://github.com/${repo}/issues/new`);
  url.searchParams.set("template", "bug.yml");
  const parts: string[] = [];
  if (threebotVersion && CLEAN_VERSION_RE.test(threebotVersion.trim())) parts.push(`Threebot v${threebotVersion.trim()}`);
  if (t3Version && CLEAN_VERSION_RE.test(t3Version.trim())) parts.push(`T3 Code ${t3Version.trim()}`);
  const os = friendlyOs(platform);
  if (os) parts.push(os);
  if (parts.length > 0) url.searchParams.set("versions", parts.join(" · "));
  return url.toString();
}

/** Quiet "Report a bug" link pre-filled with Threebot version, T3 Code version, and OS. */
export function ReportBugLink({
  threebotVersion,
  t3Version,
  platform,
  label = "Report a bug",
  className = "inline-flex items-center gap-1 text-[12.5px] text-muted underline underline-offset-2 hover:text-fg",
}: {
  threebotVersion?: string | null;
  t3Version?: string | null;
  platform?: string | null;
  label?: string;
  className?: string;
}) {
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const [meta, setMeta] = useState<{ threebot?: string | null; t3?: string | null; platform?: string | null }>({
    threebot: threebotVersion,
    t3: t3Version,
    platform,
  });

  useEffect(() => {
    setMeta((prev) => ({
      threebot: threebotVersion ?? prev.threebot,
      t3: t3Version ?? prev.t3,
      platform: platform ?? prev.platform,
    }));
  }, [threebotVersion, t3Version, platform]);

  useEffect(() => {
    let live = true;
    if (!threebotVersion || !platform) {
      api.system().then((info) => {
        if (!live) return;
        setMeta((prev) => ({
          ...prev,
          threebot: threebotVersion ?? info.version ?? prev.threebot,
          platform: platform ?? info.platform ?? prev.platform,
        }));
      }).catch(() => {});
    }
    if (!t3Version && !needsT3Setup) {
      t3http<unknown>("/.well-known/t3/environment").then((value) => {
        if (!live || !value || typeof value !== "object") return;
        const serverVersion = "serverVersion" in value && typeof value.serverVersion === "string" ? value.serverVersion : null;
        if (serverVersion) setMeta((prev) => ({ ...prev, t3: t3Version ?? serverVersion }));
      }).catch(() => {});
    }
    return () => { live = false; };
  }, [threebotVersion, t3Version, platform, needsT3Setup]);

  const href = buildBugReportUrl({
    threebotVersion: threebotVersion ?? meta.threebot,
    t3Version: t3Version ?? meta.t3,
    platform: platform ?? meta.platform,
  });

  return (
    <a href={href} target="_blank" rel="noopener noreferrer" data-report-bug className={className}>
      {label}
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

function updateStoreFeedbackMode(mode: GithubFeedbackMode) {
  const current = useApp.getState().settings;
  if (current && current.githubFeedback !== mode) {
    useApp.setState({ settings: { ...current, githubFeedback: mode } });
  }
}

export function ThreadFeedbackCards({ threadId, readOnly = false }: { threadId: string; readOnly?: boolean }) {
  const mode = useApp((s) => (s.settings ? (s.settings.githubFeedback ?? "ask") : "off"));
  const enabled = mode !== "off";
  const offline = useApp((s) => s.offline);
  const rawThreadId = threadTarget(threadId).threadId;
  const [proposals, setProposals] = useState<FeedbackProposal[]>([]);
  const [gh, setGh] = useState<GhAuthStatus>({ installed: false, authenticated: false, login: null });

  const load = useCallback(async (fresh = false) => {
    if (!enabled) {
      setProposals([]);
      return;
    }
    try {
      const data = await api.feedback(rawThreadId, fresh);
      if (!data || !Array.isArray(data.proposals)) return;
      setProposals(data.proposals);
      if (data.gh && typeof data.gh.authenticated === "boolean") setGh(data.gh);
      if (data.mode === "ask" || data.mode === "background" || data.mode === "off") updateStoreFeedbackMode(data.mode);
    } catch {
      /* keep last state on transient network failure */
    }
  }, [enabled, rawThreadId]);

  useEffect(() => {
    if (!enabled) {
      setProposals([]);
      return;
    }
    if (offline) return;
    void load(false);
    return subscribeFeedbackEvents((event) => {
      if (event.mode === "off") {
        setProposals([]);
        return;
      }
      if (!event.threadId || event.threadId === rawThreadId) void load(false);
    });
  }, [enabled, load, offline, rawThreadId]);

  if (!enabled || proposals.length === 0) return null;

  const visible = proposals.filter((item) => item.status === "sent" || (!readOnly && item.status === "pending"));
  if (visible.length === 0) return null;

  return (
    <div className="flex flex-col gap-1" data-testid="thread-feedback-cards">
      {visible.map((proposal) => (
        proposal.status === "sent" ? (
          <SentFeedbackReceipt
            key={proposal.id}
            proposal={proposal}
            onDismiss={async () => {
              setProposals((prev) => prev.filter((item) => item.id !== proposal.id));
              await api.dismissFeedback(proposal.id).catch(() => {});
            }}
          />
        ) : (
          <PendingFeedbackCard
            key={proposal.id}
            proposal={proposal}
            gh={gh}
            onRefreshGh={() => void load(true)}
            onSent={(updated, nextMode, nextGh) => {
              setProposals((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
              setGh(nextGh);
              updateStoreFeedbackMode(nextMode);
              toast(nextMode === "background"
                ? `Filed #${updated.issueNumber ?? ""} · background sending enabled.`
                : `Filed issue${updated.issueNumber ? ` #${updated.issueNumber}` : ""} on GitHub.`);
            }}
            onDismissed={(disableForever) => {
              if (disableForever) {
                setProposals([]);
                updateStoreFeedbackMode("off");
                toast("GitHub issue suggestions turned off. Re-enable anytime in Settings › Labs.");
              } else {
                setProposals((prev) => prev.filter((item) => item.id !== proposal.id));
              }
            }}
          />
        )
      ))}
    </div>
  );
}

function SentFeedbackReceipt({ proposal, onDismiss }: { proposal: FeedbackProposal; onDismiss: () => void }) {
  return (
    <div
      data-card-type="threebot_feedback"
      data-card-state="sent"
      className="fade-up my-1 flex w-full max-w-[560px] min-w-0 items-center gap-2 rounded-[14px] bg-card px-3.5 py-2 text-[13px]"
    >
      <span className="shrink-0 text-success" aria-hidden="true"><Check size={14} /></span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">
          {proposal.issueNumber ? `Filed #${proposal.issueNumber}` : "Filed on GitHub"}
        </span>
        <span className="text-muted"> · {proposal.title}</span>
      </span>
      {proposal.issueUrl && (
        <a
          href={proposal.issueUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center gap-1 text-[12.5px] text-muted underline hover:text-fg"
        >
          View<ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
      <button
        type="button"
        aria-label="Hide filed issue receipt"
        onClick={onDismiss}
        className="grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"
      >
        <X size={13} />
      </button>
    </div>
  );
}

function PendingFeedbackCard({
  proposal,
  gh,
  onRefreshGh,
  onSent,
  onDismissed,
}: {
  proposal: FeedbackProposal;
  gh: GhAuthStatus;
  onRefreshGh: () => void;
  onSent: (proposal: FeedbackProposal, mode: GithubFeedbackMode, gh: GhAuthStatus) => void;
  onDismissed: (disableForever: boolean) => void;
}) {
  const titleId = useId();
  const bodyId = useId();
  const bgId = useId();
  const [title, setTitle] = useState(proposal.title);
  const [body, setBody] = useState(proposal.body);
  const [enableBackground, setEnableBackground] = useState(false);
  const [busy, setBusy] = useState<"send" | "dismiss" | "off" | null>(null);
  const [error, setError] = useState<string | null>(proposal.error);

  useEffect(() => {
    setTitle(proposal.title);
    setBody(proposal.body);
    setError(proposal.error);
  }, [proposal.id, proposal.title, proposal.body, proposal.error]);

  const meta = KIND_META[proposal.kind] ?? KIND_META.feedback;
  const manual = buildManualIssueLink(proposal.repo, proposal.kind, title, body);

  const openManual = () => {
    if (!manual.truncated) return;
    void copyText(manual.fullBody).then(
      () => toast("Full draft copied to clipboard — paste it into GitHub if the body was shortened."),
      () => toast("Draft was shortened to fit the URL — copy the details above if needed."),
    );
  };

  const send = async () => {
    setBusy("send");
    setError(null);
    try {
      const res = await api.sendFeedback(proposal.id, { title, body, enableBackground });
      onSent(res.proposal, res.mode, res.gh);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not file the issue on GitHub.");
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async (disableForever: boolean) => {
    setBusy(disableForever ? "off" : "dismiss");
    setError(null);
    try {
      await api.dismissFeedback(proposal.id, { disableForever });
      onDismissed(disableForever);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not dismiss this suggestion.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <CardShell>
      <div data-card-type="threebot_feedback" data-card-state="pending">
        <CardHeader
          icon={meta.icon}
          title={meta.title}
          status={gh.authenticated && gh.login ? `via @${gh.login}` : proposal.repo}
        />
        <div className="flex flex-col gap-2.5 rounded-[13px] bg-card-inner px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
            <span className="rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-fg">{meta.badge}</span>
            <span className="font-mono">{proposal.repo}</span>
            {proposal.botName && <span>· proposed by {proposal.botName}</span>}
          </div>
          <label htmlFor={titleId} className="flex flex-col gap-1 text-[12px] text-muted">
            Issue title
            <input
              id={titleId}
              type="text"
              value={title}
              disabled={busy !== null}
              maxLength={140}
              onChange={(e) => setTitle(e.target.value)}
              className="h-9 w-full rounded-[10px] border border-line bg-card px-2.5 text-[13.5px] text-fg outline-none focus:border-accent"
            />
          </label>
          <label htmlFor={bodyId} className="flex flex-col gap-1 text-[12px] text-muted">
            Details
            <textarea
              id={bodyId}
              value={body}
              disabled={busy !== null}
              rows={3}
              onChange={(e) => setBody(e.target.value)}
              className="w-full resize-y rounded-[10px] border border-line bg-card px-2.5 py-2 text-[13px] leading-relaxed text-fg outline-none focus:border-accent"
            />
          </label>
          {gh.authenticated ? (
            <label htmlFor={bgId} className="flex cursor-pointer items-start gap-2 pt-0.5 text-[12.5px] text-muted">
              <input
                id={bgId}
                type="checkbox"
                checked={enableBackground}
                disabled={busy !== null}
                onChange={(e) => setEnableBackground(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
              />
              <span>
                Send this kind of Threebot feedback automatically in the background using my GitHub account
                {gh.login ? ` (@${gh.login})` : ""}. You can change this anytime in Settings › Labs.
              </span>
            </label>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
              <span className="min-w-0 flex-1">
                {gh.installed
                  ? "Opens pre-filled on GitHub in your browser — or sign in with `gh auth login` to send directly."
                  : "Opens pre-filled on GitHub in your browser — no GitHub CLI (`gh`) needed."}
              </span>
              <button
                type="button"
                onClick={onRefreshGh}
                className="inline-flex shrink-0 items-center gap-1 text-[12px] underline hover:text-fg"
              >
                <RefreshCw size={11} aria-hidden="true" />Check again
              </button>
            </div>
          )}
          {manual.truncated && (
            <p className="text-[11.5px] text-muted">
              Long draft — clicking Open on GitHub copies the full text to your clipboard.
            </p>
          )}
        </div>
        {error && <p role="alert" className="px-2.5 pt-2 text-[12.5px] text-danger">{error}</p>}
        <div className="flex flex-wrap items-center gap-2 px-1.5 pt-2 pb-1">
          {gh.authenticated ? (
            <>
              <Pill onClick={() => void send()} disabled={busy !== null || title.trim().length < 3 || body.trim().length < 5}>
                {busy === "send" ? "Sending…" : "Send to GitHub"}
              </Pill>
              <a
                href={manual.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={openManual}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill-soft px-3 text-[12.5px] font-medium text-fg hover:bg-active"
              >
                Open on GitHub<ExternalLink size={12} aria-hidden="true" />
              </a>
            </>
          ) : (
            <a
              href={manual.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={openManual}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill px-3.5 text-[13px] font-medium text-pill-fg hover:opacity-90"
            >
              Open on GitHub<ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
          <Pill variant="soft" disabled={busy !== null} onClick={() => void dismiss(false)}>
            {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
          </Pill>
          <Pill variant="ghost" className="ml-auto" disabled={busy !== null} onClick={() => void dismiss(true)}>
            {busy === "off" ? "Turning off…" : "Don't ask again"}
          </Pill>
        </div>
      </div>
    </CardShell>
  );
}

/** Settings → Beta → GitHub issue feedback controls. */
export function GithubFeedbackSettings({ mode, onChange }: {
  mode: GithubFeedbackMode;
  onChange: (next: GithubFeedbackMode) => void;
}) {
  const [gh, setGh] = useState<GhAuthStatus | null>(null);
  const [repo, setRepo] = useState("swk-tools/threebot");
  const [checking, setChecking] = useState(false);

  const check = useCallback(async (fresh: boolean) => {
    setChecking(true);
    try {
      const data = await api.feedback(undefined, fresh);
      if (data?.gh && typeof data.gh.authenticated === "boolean") setGh(data.gh);
      if (typeof data?.repo === "string" && data.repo) setRepo(data.repo);
    } catch {
      /* ignore transient fetch failure */
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void check(false);
  }, [check]);

  const ghDesc = gh === null
    ? "Checking your GitHub CLI (gh) account…"
    : gh.authenticated && gh.login
      ? `Signed in as @${gh.login} via gh. Issues go to ${repo}.`
      : gh.installed
        ? "GitHub CLI (gh) is installed, but not signed in. Run `gh auth login` to send directly or in the background."
        : "GitHub CLI (gh) isn't installed on this machine. Install `gh` and run `gh auth login` to send directly, or open prefilled issues in your browser.";

  return (
    <>
      <Row
        title={
          <span className="inline-flex items-center gap-2">
            Flag Threebot issues to GitHub
            <span className="rounded-full border border-line px-1.5 text-[11px] leading-[18px] text-muted">Labs</span>
          </span>
        }
        desc="Let Bots suggest filing Threebot bugs, feature requests, or feedback when it comes up in chat. Turning this off hides cards and removes the tool from Bots until you re-enable it here."
      >
        <Select
          label="Flag Threebot issues to GitHub"
          value={mode}
          onChange={(v) => onChange(v as GithubFeedbackMode)}
          options={[
            ["ask", "Ask in chat"],
            ["background", "Send in background"],
            ["off", "Off"],
          ]}
        />
      </Row>
      <Row title="GitHub CLI account" desc={ghDesc}>
        <Pill variant="soft" disabled={checking} onClick={() => void check(true)}>
          {checking ? "Checking…" : "Check"}
        </Pill>
      </Row>
    </>
  );
}
