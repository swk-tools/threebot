import { shortToolName } from "./botMessages";
import type { TurnItem } from "./types";

export type ToolCallCategory = "read" | "edit" | "command" | "search" | "tool";

export type ToolCallSummary = {
  id: string;
  category: ToolCallCategory;
  name: string;
  label: string;
  status: "completed" | "failed";
  at?: string;
  filePath?: string;
  command?: string;
  exitCode?: number | null;
  diff?: string;
  additions?: number;
  deletions?: number;
  output?: string;
  error?: string;
};

export type DiffLine = {
  kind: "hunk" | "add" | "del" | "ctx";
  text: string;
};

export type ShellOutputTail = {
  full: string;
  tail: string;
  totalLines: number;
  truncated: boolean;
  hiddenLines: number;
};

export const SHELL_OUTPUT_TAIL_LINES = 12;

const READ_TOOL_RE = /^(?:read_file|view_file|view_file_outline|view_code_item|open_file|cat|read|list_dir|find_by_name|glob|ls)$|(?:^|_)read_file$/;
const EDIT_TOOL_RE = /^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch|patch_file|str_replace|create_file|update_file|edit|write|notebook_edit)$/;
const COMMAND_TOOL_RE = /^(?:run_command|bash|shell|exec|execute_command|terminal|run_shell_command|command)$/;
const SEARCH_TOOL_RE = /^(?:grep|grep_search|ripgrep|rg|search_files|file_search|search|web_search|search_web|web_fetch|fetch)$/;

function relPath(fileName: string, root: string): string {
  const normalized = fileName.replaceAll("\\", "/");
  const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normRoot && normalized.startsWith(`${normRoot}/`)) return normalized.slice(normRoot.length + 1);
  return normalized.replace(/^\.\//, "");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function rawString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function extractOutputText(item: TurnItem): string | undefined {
  const parts: string[] = [];
  if (typeof item.aggregatedOutput === "string" && item.aggregatedOutput) parts.push(item.aggregatedOutput);
  else if (typeof item.stdout === "string" || typeof item.stderr === "string") {
    if (typeof item.stdout === "string" && item.stdout) parts.push(item.stdout);
    if (typeof item.stderr === "string" && item.stderr) parts.push(item.stderr);
  }
  if (parts.length) return parts.join(parts[0].endsWith("\n") ? "" : "\n");

  const out = item.output ?? item.result;
  if (typeof out === "string") return out || undefined;
  const obj = asRecord(out);
  if (!obj) return undefined;
  if (typeof obj.output === "string" && obj.output) return obj.output;
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    const combined = [typeof obj.stdout === "string" ? obj.stdout : "", typeof obj.stderr === "string" ? obj.stderr : ""].filter(Boolean);
    if (combined.length) return combined.join("\n");
  }
  if (typeof obj.text === "string" && obj.text) return obj.text;
  if (Array.isArray(obj.content)) {
    const texts = obj.content
      .map((block) => asRecord(block)?.text)
      .filter((text): text is string => typeof text === "string" && text.length > 0);
    if (texts.length) return texts.join("\n");
  }
  if (typeof obj.error === "string" && obj.error) return obj.error;
  if (typeof obj.message === "string" && obj.message) return obj.message;
  return undefined;
}

function extractExitCode(item: TurnItem): number | null | undefined {
  if (typeof item.exitCode === "number" && Number.isFinite(item.exitCode)) return item.exitCode;
  const out = asRecord(item.output);
  if (out && typeof out.exitCode === "number" && Number.isFinite(out.exitCode)) return out.exitCode;
  return undefined;
}

function isFailedItem(item: TurnItem, exitCode: number | null | undefined): boolean {
  if (item.status === "failed" || item.status === "error" || item.isError === true) return true;
  if (typeof exitCode === "number" && exitCode !== 0) return true;
  const out = asRecord(item.output);
  if (out && (out.isError === true || out._tag === "OrchestratorMcpFailure" || typeof out.error === "string")) return true;
  return false;
}

function isTerminalToolStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "error";
}

/** Synthesize a clean unified diff from before/after strings when `diffStr` is absent. */
export function synthesizeUnifiedDiff(oldText: string, newText: string): string {
  const splitLines = (value: string) => {
    if (!value) return [];
    const normalized = value.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  };
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (!a.length && !b.length) return "";
  if (!a.length) return [`@@ -0,0 +1,${b.length} @@`, ...b.map((line) => `+${line}`)].join("\n");
  if (!b.length) return [`@@ -1,${a.length} +0,0 @@`, ...a.map((line) => `-${line}`)].join("\n");

  // Trim shared prefix & suffix to keep hunks compact.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (!midA.length && !midB.length) return "";

  const ctxBefore = a.slice(Math.max(0, prefix - 2), prefix);
  const ctxAfter = a.slice(a.length - suffix, Math.min(a.length, a.length - suffix + 2));

  const diffBody: string[] = [];
  for (const line of ctxBefore) diffBody.push(` ${line}`);

  // Use exact LCS for moderately sized edits; fall back to block replace for huge edits.
  const m = midA.length;
  const n = midB.length;
  if (m * n <= 160_000) {
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        diffBody.push(` ${midA[i]}`);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        diffBody.push(`-${midA[i]}`);
        i++;
      } else {
        diffBody.push(`+${midB[j]}`);
        j++;
      }
    }
    while (i < m) diffBody.push(`-${midA[i++]}`);
    while (j < n) diffBody.push(`+${midB[j++]}`);
  } else {
    for (const line of midA) diffBody.push(`-${line}`);
    for (const line of midB) diffBody.push(`+${line}`);
  }

  for (const line of ctxAfter) diffBody.push(` ${line}`);

  const oldStart = Math.max(1, prefix - ctxBefore.length + 1);
  const newStart = oldStart;
  const oldCount = ctxBefore.length + midA.length + ctxAfter.length;
  const newCount = ctxBefore.length + midB.length + ctxAfter.length;
  return [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...diffBody].join("\n");
}

/** Parse a unified diff string into syntax-colored lines (stripping git file header boilerplate). */
export function parseDiffLines(diff: string): DiffLine[] {
  if (!diff.trim()) return [];
  const raw = diff.replace(/\r\n/g, "\n").split("\n");
  if (raw.length > 1 && raw[raw.length - 1] === "") raw.pop();
  const lines: DiffLine[] = [];
  for (const line of raw) {
    if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      continue;
    }
    if (line.startsWith("@@")) lines.push({ kind: "hunk", text: line });
    else if (line.startsWith("+")) lines.push({ kind: "add", text: line });
    else if (line.startsWith("-")) lines.push({ kind: "del", text: line });
    else lines.push({ kind: "ctx", text: line });
  }
  return lines;
}

export function countDiffChanges(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of parseDiffLines(diff)) {
    if (line.kind === "add") additions++;
    else if (line.kind === "del") deletions++;
  }
  return { additions, deletions };
}

/** Return the last N lines of shell output with exact truncation metadata. */
export function tailShellOutput(output: string, limit = SHELL_OUTPUT_TAIL_LINES): ShellOutputTail {
  const normalized = output.replace(/\r\n/g, "\n");
  const trimmedTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmedTrailingNewline) {
    return { full: "", tail: "", totalLines: 0, truncated: false, hiddenLines: 0 };
  }
  const lines = trimmedTrailingNewline.split("\n");
  const totalLines = lines.length;
  if (totalLines <= limit) {
    return { full: trimmedTrailingNewline, tail: trimmedTrailingNewline, totalLines, truncated: false, hiddenLines: 0 };
  }
  const tail = lines.slice(-limit).join("\n");
  return {
    full: trimmedTrailingNewline,
    tail,
    totalLines,
    truncated: true,
    hiddenLines: totalLines - limit,
  };
}

/** Stable ordering that surfaces failed tool calls first while preserving relative order. */
export function orderToolCallsErrorsFirst(calls: readonly ToolCallSummary[]): ToolCallSummary[] {
  const failed: ToolCallSummary[] = [];
  const ok: ToolCallSummary[] = [];
  for (const call of calls) {
    if (call.status === "failed") failed.push(call);
    else ok.push(call);
  }
  return [...failed, ...ok];
}

function pluralize(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

function formatCategoryCount(category: ToolCallCategory, count: number): string {
  switch (category) {
    case "read":
      return `Read ${pluralize(count, "file", "files")}`;
    case "edit":
      return `Edited ${pluralize(count, "file", "files")}`;
    case "command":
      return `Ran ${pluralize(count, "command", "commands")}`;
    case "search":
      return count === 1 ? "1 search" : `${count} searches`;
    case "tool":
      return `Used ${pluralize(count, "tool", "tools")}`;
  }
}

/** Compact summary label for a consecutive group of tool calls (e.g. `"Read 6 files"`, `"Ran 3 commands"`). */
export function formatToolGroupSummary(calls: readonly ToolCallSummary[]): string {
  if (!calls.length) return "";
  const counts = new Map<ToolCallCategory, number>();
  for (const call of calls) {
    counts.set(call.category, (counts.get(call.category) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [category, count] of counts) {
    parts.push(formatCategoryCount(category, count));
  }
  return parts.join(" · ");
}

function errorSummaryOf(item: TurnItem, exitCode: number | null | undefined, output: string | undefined): string | undefined {
  const direct = firstString(
    item.error,
    item.failure?.message,
    asRecord(item.output)?.error,
    asRecord(item.output)?.message,
    item.stderr,
  );
  if (direct) return direct.split(/\r?\n/, 1)[0]?.slice(0, 220);
  if (typeof exitCode === "number" && exitCode !== 0) return `Command exited with code ${exitCode}`;
  if (output) {
    const lastLine = output.trim().split(/\r?\n/).at(-1);
    if (lastLine) return lastLine.slice(0, 220);
  }
  return undefined;
}

/**
 * Normalize a terminal T3 tool-activity `TurnItem` into a `ToolCallSummary` for grouped display.
 * Returns `null` for non-tool items or items still running.
 */
export function toToolCallSummary(item: TurnItem, workspaceRoot: string): ToolCallSummary | null {
  if (!isTerminalToolStatus(item.status)) return null;
  const at = item.completedAt ?? item.startedAt ?? item.updatedAt ?? undefined;

  if (item.type === "command_execution") {
    const inputObj = asRecord(item.input);
    const command = firstString(
      item.command,
      typeof item.input === "string" ? item.input : undefined,
      inputObj?.command,
      inputObj?.CommandLine,
      inputObj?.cmd,
      item.title,
    ) ?? "Command";
    const exitCode = extractExitCode(item);
    const output = extractOutputText(item);
    const failed = isFailedItem(item, exitCode);
    const error = failed ? errorSummaryOf(item, exitCode, output) : undefined;
    return {
      id: item.id,
      category: "command",
      name: "command_execution",
      label: command,
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      command,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
    };
  }

  if (item.type === "file_change") {
    const rawPath = firstString(item.fileName, item.path, item.filePath, item.title) ?? "File";
    const filePath = relPath(rawPath, workspaceRoot);
    const diffStr = firstString(item.diffStr, item.diff, item.patch);
    const oldText = rawString(item.oldStr, item.oldString, item.old_string, item.before);
    const newText = rawString(item.newStr, item.newString, item.new_string, item.after, item.content);
    const diff = diffStr ?? (oldText !== undefined || newText !== undefined ? synthesizeUnifiedDiff(oldText ?? "", newText ?? "") : undefined);
    const counts = diff ? countDiffChanges(diff) : undefined;
    const failed = isFailedItem(item, undefined);
    const output = extractOutputText(item);
    const error = failed ? errorSummaryOf(item, undefined, output) : undefined;
    return {
      id: item.id,
      category: "edit",
      name: "file_change",
      label: filePath,
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      filePath,
      ...(diff ? { diff } : {}),
      ...(counts && (counts.additions > 0 || counts.deletions > 0) ? { additions: counts.additions, deletions: counts.deletions } : {}),
      ...(error ? { error } : {}),
    };
  }

  if (item.type === "file_search" || item.type === "web_search") {
    const inputObj = asRecord(item.input);
    const label = firstString(item.query, item.pattern, inputObj?.query, inputObj?.pattern, item.path, item.title)
      ?? (item.type === "web_search" ? "Web search" : "Search files");
    const output = extractOutputText(item);
    const failed = isFailedItem(item, undefined);
    const error = failed ? errorSummaryOf(item, undefined, output) : undefined;
    return {
      id: item.id,
      category: "search",
      name: item.type,
      label,
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
    };
  }

  if (item.type === "dynamic_tool" || item.type === "tool_call" || item.type === "mcp_tool_call") {
    const rawName = String(item.toolName ?? item.tool ?? item.name ?? "");
    const name = shortToolName(rawName) || "tool";
    const lower = name.toLowerCase();
    const inputObj = asRecord(item.input);
    const exitCode = extractExitCode(item);
    const output = extractOutputText(item);
    const failed = isFailedItem(item, exitCode);
    const error = failed ? errorSummaryOf(item, exitCode, output) : undefined;

    if (READ_TOOL_RE.test(lower)) {
      const rawPath = firstString(
        inputObj?.path,
        inputObj?.file_path,
        inputObj?.filePath,
        inputObj?.AbsolutePath,
        inputObj?.Path,
        inputObj?.target,
        item.fileName,
        item.title,
      ) ?? name;
      const filePath = relPath(rawPath, workspaceRoot);
      return {
        id: item.id,
        category: "read",
        name,
        label: filePath,
        status: failed ? "failed" : "completed",
        ...(at ? { at } : {}),
        filePath,
        ...(error ? { error } : {}),
      };
    }

    if (EDIT_TOOL_RE.test(lower)) {
      const rawPath = firstString(
        inputObj?.path,
        inputObj?.file_path,
        inputObj?.filePath,
        inputObj?.TargetFile,
        inputObj?.Path,
        item.fileName,
        item.title,
      ) ?? name;
      const filePath = relPath(rawPath, workspaceRoot);
      const diffStr = firstString(item.diffStr, item.diff, inputObj?.diff, inputObj?.patch);
      const oldText = rawString(item.oldStr, inputObj?.old_string, inputObj?.oldStr, inputObj?.TargetContent, inputObj?.Target);
      const newText = rawString(item.newStr, inputObj?.new_string, inputObj?.newStr, inputObj?.ReplacementContent, inputObj?.Replacement, inputObj?.content, inputObj?.Content);
      const diff = diffStr ?? (oldText !== undefined || newText !== undefined ? synthesizeUnifiedDiff(oldText ?? "", newText ?? "") : undefined);
      const counts = diff ? countDiffChanges(diff) : undefined;
      return {
        id: item.id,
        category: "edit",
        name,
        label: filePath,
        status: failed ? "failed" : "completed",
        ...(at ? { at } : {}),
        filePath,
        ...(diff ? { diff } : {}),
        ...(counts && (counts.additions > 0 || counts.deletions > 0) ? { additions: counts.additions, deletions: counts.deletions } : {}),
        ...(error ? { error } : {}),
      };
    }

    if (COMMAND_TOOL_RE.test(lower)) {
      const command = firstString(
        inputObj?.command,
        inputObj?.CommandLine,
        inputObj?.cmd,
        typeof item.input === "string" ? item.input : undefined,
        item.title,
      ) ?? name;
      return {
        id: item.id,
        category: "command",
        name,
        label: command,
        status: failed ? "failed" : "completed",
        ...(at ? { at } : {}),
        command,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(output ? { output } : {}),
        ...(error ? { error } : {}),
      };
    }

    if (SEARCH_TOOL_RE.test(lower)) {
      const label = firstString(inputObj?.query, inputObj?.Query, inputObj?.pattern, inputObj?.url, item.title) ?? name;
      return {
        id: item.id,
        category: "search",
        name,
        label,
        status: failed ? "failed" : "completed",
        ...(at ? { at } : {}),
        ...(output ? { output } : {}),
        ...(error ? { error } : {}),
      };
    }

    const label = firstString(item.title, inputObj?.path, inputObj?.query, inputObj?.url) ?? name;
    return {
      id: item.id,
      category: "tool",
      name,
      label,
      status: failed ? "failed" : "completed",
      ...(at ? { at } : {}),
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
    };
  }

  return null;
}
