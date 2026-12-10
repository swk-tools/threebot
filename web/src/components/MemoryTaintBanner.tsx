import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Check, FileText, Globe, Mail, ShieldAlert, Webhook, Wrench, X } from "lucide-react";
import { Pill, Spinner } from "./ui";

export type MemoryTaintSource = "web" | "email" | "external-file" | "webhook" | "mcp";

export type MemoryTaintProposal = {
  id: string;
  botSlug: string;
  scope: "bot" | "shared";
  noteName?: string | null;
  fact: string;
  source: MemoryTaintSource;
  sourceLabel?: string;
  sourceUrl?: string;
  excerpt?: string;
  createdAt?: string;
};

export type MemoryTaintBannerProps = {
  proposals: readonly MemoryTaintProposal[];
  onKeep: (proposal: MemoryTaintProposal) => Promise<void> | void;
  onDiscard: (proposal: MemoryTaintProposal) => Promise<void> | void;
  className?: string;
};

const SOURCE_COPY: Record<MemoryTaintSource, { label: string }> = {
  web: { label: "From web" },
  email: { label: "From email" },
  "external-file": { label: "From external file" },
  webhook: { label: "From webhook" },
  mcp: { label: "From external tool" },
};

function SourceIcon({ source }: { source: MemoryTaintSource }) {
  switch (source) {
    case "web":
      return <Globe size={12} aria-hidden="true" />;
    case "email":
      return <Mail size={12} aria-hidden="true" />;
    case "external-file":
      return <FileText size={12} aria-hidden="true" />;
    case "webhook":
      return <Webhook size={12} aria-hidden="true" />;
    case "mcp":
      return <Wrench size={12} aria-hidden="true" />;
  }
}

function safeDisplayHost(url?: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.host;
  } catch {
    return null;
  }
}

function targetLabel(proposal: MemoryTaintProposal): string {
  if (proposal.noteName) return proposal.noteName;
  return proposal.scope === "shared" ? "Shared memory" : "MEMORY.md";
}

/**
 * Compact "Keep it?" approval banner shown before externally-tainted memory proposals (from web
 * pages, emails, external files, etc.) are committed to permanent memory.
 */
export function MemoryTaintBanner({ proposals, onKeep, onDiscard, className }: MemoryTaintBannerProps) {
  const [busyAction, setBusyAction] = useState<"keep" | "discard" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const current = proposals[0] ?? null;

  useEffect(() => {
    setError(null);
  }, [current?.id]);

  if (!current) return null;

  const sourceMeta = SOURCE_COPY[current.source] ?? { label: "External source" };
  const originText = current.sourceLabel || safeDisplayHost(current.sourceUrl);
  const total = proposals.length;

  const run = async (action: "keep" | "discard") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusyAction(action);
    setError(null);
    try {
      if (action === "keep") await onKeep(current);
      else await onDiscard(current);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : `Couldn't ${action} that memory proposal.`);
    } finally {
      inFlight.current = false;
      setBusyAction(null);
    }
  };

  return (
    <aside
      role="region"
      aria-label="Pending memory review"
      data-memory-taint-banner
      className={clsx(
        "rounded-2xl border border-line-strong bg-elevated px-3.5 py-3 shadow-[var(--shadow-pop)]",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-fg">
          <ShieldAlert size={14} aria-hidden="true" className="text-attention" />
          Keep it?
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-card px-2 py-0.5 text-[11.5px] text-muted">
          <SourceIcon source={current.source} />
          <span>{sourceMeta.label}</span>
          {originText ? <span className="max-w-[160px] truncate opacity-80">· {originText}</span> : null}
        </span>
        <span className="text-[11.5px] text-muted">{targetLabel(current)}</span>
        {total > 1 && (
          <span
            aria-label={`1 of ${total} pending memory proposals`}
            className="ml-auto rounded-full bg-pill-soft px-2 py-0.5 text-[11px] font-medium text-fg"
          >
            1 / {total}
          </span>
        )}
      </div>

      <p className="mt-2 rounded-xl border border-line bg-card px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap break-words text-fg">
        {current.fact}
      </p>

      {current.excerpt && (
        <p className="mt-1.5 line-clamp-2 text-[11.5px] text-muted">
          Context: {current.excerpt}
        </p>
      )}

      {error && (
        <p role="alert" className="mt-2 text-[12px] text-danger">
          {error}
        </p>
      )}

      <div className="mt-2.5 flex items-center justify-end gap-2">
        <Pill
          variant="soft"
          onClick={() => void run("discard")}
          disabled={busyAction !== null}
          aria-busy={busyAction === "discard" || undefined}
          className="h-8 px-3 text-[12.5px]"
        >
          {busyAction === "discard" ? <Spinner size={12} /> : <X size={13} aria-hidden="true" />}
          Discard
        </Pill>
        <Pill
          variant="primary"
          onClick={() => void run("keep")}
          disabled={busyAction !== null}
          aria-busy={busyAction === "keep" || undefined}
          className="h-8 px-3 text-[12.5px]"
        >
          {busyAction === "keep" ? <Spinner size={12} /> : <Check size={13} aria-hidden="true" />}
          Keep
        </Pill>
      </div>
    </aside>
  );
}
