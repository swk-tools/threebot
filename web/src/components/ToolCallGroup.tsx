import { memo, useId, useMemo, useState } from "react";
import { AlertCircle, ChevronRight, FilePenLine, FileText, Search, Terminal, Wrench } from "lucide-react";
import {
  formatToolGroupSummary,
  orderToolCallsErrorsFirst,
  parseDiffLines,
  SHELL_OUTPUT_TAIL_LINES,
  tailShellOutput,
  type ToolCallCategory,
  type ToolCallSummary,
} from "../lib/toolCalls";
import "./ToolCallGroup.css";

const DIFF_PREVIEW_LIMIT = 80;

export type ToolCallGroupEntry = {
  kind: "tool-group";
  id: string;
  at?: string;
  runId: string | null;
  calls: ToolCallSummary[];
};

function CategoryIcon({ category, failed }: { category: ToolCallCategory; failed: boolean }) {
  if (failed) return <AlertCircle size={14} aria-hidden="true" />;
  switch (category) {
    case "read":
      return <FileText size={13} aria-hidden="true" />;
    case "edit":
      return <FilePenLine size={13} aria-hidden="true" />;
    case "command":
      return <Terminal size={13} aria-hidden="true" />;
    case "search":
      return <Search size={13} aria-hidden="true" />;
    case "tool":
      return <Wrench size={13} aria-hidden="true" />;
  }
}

function DiffPreview({ diff }: { diff: string }) {
  const [showFull, setShowFull] = useState(false);
  const lines = useMemo(() => parseDiffLines(diff), [diff]);
  if (!lines.length) return null;
  const truncated = lines.length > DIFF_PREVIEW_LIMIT;
  const visible = truncated && !showFull ? lines.slice(0, DIFF_PREVIEW_LIMIT) : lines;
  return (
    <div className="tool-diff-wrap">
      <pre className="tool-diff scroll-thin" dir="ltr" aria-label="Diff preview">
        <code>
          {visible.map((line, index) => (
            <span
              key={index}
              className={`tool-diff-line tool-diff-${line.kind}`}
              data-diff-kind={line.kind}
            >
              {line.text}
            </span>
          ))}
        </code>
      </pre>
      {truncated && (
        <button
          type="button"
          className="tool-output-toggle"
          aria-expanded={showFull}
          onClick={() => setShowFull((open) => !open)}
        >
          {showFull ? `Show first ${DIFF_PREVIEW_LIMIT} lines` : `Show full diff (${lines.length} lines)`}
        </button>
      )}
    </div>
  );
}

function ShellOutputPreview({ output }: { output: string }) {
  const [showFull, setShowFull] = useState(false);
  const tailId = useId();
  const sliced = useMemo(() => tailShellOutput(output, SHELL_OUTPUT_TAIL_LINES), [output]);
  if (!sliced.totalLines) return null;
  return (
    <div className="tool-shell-wrap">
      <pre id={tailId} className="tool-shell-output scroll-thin" dir="ltr" data-output-truncated={sliced.truncated && !showFull ? "true" : "false"}>
        <code>{showFull || !sliced.truncated ? sliced.full : sliced.tail}</code>
      </pre>
      {sliced.truncated && (
        <button
          type="button"
          className="tool-output-toggle"
          aria-expanded={showFull}
          aria-controls={tailId}
          onClick={() => setShowFull((open) => !open)}
        >
          {showFull
            ? `Show last ${SHELL_OUTPUT_TAIL_LINES} lines`
            : `Show full output (${sliced.totalLines} lines)`}
        </button>
      )}
    </div>
  );
}

function ToolCallRow({ call, defaultDetailOpen }: { call: ToolCallSummary; defaultDetailOpen: boolean }) {
  const failed = call.status === "failed";
  const hasDiff = Boolean(call.diff && parseDiffLines(call.diff).length > 0);
  const hasOutput = Boolean(call.output && call.output.trim().length > 0);
  const hasError = Boolean(call.error);
  const hasDetail = hasDiff || hasOutput || hasError;
  const [open, setOpen] = useState(defaultDetailOpen);
  const detailId = useId();

  const headerContent = (
    <>
      <span className="tool-row-icon">
        <CategoryIcon category={call.category} failed={failed} />
      </span>
      <span className="tool-row-label" title={call.label}>
        {call.label}
      </span>
      {(call.additions || call.deletions) ? (
        <span className="tool-group-diff-stats" aria-label={`${call.additions ?? 0} additions, ${call.deletions ?? 0} deletions`}>
          {call.additions ? <span className="tool-stat-add">+{call.additions}</span> : null}
          {call.deletions ? <span className="tool-stat-del">-{call.deletions}</span> : null}
        </span>
      ) : null}
      {failed && (
        <span className="tool-row-badge tool-row-badge-failed">
          {typeof call.exitCode === "number" && call.exitCode !== 0 ? `Failed · exit ${call.exitCode}` : "Failed"}
        </span>
      )}
      {hasDetail && (
        <span className="tool-group-chevron" aria-hidden="true">
          <ChevronRight size={13} />
        </span>
      )}
    </>
  );

  return (
    <div className="tool-row" data-tool-id={call.id} data-tool-category={call.category} data-tool-status={call.status}>
      {hasDetail ? (
        <button
          type="button"
          className="tool-row-trigger"
          aria-expanded={open}
          aria-controls={detailId}
          onClick={() => setOpen((value) => !value)}
        >
          {headerContent}
        </button>
      ) : (
        <div className="tool-row-head">{headerContent}</div>
      )}
      {hasDetail && open && (
        <div id={detailId} className="tool-row-detail">
          {hasError && <p className="tool-row-error-text" role="status">{call.error}</p>}
          {hasDiff && call.diff && <DiffPreview diff={call.diff} />}
          {hasOutput && call.output && <ShellOutputPreview output={call.output} />}
        </div>
      )}
    </div>
  );
}

/**
 * Compact expandable summary row for consecutive completed/failed tool calls in the transcript.
 * Errors always surface first, visibly badged and expanded rather than buried under a collapsed toggle.
 */
export const ToolCallGroup = memo(function ToolCallGroup({ entry }: { entry: ToolCallGroupEntry }) {
  const ordered = useMemo(() => orderToolCallsErrorsFirst(entry.calls), [entry.calls]);
  const failedCalls = useMemo(() => ordered.filter((call) => call.status === "failed"), [ordered]);
  const completedCalls = useMemo(() => ordered.filter((call) => call.status !== "failed"), [ordered]);
  const hasErrors = failedCalls.length > 0;
  const errorsOnly = hasErrors && completedCalls.length === 0;

  // Groups with only failed calls open immediately; mixed groups surface errors immediately
  // while keeping completed steps collapsible under the summary toggle.
  const [expanded, setExpanded] = useState(errorsOnly);
  const listId = useId();

  const summary = useMemo(() => formatToolGroupSummary(entry.calls), [entry.calls]);
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const call of entry.calls) {
      additions += call.additions ?? 0;
      deletions += call.deletions ?? 0;
    }
    return { additions, deletions };
  }, [entry.calls]);

  if (!entry.calls.length) return null;

  const primaryCategory = ordered[0].category;
  const showCompleted = expanded && completedCalls.length > 0;
  const showErrorsOnlyList = errorsOnly && expanded;

  return (
    <section
      className="tool-call-group fade-up"
      data-tool-group={entry.id}
      data-tool-group-status={hasErrors ? "error" : "ok"}
      aria-label={hasErrors ? `${summary}, ${failedCalls.length} failed` : summary}
    >
      <button
        type="button"
        className="tool-group-trigger"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="tool-group-icon">
          <CategoryIcon category={primaryCategory} failed={hasErrors} />
        </span>
        <span className="tool-group-summary" title={summary}>
          {summary}
        </span>
        {(totals.additions > 0 || totals.deletions > 0) && (
          <span className="tool-group-diff-stats" aria-label={`${totals.additions} additions, ${totals.deletions} deletions`}>
            {totals.additions > 0 && <span className="tool-stat-add">+{totals.additions}</span>}
            {totals.deletions > 0 && <span className="tool-stat-del">-{totals.deletions}</span>}
          </span>
        )}
        {hasErrors && (
          <span className="tool-error-badge" data-error-count={failedCalls.length}>
            <span className="tool-error-dot" aria-hidden="true" />
            {failedCalls.length} failed
          </span>
        )}
        <span className="tool-group-chevron" aria-hidden="true">
          <ChevronRight size={14} />
        </span>
      </button>

      {/* Mixed group: errors surface first, visibly expanded even while completed steps stay collapsed. */}
      {hasErrors && !errorsOnly && (
        <div className="tool-error-surface" data-tool-error-surface="true">
          {failedCalls.map((call) => (
            <ToolCallRow key={call.id} call={call} defaultDetailOpen={true} />
          ))}
        </div>
      )}

      {/* Controlled expandable region for completed steps (or errors-only groups). */}
      {(showCompleted || showErrorsOnlyList) && (
        <div id={listId} className="tool-group-list">
          {showErrorsOnlyList &&
            failedCalls.map((call) => (
              <ToolCallRow key={call.id} call={call} defaultDetailOpen={true} />
            ))}
          {showCompleted &&
            completedCalls.map((call) => (
              <ToolCallRow
                key={call.id}
                call={call}
                defaultDetailOpen={call.category === "edit" || call.category === "command"}
              />
            ))}
        </div>
      )}
    </section>
  );
});
