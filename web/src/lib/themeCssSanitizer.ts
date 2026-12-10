// Strict client-side Custom CSS sanitizer for `<style id="threebot-custom-theme">`.
// Enforces the 100 KB byte cap and strips/rejects `@import`, external `url(...)` exfil vectors,
// `javascript:`, `expression(`, `-moz-binding`, `behavior:`, and `</style>` breakout sequences.
import { CUSTOM_CSS_MAX_BYTES, utf8ByteLength } from "../../../shared/theme-preferences.mts";

export type CssSanitizeViolationCode =
  | "size-limit"
  | "style-breakout"
  | "at-import"
  | "external-url"
  | "unsafe-data-uri"
  | "javascript-uri"
  | "expression"
  | "moz-binding"
  | "behavior";

export type CssSanitizeViolation = {
  code: CssSanitizeViolationCode;
  message: string;
};

export type SanitizedCssResult = {
  css: string;
  ok: boolean;
  rejected: boolean;
  bytes: number;
  maxBytes: number;
  violations: CssSanitizeViolation[];
};

const SAFE_DATA_IMAGE_URI = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

/**
 * Decode CSS backslash escapes (e.g. `\69` -> `i`, `\75 rl` -> `url`) to a fixed point so nested
 * escapes like `@\5c 69mport` or `\5c 75rl(...)` cannot survive as live escapes for the browser.
 * Strips any residual backslashes outside string literals so obfuscated escapes never pass through.
 */
function decodeCssEscapes(input: string): string {
  const once = (source: string) =>
    source.replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f])/g, (_match, hex?: string, literal?: string) => {
      if (hex) {
        const codePoint = Number.parseInt(hex, 16);
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return "\uFFFD";
        return String.fromCodePoint(codePoint);
      }
      return literal ?? "";
    });
  let current = input;
  for (let pass = 0; pass < 16; pass++) {
    const next = once(current);
    if (next === current) break;
    current = next;
  }
  // Defense-in-depth: strip any residual backslash outside quoted string literals so deeply nested
  // escape chains (>16 levels) can never leave a live CSS escape behind.
  let out = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < current.length; i++) {
    const ch = current[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "\\") continue;
    out += ch;
  }
  return out;
}

function unquoteCssValue(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Strip CSS comments (`/* ... *\/`) while keeping string literals intact, used for canonical checks
 * and removing obfuscated comment splits like `exp/*x*\/ression(`.
 */
function stripCssComments(input: string): string {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | null = null;
  while (i < input.length) {
    const ch = input[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < input.length) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      if (i < input.length) i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Find matching closing `)` for a CSS function call starting at `openParenIndex`, respecting quotes & escapes. */
function findMatchingParen(source: string, openParenIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openParenIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\" && i + 1 < source.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Sanitize user-authored CSS before mounting inside `<style id="threebot-custom-theme">`.
 * - Hard-rejects inputs over 100 KB (`rejected: true`, `css: ""`).
 * - Strips dangerous directives/functions/breakouts and reports structured warnings.
 */
export function sanitizeCustomCss(input: string, maxBytes = CUSTOM_CSS_MAX_BYTES): SanitizedCssResult {
  const raw = typeof input === "string" ? input : "";
  const bytes = utf8ByteLength(raw);
  const violations: CssSanitizeViolation[] = [];
  const seenCodes = new Set<CssSanitizeViolationCode>();
  const addViolation = (code: CssSanitizeViolationCode, message: string) => {
    if (seenCodes.has(code)) return;
    seenCodes.add(code);
    violations.push({ code, message });
  };

  if (bytes > maxBytes) {
    addViolation("size-limit", `Custom CSS exceeds the ${Math.round(maxBytes / 1024)} KB limit (${bytes.toLocaleString()} bytes).`);
    return {
      css: "",
      ok: false,
      rejected: true,
      bytes,
      maxBytes,
      violations,
    };
  }

  if (!raw.trim()) {
    return { css: "", ok: true, rejected: false, bytes, maxBytes, violations: [] };
  }

  // 1. Strip NUL characters and any `</style>` (or `<style`) HTML breakout sequences BEFORE comment stripping
  //    because HTML parsers close `<style>` even inside CSS comments! Loop to fixed point so nested
  //    smuggling like `</st</style>yle>` cannot reassemble a breakout tag.
  let css = raw.replace(/\0/g, "");
  const stripStyleBreakouts = (source: string, label: string): string => {
    let next = source;
    for (let pass = 0; pass < 8; pass++) {
      const cleaned = next.replace(/<\/?\s*style\b[^>]*>?/gi, "").replace(/<\/\s*style/gi, "");
      if (cleaned === next) break;
      addViolation("style-breakout", label);
      next = cleaned;
    }
    return next;
  };
  css = stripStyleBreakouts(css, "Removed `<style>` / `</style>` breakout sequence.");

  // 2–3. Strip CSS comments and canonicalize backslash escapes to a fixed point together so
  //      interleaved smuggling like `@\5c /*x*/69mport` or `\5c 75rl(...)` cannot reassemble.
  for (let pass = 0; pass < 8; pass++) {
    const next = decodeCssEscapes(stripCssComments(css));
    if (next === css) break;
    css = next;
  }

  // Re-check style breakout after comment & escape normalization (e.g. `</\73tyle>`).
  css = stripStyleBreakouts(css, "Removed obfuscated `</style>` breakout sequence.");

  // 4. Strip `@import` rules to fixed point (prevents nested `@imp@import ;ort` reassembly).
  for (let pass = 0; pass < 8; pass++) {
    const cleaned = css.replace(/@import\b[^;\r\n]*(?:;|\r?\n|$)/gi, "");
    if (cleaned === css) break;
    addViolation("at-import", "Removed `@import` rule (external stylesheet loading is blocked).");
    css = cleaned;
  }

  // 5. Inspect every `url(...)`, `src(...)`, `image-set(...)`, and `-webkit-image-set(...)` call.
  //    Only `data:image/(png|jpeg|jpg|webp|gif|avif);base64,...` is allowed inside `url(...)`.
  const sanitizeUrlCalls = (source: string): string => {
    let result = "";
    let cursor = 0;
    const fnPattern = /(?:-webkit-image-set|\b(?:url|src|image-set))\s*\(/gi;
    fnPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fnPattern.exec(source)) !== null) {
      const fnName = match[0].replace(/\s*\($/, "").toLowerCase();
      const start = match.index;
      const openParen = match.index + match[0].length - 1;
      const closeParen = findMatchingParen(source, openParen);
      result += source.slice(cursor, start);

      if (closeParen === -1) {
        addViolation("external-url", `Removed malformed \`${fnName}(...)\` reference.`);
        cursor = source.length;
        break;
      }

      const inner = source.slice(openParen + 1, closeParen);
      if (fnName === "image-set" || fnName === "-webkit-image-set") {
        // image-set() can contain bare string URLs like image-set("https://evil/a.png" 1x).
        // Recursively block any external/unsafe URLs inside it; if anything other than safe data images appears, drop it.
        const urls = [...inner.matchAll(/(['"])(.*?)\1/g)].map((m) => m[2].replace(/\s+/g, ""));
        const allSafe = urls.length > 0 && urls.every((u) => SAFE_DATA_IMAGE_URI.test(u));
        if (!allSafe || /https?:|\/\//i.test(inner)) {
          addViolation("external-url", "Blocked external URL inside `image-set()`.");
          result += "none";
        } else {
          result += source.slice(start, closeParen + 1);
        }
        cursor = closeParen + 1;
        fnPattern.lastIndex = cursor;
        continue;
      }

      const candidate = unquoteCssValue(inner).replace(/[\s\u0000-\u001f]+/g, "");
      if (!candidate) {
        result += "none";
      } else if (/^(?:javascript|vbscript):/i.test(candidate)) {
        addViolation("javascript-uri", "Blocked `javascript:` URI inside `url()`.");
        result += "none";
      } else if (SAFE_DATA_IMAGE_URI.test(candidate)) {
        result += `url("${candidate}")`;
      } else if (/^data:/i.test(candidate)) {
        addViolation("unsafe-data-uri", "Blocked non-raster `data:` URI (only base64 PNG/JPEG/WebP/GIF/AVIF images are allowed).");
        result += "none";
      } else {
        addViolation("external-url", "Blocked external or remote `url(...)` reference.");
        result += "none";
      }

      cursor = closeParen + 1;
      fnPattern.lastIndex = cursor;
    }
    result += source.slice(cursor);
    return result;
  };
  css = sanitizeUrlCalls(css);

  // 6. Strip `expression(...)` calls (legacy IE script execution).
  const stripExpressionCalls = (source: string): string => {
    let result = "";
    let cursor = 0;
    const exprPattern = /\bexpression\s*\(/gi;
    let match: RegExpExecArray | null;
    while ((match = exprPattern.exec(source)) !== null) {
      addViolation("expression", "Blocked legacy `expression()` CSS function.");
      result += source.slice(cursor, match.index);
      const openParen = match.index + match[0].length - 1;
      const closeParen = findMatchingParen(source, openParen);
      result += "initial";
      cursor = closeParen === -1 ? source.length : closeParen + 1;
      exprPattern.lastIndex = cursor;
    }
    result += source.slice(cursor);
    return result;
  };
  css = stripExpressionCalls(css);

  // 7. Strip `-moz-binding` and `behavior:` declarations.
  const mozBindingPattern = /(?:^|[;{]\s*)-moz-binding\s*:[^;}]*(?:;|$)?/gi;
  if (mozBindingPattern.test(css)) {
    addViolation("moz-binding", "Blocked `-moz-binding` CSS property.");
    css = css.replace(/(^|[;{])\s*-moz-binding\s*:[^;}]*;?/gi, "$1");
  }
  if (/-moz-binding/i.test(css)) {
    addViolation("moz-binding", "Blocked `-moz-binding` CSS reference.");
    css = css.replace(/-moz-binding/gi, "invalid-prop");
  }

  const behaviorPattern = /(^|[;{])\s*behavior\s*:[^;}]*;?/gi;
  if (behaviorPattern.test(css)) {
    addViolation("behavior", "Blocked legacy `behavior:` CSS property.");
    css = css.replace(behaviorPattern, "$1");
  }

  // 8. Strip any remaining `javascript:` or `vbscript:` tokens anywhere in CSS.
  const jsProtoPattern = /(?:javascript|vbscript)\s*:/gi;
  if (jsProtoPattern.test(css)) {
    addViolation("javascript-uri", "Blocked `javascript:` URI in custom CSS.");
    css = css.replace(jsProtoPattern, "blocked:");
  }

  // 9. Final hard defense-in-depth assertion: never allow `</style` or `@import` to survive transformations.
  css = stripStyleBreakouts(css, "Removed residual `</style` sequence.");
  for (let pass = 0; pass < 8; pass++) {
    const cleaned = css.replace(/@import\b[^;\r\n]*(?:;|\r?\n|$)/gi, "");
    if (cleaned === css) break;
    addViolation("at-import", "Removed residual `@import` rule.");
    css = cleaned;
  }

  const finalCss = css.trim();
  const finalBytes = utf8ByteLength(finalCss);
  if (finalBytes > maxBytes) {
    addViolation("size-limit", `Sanitized CSS exceeds the ${Math.round(maxBytes / 1024)} KB limit.`);
    return { css: "", ok: false, rejected: true, bytes: finalBytes, maxBytes, violations };
  }

  return {
    css: finalCss,
    ok: violations.length === 0,
    rejected: false,
    bytes,
    maxBytes,
    violations,
  };
}
