import { useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Eraser, Shrink } from "lucide-react";
import { formatTokens } from "../lib/usageApi";
import { Pill, Spinner } from "./ui";

export type ContextTone = "neutral" | "amber" | "red";

export type ContextBreakdown = {
  input?: number;
  cached?: number;
  cacheWrite?: number;
  output?: number;
  system?: number;
};

export type ContextUsage = {
  /** Total tokens currently occupying the active context window. */
  usedTokens: number;
  /** Maximum token capacity of the selected model's context window. */
  maxTokens: number;
  /** Optional exact breakdown by token category. */
  breakdown?: ContextBreakdown;
};

export type ContextUtilization = {
  usedTokens: number;
  maxTokens: number;
  remainingTokens: number;
  /** Unclamped ratio (`usedTokens / maxTokens`). */
  ratio: number;
  /** Clamped to `[0, 1]` for progress ring rendering. */
  clampedRatio: number;
  /** Whole percentage clamped to `[0, 100]`. */
  percent: number;
  /** `<60%` neutral, `60–80%` amber, `>80%` red. */
  tone: ContextTone;
  /** Accessible tooltip & aria-label summary string. */
  summaryLabel: string;
};

export type StartFreshPayload = {
  threadId: string;
  reference: string;
  freshContext: true;
};

const safeNonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Builds the `<continued-from thread="..." />` continuity marker attached when
 * starting a fresh conversation from an existing thread.
 */
export function buildContinuationReference(threadId: string, options?: { title?: string }): string {
  const cleanId = threadId.trim();
  const title = options?.title?.trim();
  const attrs = [`thread="${escapeXmlAttr(cleanId)}"`];
  if (title) attrs.push(`title="${escapeXmlAttr(title)}"`);
  return `<continued-from ${attrs.join(" ")} />`;
}

/**
 * Computes ring utilization, tone (`<60%` neutral, `60–80%` amber, `>80%` red),
 * remaining tokens, and accessible tooltip copy.
 */
export function evaluateContextUsage(usedTokens: number, maxTokens: number): ContextUtilization {
  const used = safeNonNegative(usedTokens);
  const max = safeNonNegative(maxTokens);
  if (max === 0) {
    return {
      usedTokens: used,
      maxTokens: 0,
      remainingTokens: 0,
      ratio: 0,
      clampedRatio: 0,
      percent: 0,
      tone: "neutral",
      summaryLabel: "Context usage unavailable",
    };
  }
  const ratio = used / max;
  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const exactPercent = ratio * 100;
  const percent = Math.round(clampedRatio * 100);
  const tone: ContextTone = exactPercent > 80 ? "red" : exactPercent >= 60 ? "amber" : "neutral";
  const summaryLabel = `Context usage: ${formatTokens(used)} / ${formatTokens(max)} tokens (${percent}%)`;
  return {
    usedTokens: used,
    maxTokens: max,
    remainingTokens: Math.max(0, max - used),
    ratio,
    clampedRatio,
    percent,
    tone,
    summaryLabel,
  };
}

const TONE_STROKE: Readonly<Record<ContextTone, string>> = {
  neutral: "var(--fg-muted)",
  amber: "var(--usage-warn, #c27400)",
  red: "var(--danger, #e5484d)",
};

const BREAKDOWN_LABELS: ReadonlyArray<readonly [keyof ContextBreakdown, string]> = [
  ["system", "System"],
  ["input", "Input"],
  ["cached", "Cached"],
  ["cacheWrite", "Cache write"],
  ["output", "Output"],
];

export type ContextMeterProps = {
  /** Thread ID embedded in `<continued-from thread="..." />` on Start fresh. */
  threadId: string;
  /** Current context window utilization and optional token breakdown. */
  usage: ContextUsage;
  /** Optional thread title carried on the continuity tag when provided. */
  threadTitle?: string;
  /** Triggered by the 1-click Compact (`/compact`) action. */
  onCompact?: () => void | Promise<void>;
  /** Triggered by Start fresh, receiving the `<continued-from thread="..." />` reference. */
  onStartFresh?: (payload: StartFreshPayload) => void | Promise<void>;
  /** True while compaction is already in progress. */
  compacting?: boolean;
  /** Disables action buttons (e.g. offline or read-only conversation). */
  disabled?: boolean;
  /** Diameter of the circular SVG ring in pixels (default 22). */
  size?: number;
  className?: string;
};

/**
 * Header SVG circular progress ring showing context window utilization (`<60%` neutral,
 * `60–80%` amber, `>80%` red). Clicking opens a compact popover with exact token breakdown,
 * a 1-click `/compact` action, and Start fresh with `<continued-from thread="..." />`.
 */
export function ContextMeter({
  threadId,
  usage,
  threadTitle,
  onCompact,
  onStartFresh,
  compacting = false,
  disabled = false,
  size = 22,
  className,
}: ContextMeterProps) {
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"compact" | "fresh" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lockRef = useRef(false);
  const popoverId = useId();

  const metrics = useMemo(
    () => evaluateContextUsage(usage.usedTokens, usage.maxTokens),
    [usage.usedTokens, usage.maxTokens],
  );

  const breakdownRows = useMemo(() => {
    const raw = usage.breakdown;
    if (!raw) return [];
    return BREAKDOWN_LABELS.flatMap(([key, label]) => {
      const value = raw[key];
      return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? [{ key, label, value: Math.round(value) }]
        : [];
    });
  }, [usage.breakdown]);

  const continuationRef = useMemo(
    () => buildContinuationReference(threadId, threadTitle ? { title: threadTitle } : undefined),
    [threadId, threadTitle],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const strokeWidth = Math.max(2, Math.round(size * 0.11 * 10) / 10);
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - metrics.clampedRatio);
  const isCompacting = compacting || busyAction === "compact";
  const isStartingFresh = busyAction === "fresh";
  const actionsLocked = disabled || isCompacting || isStartingFresh;

  const runCompact = async () => {
    if (!onCompact || actionsLocked || lockRef.current) return;
    lockRef.current = true;
    setBusyAction("compact");
    setError(null);
    try {
      await onCompact();
      setOpen(false);
    } catch {
      setError("Couldn't compact context. Try again.");
    } finally {
      lockRef.current = false;
      setBusyAction(null);
    }
  };

  const runStartFresh = async () => {
    if (!onStartFresh || actionsLocked || lockRef.current) return;
    lockRef.current = true;
    setBusyAction("fresh");
    setError(null);
    try {
      await onStartFresh({
        threadId,
        reference: continuationRef,
        freshContext: true,
      });
      setOpen(false);
    } catch {
      setError("Couldn't start a fresh conversation. Try again.");
    } finally {
      lockRef.current = false;
      setBusyAction(null);
    }
  };

  const formatExact = (n: number) => n.toLocaleString("en-US");

  return (
    <div ref={rootRef} className={clsx("context-meter relative inline-flex items-center", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={metrics.summaryLabel}
        title={metrics.summaryLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popoverId}
        data-context-meter=""
        data-context-tone={metrics.tone}
        data-context-percent={String(metrics.percent)}
        onClick={() => {
          setError(null);
          setOpen((current) => !current);
        }}
        className="grid size-8 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          aria-hidden="true"
          className="block -rotate-90"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--border-strong)"
            strokeWidth={strokeWidth}
          />
          <circle
            data-ring-progress=""
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={TONE_STROKE[metrics.tone]}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
          />
        </svg>
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="Context window usage"
          className="context-meter-popover pop-in absolute top-full right-0 z-50 mt-1.5 w-[280px] rounded-2xl border border-line bg-elevated p-3.5 text-fg shadow-[var(--shadow-pop)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold">Context window</span>
            <span
              data-context-badge={metrics.tone}
              className={clsx(
                "rounded-full px-2 py-0.5 text-[11.5px] font-semibold tabular-nums",
                metrics.tone === "red" && "bg-danger/15 text-danger",
                metrics.tone === "amber" && "bg-[color-mix(in_srgb,var(--usage-warn,#c27400)_16%,transparent)] text-[var(--usage-warn,#c27400)]",
                metrics.tone === "neutral" && "bg-active text-muted",
              )}
            >
              {metrics.percent}%
            </span>
          </div>

          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-active">
            <div
              className="h-full rounded-full transition-[width]"
              style={{
                width: `${metrics.percent}%`,
                backgroundColor: TONE_STROKE[metrics.tone],
              }}
            />
          </div>

          <div className="mt-2 flex items-baseline justify-between gap-2 text-[12px] tabular-nums">
            <span className="font-medium text-fg">
              {formatExact(metrics.usedTokens)} / {formatExact(metrics.maxTokens)} tokens
            </span>
            {metrics.maxTokens > 0 && (
              <span className="text-muted">{formatExact(metrics.remainingTokens)} left</span>
            )}
          </div>

          {breakdownRows.length > 0 && (
            <dl className="mt-2.5 space-y-1 border-t border-line pt-2.5 text-[12px]">
              {breakdownRows.map((row) => (
                <div key={row.key} className="flex items-center justify-between gap-2">
                  <dt className="text-muted">{row.label}</dt>
                  <dd className="m-0 font-mono text-[11.5px] text-fg tabular-nums">
                    {formatExact(row.value)}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {metrics.tone !== "neutral" && (
            <p className="mt-2.5 text-[11.5px] leading-4 text-muted">
              {metrics.tone === "red"
                ? "Context is nearly full. Compact or start fresh to avoid dropped details."
                : "Context is filling up. Compact soon to keep responses fast."}
            </p>
          )}

          <div className="mt-3 flex flex-col gap-1.5 border-t border-line pt-3">
            <Pill
              variant="soft"
              data-context-action="compact"
              disabled={actionsLocked || !onCompact}
              onClick={() => void runCompact()}
              className="w-full justify-between px-3"
            >
              <span className="inline-flex items-center gap-1.5">
                {isCompacting ? <Spinner size={13} /> : <Shrink size={13} aria-hidden="true" />}
                <span>{isCompacting ? "Compacting…" : "Compact"}</span>
              </span>
              <code className="font-mono text-[11px] text-muted">/compact</code>
            </Pill>

            <Pill
              variant="ghost"
              data-context-action="start-fresh"
              disabled={actionsLocked || !onStartFresh}
              onClick={() => void runStartFresh()}
              className="w-full justify-start border border-line px-3"
            >
              {isStartingFresh ? <Spinner size={13} /> : <Eraser size={13} aria-hidden="true" />}
              <span>{isStartingFresh ? "Starting fresh…" : "Start fresh"}</span>
            </Pill>

            <p className="px-0.5 text-[11px] leading-4 text-faint">
              Start fresh keeps continuity with <code className="font-mono text-muted">{continuationRef}</code>.
            </p>
          </div>

          {error && (
            <p role="alert" className="mt-2 text-[12px] text-danger">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
