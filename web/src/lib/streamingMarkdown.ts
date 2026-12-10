// While a Bot streams a long answer, re-parsing all of it on every token is what costs. Its finished
// top-level blocks can be parsed once and kept; only the block still being written re-parses.
// A split is made only where parsing the pieces apart gives exactly what parsing the whole does;
// anything this scanner cannot read for certain ends splitting, and the rest stays one block.

const BLANK = /^[ \t]*$/;
// A fence at column 0 is always top-level: no list item or quote can hold a line that starts there.
// A backtick fence's info string has no backticks; a math fence's meta has no dollar signs.
const FENCE_OPEN = /^(`{3,}|~{3,}|\${2,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,}|\${2,})[ \t]*$/;
// A fence or display math anywhere else sits in a container (or is ambiguous): stop splitting there.
const NESTED_FENCE = /^[ \t>*+\-\d.)]*(?:`{3,}|~{3,}|\$\$)|\\\[/;
// A list item, a thematic break made of * - +, or an indented line: each may continue what came before.
const CONTINUES = /^(?:[ \t]|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/;
// Text whose meaning crosses blank lines: link and footnote definitions (every one has "]:") resolve
// against the whole message, and some HTML blocks (comments, declarations, <pre>, <script>…) run to their own end.
const WHOLE_MESSAGE = /\]:|<!--|<\?|<![a-z]|<!\[CDATA\[|<(?:pre|script|style|textarea)\b/i;

/** Synthetic href/src sentinels produced while streaming incomplete links/images. */
export const INCOMPLETE_LINK_URL = "threebot-incomplete-link";
export const INCOMPLETE_IMAGE_URL = "threebot-incomplete-image";

/**
 * Split Markdown into top-level blocks that render the same apart as together. Joined with blank
 * lines they are the input (minus the blank lines between them). Text that is unsafe to split
 * comes back whole.
 */
export function markdownBlocks(text: string): string[] {
  if (WHOLE_MESSAGE.test(text)) return [text];
  const lines = text.split(/\r?\n/);
  const blocks: string[] = [];
  let start = 0;
  let fence: { char: string; length: number } | null = null;
  let blankRun = -1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    if (BLANK.test(line)) {
      if (blankRun < 0) blankRun = index;
      continue;
    }
    // The first line after blank lines: the block before them is finished if this line cannot continue it.
    if (blankRun > start && !CONTINUES.test(line)) {
      blocks.push(lines.slice(start, blankRun).join("\n"));
      start = index;
    }
    blankRun = -1;
    const open = FENCE_OPEN.exec(line);
    if (open && !open[2].includes(open[1][0] === "`" || open[1][0] === "$" ? open[1][0] : "\n")) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    if (NESTED_FENCE.test(line)) break;
  }
  blocks.push(lines.slice(start).join("\n"));
  return blocks;
}

// ---------- incomplete-markdown stabilization (streaming) ----------

type OpenCodeFence = {
  char: "`" | "~";
  length: number;
  lang: string;
};

type OpenBlockState =
  | { kind: "none"; tailStart: number }
  | { kind: "code"; fence: OpenCodeFence }
  | { kind: "math"; delimiter: string; multiline: boolean; openOffset: number; openLen: number };

const CODE_OR_MATH_OPEN = /^[ \t]*(`{3,}|~{3,}|\${2,})(.*)$/;
const CODE_OR_MATH_CLOSE = /^[ \t]*(`{3,}|~{3,}|\${2,})[ \t]*$/;
const LIST_PREFIX = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const THEMATIC_BREAK = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const WS_CHAR = /\s/;

function scanOpenBlock(text: string): OpenBlockState {
  const lines = text.split(/\r?\n/);
  let offset = 0;
  let tailStart = 0;
  let codeFence: OpenCodeFence | null = null;
  let mathFence: { delimiter: string; startLine: number; openOffset: number; openLen: number } | null = null;
  let bracketMath: { startLine: number; openOffset: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineEnd = offset + line.length;
    const nextOffset = lineEnd + (text[lineEnd] === "\r" ? 2 : 1);

    if (codeFence) {
      const close = CODE_OR_MATH_CLOSE.exec(line);
      if (close && close[1][0] === codeFence.char && close[1].length >= codeFence.length) {
        codeFence = null;
        tailStart = Math.min(nextOffset, text.length);
      }
      offset = nextOffset;
      continue;
    }

    if (mathFence) {
      const close = CODE_OR_MATH_CLOSE.exec(line);
      if (close && close[1][0] === "$" && close[1].length >= mathFence.delimiter.length) {
        mathFence = null;
        tailStart = Math.min(nextOffset, text.length);
      }
      offset = nextOffset;
      continue;
    }

    if (bracketMath) {
      if (line.includes("\\]")) {
        bracketMath = null;
        tailStart = Math.min(nextOffset, text.length);
      }
      offset = nextOffset;
      continue;
    }

    if (BLANK.test(line)) {
      tailStart = Math.min(nextOffset, text.length);
      offset = nextOffset;
      continue;
    }

    const open = CODE_OR_MATH_OPEN.exec(line);
    if (open) {
      const marker = open[1];
      const rest = open[2];
      const ch = marker[0];
      if ((ch === "`" || ch === "~") && !(ch === "`" && rest.includes("`"))) {
        const lang = rest.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        codeFence = { char: ch, length: marker.length, lang };
        offset = nextOffset;
        continue;
      }
      if (ch === "$") {
        // One-line display math `$$x = 1$$` closes on the same line.
        const trimmed = rest.trimEnd();
        const closesInline = trimmed.length >= marker.length && trimmed.endsWith(marker) && !trimmed.endsWith(`\\${marker}`);
        if (!closesInline) {
          const openOffset = offset + line.indexOf(marker);
          mathFence = { delimiter: marker, startLine: i, openOffset, openLen: marker.length };
        }
        offset = nextOffset;
        continue;
      }
    }

    // Backslash display math `\[...` without a closing `\]` on the same line.
    const openBracket = line.lastIndexOf("\\[");
    if (openBracket >= 0 && line.indexOf("\\]", openBracket + 2) === -1) {
      bracketMath = { startLine: i, openOffset: offset + openBracket };
      offset = nextOffset;
      continue;
    }

    offset = nextOffset;
  }

  if (codeFence) return { kind: "code", fence: codeFence };
  if (mathFence) {
    return {
      kind: "math",
      delimiter: mathFence.delimiter,
      multiline: mathFence.startLine < lines.length - 1,
      openOffset: mathFence.openOffset,
      openLen: mathFence.openLen,
    };
  }
  if (bracketMath) {
    return {
      kind: "math",
      delimiter: "\\]",
      multiline: bracketMath.startLine < lines.length - 1,
      openOffset: bracketMath.openOffset,
      openLen: 2,
    };
  }
  return { kind: "none", tailStart };
}

/** Returns `{ lang }` when `text` ends inside an unclosed fenced code block, else `null`. */
export function hasUnclosedCodeFence(text: string): { lang: string } | null {
  const state = scanOpenBlock(text);
  return state.kind === "code" ? { lang: state.fence.lang } : null;
}

function tableColumnCount(line: string): number {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return 0;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  if (!inner.trim()) return 0;
  const cells = inner.split("|");
  return cells.length >= 1 && cells.some((c) => c.trim().length > 0) ? cells.length : 0;
}

function isCompleteTableSeparator(line: string, columns: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return false;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = inner.split("|").map((c) => c.trim());
  return cells.length >= columns && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function isPartialTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && /^\|[\s|:-]*$/.test(trimmed);
}

/** Stabilizes incomplete trailing GFM table separators and dangling pipe rows while streaming. */
function stabilizeIncompleteTable(text: string): string {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return text;

  const lastIdx = lines.length - 1;
  const last = lines[lastIdx];
  const prev = lines[lastIdx - 1];

  // Case 1: header row followed by a partial separator row (`| Name | Value |\n| ---`).
  const headerCols = tableColumnCount(prev);
  if (headerCols >= 1 && isPartialTableSeparator(last) && !isCompleteTableSeparator(last, headerCols)) {
    const fixedHeader = prev.trimEnd().endsWith("|") ? prev : `${prev.trimEnd()} |`;
    const separator = `| ${Array.from({ length: headerCols }, () => "---").join(" | ")} |`;
    lines[lastIdx - 1] = fixedHeader;
    lines[lastIdx] = separator;
    return lines.join("\n");
  }

  // Case 2: complete table followed by a bare lone `|` starting the next row.
  if (lines.length >= 3 && /^[ \t]*\|[ \t]*$/.test(last)) {
    for (let i = lastIdx - 1; i >= 1; i--) {
      const cols = tableColumnCount(lines[i - 1]);
      if (cols >= 1 && isCompleteTableSeparator(lines[i], cols)) {
        lines.pop();
        return lines.join("\n");
      }
      if (!lines[i].trim().startsWith("|")) break;
    }
  }

  return text;
}

/**
 * Replaces an unclosed trailing markdown link `[label](url...` or image `![alt](url...`
 * outside inline code spans with a safe placeholder URL so raw markdown never flickers.
 */
function stabilizeIncompleteLinkOrImage(segment: string): string {
  // Walk linearly so inline code spans and escaped brackets never produce false positives.
  let inCode = 0;
  let lastOpenBracket = -1;
  let lastOpenIsImage = false;
  let pendingParen: { bracketStart: number; isImage: boolean; parenStart: number; depth: number } | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "\\" && inCode === 0) {
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (segment[i + run] === "`") run++;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      i += run - 1;
      continue;
    }
    if (inCode > 0) continue;

    if (pendingParen) {
      if (ch === "(") {
        pendingParen.depth++;
      } else if (ch === ")") {
        pendingParen.depth--;
        if (pendingParen.depth === 0) {
          pendingParen = null;
          lastOpenBracket = -1;
        }
      } else if (ch === "\n") {
        // Multi-line unclosed URL is not a valid link destination.
        pendingParen = null;
      }
      continue;
    }

    if (ch === "!" && segment[i + 1] === "[") {
      lastOpenBracket = i;
      lastOpenIsImage = true;
      i++;
      continue;
    }
    if (ch === "[") {
      lastOpenBracket = i;
      lastOpenIsImage = false;
      continue;
    }
    if (ch === "]" && lastOpenBracket >= 0) {
      if (segment[i + 1] === "(") {
        pendingParen = {
          bracketStart: lastOpenBracket,
          isImage: lastOpenIsImage,
          parenStart: i + 1,
          depth: 1,
        };
        i++;
      } else {
        lastOpenBracket = -1;
      }
    }
  }

  if (inCode === 0 && pendingParen) {
    const sentinel = pendingParen.isImage ? INCOMPLETE_IMAGE_URL : INCOMPLETE_LINK_URL;
    const prefixEnd = pendingParen.bracketStart + (pendingParen.isImage ? 2 : 1);
    const labelEnd = pendingParen.parenStart - 1;
    const rawLabel = segment.slice(prefixEnd, labelEnd);
    const label = pendingParen.isImage ? rawLabel : stabilizeInlineSegment(rawLabel);
    return `${segment.slice(0, prefixEnd)}${label}](${sentinel})`;
  }

  // Unclosed image alt `![loading diagram` at end of stream: turn into placeholder image.
  if (inCode === 0 && lastOpenBracket >= 0 && lastOpenIsImage) {
    const alt = segment.slice(lastOpenBracket + 2);
    if (!alt.includes("\n")) {
      return `${segment.slice(0, lastOpenBracket)}![${alt}](${INCOMPLETE_IMAGE_URL})`;
    }
  }

  return segment;
}

type EmphasisToken = "***" | "**" | "*" | "__" | "_" | "~~";
type OpenEmphasis = { token: EmphasisToken; pos: number };

/**
 * Single-pass linear-time inline stabilizer for unclosed inline code and emphasis markers
 * (`***`, `**`, `*`, `__`, `_`, `~~`) on the active trailing paragraph/segment.
 */
function stabilizeInlineSegment(segment: string): string {
  const input = stabilizeIncompleteLinkOrImage(segment);
  const stack: OpenEmphasis[] = [];
  let openCode: { len: number; pos: number } | null = null;

  let i = 0;
  let atLineStart = true;

  while (i < input.length) {
    // Skip list markers (`- `, `* `, `+ `, `1. `) and thematic breaks at line starts in O(line length).
    if (atLineStart && !openCode) {
      const nl = input.indexOf("\n", i);
      const lineEnd = nl === -1 ? input.length : nl;
      const line = input.slice(i, lineEnd > i && input[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd);
      const breakMatch = THEMATIC_BREAK.exec(line);
      if (breakMatch) {
        i += breakMatch[0].length;
        atLineStart = false;
        continue;
      }
      const listMatch = LIST_PREFIX.exec(line);
      if (listMatch) {
        i += listMatch[0].length;
        atLineStart = false;
        continue;
      }
    }

    const ch = input[i];
    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      atLineStart = false;
    }

    // Escaped characters outside inline code.
    if (ch === "\\" && !openCode) {
      // Skip complete inline `\(...\)` math so `*` and `_` inside formulas don't affect emphasis.
      if (input[i + 1] === "(") {
        const closeIdx = input.indexOf("\\)", i + 2);
        if (closeIdx >= 0) {
          i = closeIdx + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    // Inline code backtick runs.
    if (ch === "`") {
      let run = 1;
      while (input[i + run] === "`") run++;
      if (!openCode) {
        openCode = { len: run, pos: i };
      } else if (openCode.len === run) {
        openCode = null;
      }
      i += run;
      continue;
    }

    if (openCode) {
      i++;
      continue;
    }

    // Skip link/image destination URLs `](...)` so underscores/asterisks in URLs don't open emphasis.
    if (ch === "]" && input[i + 1] === "(") {
      let j = i + 2;
      let depth = 1;
      while (j < input.length && depth > 0) {
        if (input[j] === "\\") { j += 2; continue; }
        if (input[j] === "(") depth++;
        else if (input[j] === ")") depth--;
        j++;
      }
      if (depth === 0) {
        i = j;
        continue;
      }
    }

    // Skip complete inline math `$...$` when it looks like math (no leading/trailing space).
    if (ch === "$" && input[i + 1] !== "$" && input[i + 1] !== undefined && !WS_CHAR.test(input[i + 1])) {
      const prev = i > 0 ? input[i - 1] : "";
      if (!WORD_CHAR.test(prev)) {
        let j = i + 1;
        while (j < input.length && input[j] !== "\n") {
          if (input[j] === "\\") { j += 2; continue; }
          if (input[j] === "$") break;
          j++;
        }
        if (j < input.length && input[j] === "$" && input[j + 1] !== "$" && j > i + 1 && !WS_CHAR.test(input[j - 1])) {
          const body = input.slice(i + 1, j);
          // Only skip if not obviously a price span like `$36 ... $40`.
          if (!/^\d[\d.,]*\s/.test(body)) {
            i = j + 1;
            continue;
          }
        }
      }
    }

    // Strikethrough `~~` (never single `~`, preserving `~5 days`).
    if (ch === "~" && input[i + 1] === "~" && input[i + 2] !== "~") {
      const prev = i > 0 ? input[i - 1] : "";
      const next = input[i + 2] ?? "";
      const canClose = prev !== "" && !WS_CHAR.test(prev);
      const canOpen = next === "" || !WS_CHAR.test(next);
      const matchIdx = canClose ? findLastToken(stack, "~~") : -1;
      if (matchIdx >= 0) stack.splice(matchIdx, 1);
      else if (canOpen) stack.push({ token: "~~", pos: i });
      i += 2;
      continue;
    }

    // Asterisk runs (`*`, `**`, `***`).
    if (ch === "*") {
      let run = 1;
      while (input[i + run] === "*") run++;
      const prev = i > 0 ? input[i - 1] : "";
      const next = input[i + run] ?? "";
      const canClose = prev !== "" && !WS_CHAR.test(prev);
      const canOpen = next === "" || !WS_CHAR.test(next);

      if (run === 3) {
        const idx3 = canClose ? findLastToken(stack, "***") : -1;
        if (idx3 >= 0) {
          stack.splice(idx3, 1);
        } else if (canClose && findLastToken(stack, "**") >= 0 && findLastToken(stack, "*") >= 0) {
          stack.splice(findLastToken(stack, "**"), 1);
          stack.splice(findLastToken(stack, "*"), 1);
        } else if (canClose && findLastToken(stack, "**") >= 0) {
          stack.splice(findLastToken(stack, "**"), 1);
          if (canOpen) stack.push({ token: "*", pos: i + 2 });
        } else if (canClose && findLastToken(stack, "*") >= 0) {
          stack.splice(findLastToken(stack, "*"), 1);
          if (canOpen) stack.push({ token: "**", pos: i + 1 });
        } else if (canOpen) {
          stack.push({ token: "***", pos: i });
        }
      } else if (run === 2) {
        const idx2 = canClose ? findLastToken(stack, "**") : -1;
        const idx3 = idx2 < 0 && canClose ? findLastToken(stack, "***") : -1;
        if (idx2 >= 0) {
          stack.splice(idx2, 1);
        } else if (idx3 >= 0) {
          stack[idx3] = { token: "*", pos: stack[idx3].pos };
        } else if (canOpen) {
          stack.push({ token: "**", pos: i });
        }
      } else if (run === 1) {
        const idx1 = canClose ? findLastToken(stack, "*") : -1;
        const idx3 = idx1 < 0 && canClose ? findLastToken(stack, "***") : -1;
        if (idx1 >= 0) {
          stack.splice(idx1, 1);
        } else if (idx3 >= 0) {
          stack[idx3] = { token: "**", pos: stack[idx3].pos };
        } else if (canOpen) {
          stack.push({ token: "*", pos: i });
        }
      }
      i += run;
      continue;
    }

    // Underscore runs (`_`, `__`), strictly respecting word boundaries so `my_var_name` stays literal.
    if (ch === "_") {
      let run = 1;
      while (input[i + run] === "_") run++;
      const prev = i > 0 ? input[i - 1] : "";
      const next = input[i + run] ?? "";
      const prevWord = prev !== "" && WORD_CHAR.test(prev);
      const nextWord = next !== "" && WORD_CHAR.test(next);
      const canClose = prev !== "" && !WS_CHAR.test(prev) && !nextWord;
      const canOpen = !prevWord && (next === "" || !WS_CHAR.test(next));

      if (run === 2) {
        const idx2 = canClose ? findLastToken(stack, "__") : -1;
        if (idx2 >= 0) stack.splice(idx2, 1);
        else if (canOpen) stack.push({ token: "__", pos: i });
      } else if (run === 1) {
        const idx1 = canClose ? findLastToken(stack, "_") : -1;
        if (idx1 >= 0) stack.splice(idx1, 1);
        else if (canOpen) stack.push({ token: "_", pos: i });
      }
      i += run;
      continue;
    }

    i++;
  }

  // Case 1: unclosed inline code span.
  if (openCode) {
    const body = input.slice(openCode.pos + openCode.len);
    if (!body.trim()) {
      // Bare trailing backtick(s) with no code text yet: strip to avoid literal flicker.
      return input.slice(0, openCode.pos);
    }
    const closer = "`".repeat(openCode.len);
    const pad = body.endsWith("`") ? " " : "";
    return `${input}${pad}${closer}`;
  }

  // Case 2: unclosed emphasis / strikethrough tokens.
  if (stack.length === 0) return input;

  let result = input;
  // Strip any dangling trailing openers that have no visible content after them yet (e.g. `"Hello **"`).
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    const after = result.slice(top.pos + top.token.length);
    if (!after.trim()) {
      result = result.slice(0, top.pos);
      stack.pop();
    } else {
      break;
    }
  }

  if (stack.length === 0) return result;

  // Insert closing delimiters before trailing whitespace so CommonMark parses `"**very "` as `<strong>very</strong> `.
  const trailingWsMatch = /[ \t]+$/.exec(result);
  const trailingWs = trailingWsMatch ? trailingWsMatch[0] : "";
  const core = trailingWs ? result.slice(0, -trailingWs.length) : result;
  let closing = "";
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    closing += stack[idx].token;
  }
  return `${core}${closing}${trailingWs}`;
}

function findLastToken(stack: readonly OpenEmphasis[], token: EmphasisToken): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].token === token) return i;
  }
  return -1;
}

/**
 * Self-healing streaming markdown stabilizer (`remend`-style): auto-closes unfinished
 * code fences, display math, GFM table separators, inline links/images, inline code,
 * and emphasis markers in linear time so raw markdown delimiters never flicker during
 * token-by-token streaming. Complete markdown is returned unchanged.
 */
export function stabilizeIncompleteMarkdown(text: string): string {
  if (!text || !text.trim()) return text;

  const blockState = scanOpenBlock(text);
  if (blockState.kind === "code") {
    const closing = blockState.fence.char.repeat(blockState.fence.length);
    return text.endsWith("\n") ? `${text}${closing}` : `${text}\n${closing}`;
  }
  if (blockState.kind === "math") {
    const body = text.slice(blockState.openOffset + blockState.openLen);
    if (!body.trim()) return text.slice(0, blockState.openOffset);
    if (blockState.multiline) {
      return text.endsWith("\n") ? `${text}${blockState.delimiter}` : `${text}\n${blockState.delimiter}`;
    }
    return `${text}${blockState.delimiter}`;
  }

  const withTable = stabilizeIncompleteTable(text);
  const start = Math.min(blockState.tailStart, withTable.length);
  const prefix = withTable.slice(0, start);
  const tail = withTable.slice(start);
  if (!tail) return withTable;
  return prefix + stabilizeInlineSegment(tail);
}
