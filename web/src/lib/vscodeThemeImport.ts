// VS Code color theme (.json / .jsonc) parser, Threebot CSS custom-property mapper with
// automatic WCAG contrast fallbacks, and Shiki tokenColors extractor.
import {
  normalizeShikiTokenColors,
  type ImportedTheme,
  type ShikiTokenColor,
  type ThemePolarity,
  type ThreebotCssVariables,
} from "../../../shared/theme-preferences.mts";

export const MAX_VSCODE_THEME_JSON_BYTES = 2 * 1024 * 1024;

type Rgba = [r: number, g: number, b: number, a: number];

export type VsCodeRawTheme = {
  name?: unknown;
  type?: unknown;
  colors?: unknown;
  tokenColors?: unknown;
  settings?: unknown;
};

export type ParseVsCodeThemeOptions = {
  id?: string;
  name?: string;
  source?: "vscode" | "openvsx" | "custom";
  extensionId?: string;
  version?: string;
};

export type ParseVsCodeThemeResult = {
  theme: ImportedTheme;
  warnings: string[];
};

export type ShikiThemeRegistration = {
  name: string;
  displayName: string;
  type: ThemePolarity;
  fg: string;
  bg: string;
  colors: Record<string, string>;
  settings: ShikiTokenColor[];
  tokenColors: ShikiTokenColor[];
};

/**
 * Strip `//` and `/* ... *\/` comments and trailing commas from JSONC while keeping
 * string literals (e.g., URLs containing `//`) completely intact.
 */
export function stripJsonc(input: string): string {
  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;

  // Pass 1: strip line & block comments outside double-quoted strings.
  let withoutComments = "";
  let i = 0;
  const len = source.length;
  let inString = false;

  while (i < len) {
    const ch = source[i];
    if (inString) {
      withoutComments += ch;
      if (ch === "\\" && i + 1 < len) {
        withoutComments += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      i++;
      continue;
    }

    if (ch === "/" && i + 1 < len && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }

    if (ch === "/" && i + 1 < len && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && i + 1 < len && source[i + 1] === "/")) {
        if (source[i] === "\n" || source[i] === "\r") withoutComments += source[i];
        i++;
      }
      if (i < len) i += 2;
      continue;
    }

    withoutComments += ch;
    i++;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside double-quoted strings.
  let out = "";
  inString = false;
  i = 0;
  const cleanLen = withoutComments.length;

  while (i < cleanLen) {
    const ch = withoutComments[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < cleanLen) {
        out += withoutComments[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === ",") {
      let lookahead = i + 1;
      while (lookahead < cleanLen && /\s/.test(withoutComments[lookahead])) lookahead++;
      const next = withoutComments[lookahead];
      if (next === "}" || next === "]") {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

export function parseJsonc<T = unknown>(input: string): T {
  const bytes = new TextEncoder().encode(input).byteLength;
  if (bytes > MAX_VSCODE_THEME_JSON_BYTES) {
    throw new Error(`Theme JSON exceeds the ${MAX_VSCODE_THEME_JSON_BYTES} byte limit.`);
  }
  const stripped = stripJsonc(input).trim();
  if (!stripped) throw new Error("Theme JSON is empty.");
  return JSON.parse(stripped) as T;
}

/** Parse `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa` into normalized RGBA channels. */
export function parseHexColor(value: unknown): Rgba | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("#")) return null;
  const hex = trimmed.slice(1);
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex[0] + hex[0], 16);
    const g = Number.parseInt(hex[1] + hex[1], 16);
    const b = Number.parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return [r, g, b, a];
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a];
  }
  return null;
}

function clampByte(n: number): number {
  return Math.round(Math.max(0, Math.min(255, n)));
}

export function formatHex(rgba: Rgba, includeAlpha = false): string {
  const r = clampByte(rgba[0]).toString(16).padStart(2, "0");
  const g = clampByte(rgba[1]).toString(16).padStart(2, "0");
  const b = clampByte(rgba[2]).toString(16).padStart(2, "0");
  if (!includeAlpha && rgba[3] >= 0.996) return `#${r}${g}${b}`;
  const a = clampByte(rgba[3] * 255).toString(16).padStart(2, "0");
  return `#${r}${g}${b}${a}`;
}

/** Alpha-composite `fg` over opaque `bg`. */
export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = Math.max(0, Math.min(1, fg[3]));
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

export function mixRgba(a: Rgba, b: Rgba, t: number): Rgba {
  const ratio = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * ratio,
    a[1] + (b[1] - a[1]) * ratio,
    a[2] + (b[2] - a[2]) * ratio,
    a[3] + (b[3] - a[3]) * ratio,
  ];
}

export function withAlpha(color: Rgba, alpha: number): Rgba {
  return [color[0], color[1], color[2], Math.max(0, Math.min(1, alpha))];
}

function channelLuminance(c: number): number {
  const s = clampByte(c) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: Rgba): number {
  return 0.2126 * channelLuminance(color[0]) + 0.7152 * channelLuminance(color[1]) + 0.0722 * channelLuminance(color[2]);
}

export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const opaqueBg: Rgba = [bg[0], bg[1], bg[2], 1];
  const resolvedFg = fg[3] < 1 ? compositeOver(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(resolvedFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Push `color` toward white (on dark surfaces) or near-black (on light surfaces) until it clears
 * `minContrast` against every supplied surface, returning `{ color, adjusted }`.
 */
export function ensureReadableContrast(
  color: Rgba,
  surfaces: readonly Rgba[],
  minContrast: number,
  polarity: ThemePolarity,
): { color: Rgba; adjusted: boolean } {
  const opaqueBase: Rgba = color[3] < 1 ? compositeOver(color, surfaces[0]) : [color[0], color[1], color[2], 1];
  const passes = (candidate: Rgba) => surfaces.every((surface) => contrastRatio(candidate, surface) >= minContrast);
  if (passes(opaqueBase)) return { color: opaqueBase, adjusted: false };

  const lightTarget: Rgba = [245, 245, 248, 1];
  const darkTarget: Rgba = [18, 18, 24, 1];
  // Prefer the direction natural to the theme polarity, then try the opposite if needed.
  const primaryTarget = polarity === "dark" ? lightTarget : darkTarget;
  const secondaryTarget = polarity === "dark" ? darkTarget : lightTarget;

  for (const target of [primaryTarget, secondaryTarget]) {
    for (let step = 1; step <= 20; step++) {
      const candidate = mixRgba(opaqueBase, target, step / 20);
      if (passes(candidate)) return { color: candidate, adjusted: true };
    }
  }

  const bestTarget =
    contrastRatio(lightTarget, surfaces[0]) >= contrastRatio(darkTarget, surfaces[0])
      ? lightTarget
      : darkTarget;
  return { color: bestTarget, adjusted: true };
}

function pickContrastingText(bg: Rgba, preferred: Rgba | null): { color: Rgba; adjusted: boolean } {
  if (preferred) {
    const resolved = preferred[3] < 1 ? compositeOver(preferred, bg) : preferred;
    if (contrastRatio(resolved, bg) >= 4.5) return { color: resolved, adjusted: false };
  }
  const white: Rgba = [255, 255, 255, 1];
  const ink: Rgba = [17, 17, 22, 1];
  return {
    color: contrastRatio(white, bg) >= contrastRatio(ink, bg) ? white : ink,
    adjusted: preferred !== null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pickColor(colors: Record<string, string>, keys: readonly string[]): Rgba | null {
  for (const key of keys) {
    const raw = colors[key];
    if (!raw) continue;
    const parsed = parseHexColor(raw);
    if (parsed) return parsed;
  }
  return null;
}

function slugifyThemeId(name: string, prefix: "vscode" | "openvsx" | "custom"): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${prefix}:${slug || "custom-theme"}`;
}

function detectPolarity(rawType: unknown, editorBg: Rgba | null): ThemePolarity {
  if (typeof rawType === "string") {
    const normalized = rawType.trim().toLowerCase();
    if (normalized === "light" || normalized === "hclight" || normalized === "vs") return "light";
    if (normalized === "dark" || normalized === "hcdark" || normalized === "hc" || normalized === "vs-dark" || normalized === "hc-black") {
      return "dark";
    }
  }
  if (editorBg) {
    return relativeLuminance(editorBg) > 0.36 ? "light" : "dark";
  }
  return "dark";
}

function extractTokenColors(raw: VsCodeRawTheme): {
  tokenColors: ShikiTokenColor[];
  globalFg: Rgba | null;
  globalBg: Rgba | null;
} {
  let globalFg: Rgba | null = null;
  let globalBg: Rgba | null = null;
  const sourceList = Array.isArray(raw.tokenColors)
    ? raw.tokenColors
    : Array.isArray(raw.settings)
      ? raw.settings
      : [];

  const filtered: unknown[] = [];
  for (const entry of sourceList) {
    if (!isRecord(entry) || !isRecord(entry.settings)) continue;
    if (entry.scope === undefined) {
      if (!globalFg) globalFg = parseHexColor(entry.settings.foreground);
      if (!globalBg) globalBg = parseHexColor(entry.settings.background);
      continue;
    }
    filtered.push(entry);
  }

  return {
    tokenColors: normalizeShikiTokenColors(filtered),
    globalFg,
    globalBg,
  };
}

/**
 * Map a parsed VS Code theme object (or JSONC string) to a Threebot `ImportedTheme`,
 * computing all Threebot surface/text/border/accent CSS variables with WCAG contrast fallbacks
 * and extracting Shiki-compatible `tokenColors`.
 */
export function parseVsCodeTheme(
  input: string | VsCodeRawTheme,
  options: ParseVsCodeThemeOptions = {},
): ParseVsCodeThemeResult {
  const raw: unknown = typeof input === "string" ? parseJsonc(input) : input;
  if (!isRecord(raw)) {
    throw new Error("VS Code theme must be a JSON object.");
  }

  const warnings: string[] = [];
  const rawColors: Record<string, string> = {};
  if (isRecord(raw.colors)) {
    for (const [key, value] of Object.entries(raw.colors)) {
      if (typeof value === "string" && parseHexColor(value)) {
        rawColors[key] = value.trim();
      }
    }
  }

  const { tokenColors, globalFg, globalBg } = extractTokenColors(raw);

  if (Object.keys(rawColors).length === 0 && tokenColors.length === 0) {
    throw new Error("Theme JSON has neither valid `colors` nor `tokenColors`.");
  }
  if (Object.keys(rawColors).length === 0) {
    warnings.push("Theme omitted `colors`; surface palette was synthesized from defaults.");
  }
  if (tokenColors.length === 0) {
    warnings.push("Theme omitted `tokenColors`; code blocks will fall back to built-in syntax colors.");
  }

  const editorBgRaw = pickColor(rawColors, ["editor.background", "panel.background", "sideBar.background"]) ?? globalBg;
  const polarity = detectPolarity(raw.type, editorBgRaw);

  const defaultBg: Rgba = polarity === "dark" ? [18, 18, 26, 1] : [249, 248, 253, 1];
  const defaultFg: Rgba = polarity === "dark" ? [242, 240, 251, 1] : [27, 24, 48, 1];
  const defaultAccent: Rgba = polarity === "dark" ? [96, 165, 250, 1] : [59, 130, 246, 1];

  const bgAppOpaque: Rgba = editorBgRaw
    ? (editorBgRaw[3] < 1 ? compositeOver(editorBgRaw, defaultBg) : [editorBgRaw[0], editorBgRaw[1], editorBgRaw[2], 1])
    : defaultBg;

  const shiftToward: Rgba = polarity === "dark" ? [255, 255, 255, 1] : [0, 0, 0, 1];
  const shiftAway: Rgba = polarity === "dark" ? [0, 0, 0, 1] : [255, 255, 255, 1];

  const resolveSurface = (keys: readonly string[], fallback: Rgba): Rgba => {
    const picked = pickColor(rawColors, keys);
    if (!picked) return fallback;
    return picked[3] < 1 ? compositeOver(picked, bgAppOpaque) : [picked[0], picked[1], picked[2], 1];
  };

  const bgSidebar = resolveSurface(
    ["sideBar.background", "activityBar.background", "panel.background"],
    mixRgba(bgAppOpaque, shiftAway, polarity === "dark" ? 0.14 : 0.03),
  );
  const bgCard = resolveSurface(
    ["panel.background", "sideBar.background", "editorWidget.background"],
    mixRgba(bgAppOpaque, shiftToward, polarity === "dark" ? 0.05 : 0.03),
  );
  const bgElevated = resolveSurface(
    ["editorWidget.background", "menu.background", "quickInput.background", "notifications.background", "dropdown.background"],
    mixRgba(bgAppOpaque, shiftToward, polarity === "dark" ? 0.09 : 0.02),
  );
  const bgInput = resolveSurface(
    ["input.background", "dropdown.background", "editor.background"],
    mixRgba(bgAppOpaque, shiftToward, polarity === "dark" ? 0.06 : 0.01),
  );

  // Foreground with automatic WCAG AA (>= 4.5:1) safety fallback across primary surfaces.
  const rawFg = pickColor(rawColors, ["editor.foreground", "foreground", "sideBar.foreground"]) ?? globalFg ?? defaultFg;
  const fgCheck = ensureReadableContrast(rawFg, [bgAppOpaque, bgElevated, bgCard], 4.5, polarity);
  if (fgCheck.adjusted) {
    warnings.push("Adjusted foreground color to preserve WCAG AA text contrast.");
  }
  const fg = fgCheck.color;

  // Muted foreground (>= 3.5:1 for secondary metadata readability).
  const rawMuted =
    pickColor(rawColors, ["descriptionForeground", "tab.inactiveForeground", "sideBarTitle.foreground", "editorLineNumber.foreground"])
    ?? mixRgba(fg, bgAppOpaque, 0.34);
  const mutedCheck = ensureReadableContrast(rawMuted, [bgAppOpaque, bgElevated], 3.5, polarity);
  if (mutedCheck.adjusted) {
    warnings.push("Adjusted muted text color to keep labels legible.");
  }
  const fgMuted = mutedCheck.color;

  // Faint foreground (>= 2.6:1 for placeholders/hints).
  const rawFaint =
    pickColor(rawColors, ["input.placeholderForeground", "editorLineNumber.foreground"])
    ?? mixRgba(fg, bgAppOpaque, 0.52);
  const fgFaint = ensureReadableContrast(rawFaint, [bgAppOpaque], 2.6, polarity).color;

  // Borders & hairlines.
  const rawBorder = pickColor(rawColors, ["panel.border", "sideBar.border", "editorGroup.border", "input.border", "contrastBorder"]);
  const border = rawBorder
    ? (rawBorder[3] < 0.08 ? withAlpha(fg, 0.12) : rawBorder)
    : withAlpha(fg, polarity === "dark" ? 0.14 : 0.12);
  const borderStrong = rawBorder && rawBorder[3] >= 0.25
    ? mixRgba(compositeOver(rawBorder, bgAppOpaque), fg, 0.18)
    : withAlpha(fg, polarity === "dark" ? 0.24 : 0.22);

  // Hover & active surfaces.
  const hover = pickColor(rawColors, ["list.hoverBackground", "toolbar.hoverBackground"]) ?? withAlpha(fg, 0.07);
  const active = pickColor(rawColors, ["list.activeSelectionBackground", "list.inactiveSelectionBackground"]) ?? withAlpha(fg, 0.12);

  // Accent color (>= 3:1 graphics/link contrast against app & elevated surfaces).
  const rawAccent = pickColor(rawColors, [
    "focusBorder",
    "button.background",
    "textLink.foreground",
    "activityBarBadge.background",
    "badge.background",
    "progressBar.background",
  ]) ?? defaultAccent;
  const accentCheck = ensureReadableContrast(rawAccent, [bgAppOpaque, bgElevated], 3.0, polarity);
  if (accentCheck.adjusted) {
    warnings.push("Adjusted accent color for contrast against the theme background.");
  }
  const accent = accentCheck.color;

  // Pill & user bubble colors with guaranteed button foreground contrast (>= 4.5:1).
  const buttonBgRaw = pickColor(rawColors, ["button.background", "badge.background"]) ?? accent;
  const buttonBg = buttonBgRaw[3] < 1 ? compositeOver(buttonBgRaw, bgAppOpaque) : buttonBgRaw;
  const buttonFgRaw = pickColor(rawColors, ["button.foreground", "badge.foreground"]);
  const pillFg = pickContrastingText(buttonBg, buttonFgRaw).color;

  const bubbleBot = mixRgba(bgElevated, bgCard, 0.35);
  const bubbleUser = buttonBg;
  const bubbleUserFg = pillFg;

  // Semantic accents with >= 3:1 contrast safety.
  const danger = ensureReadableContrast(
    pickColor(rawColors, ["errorForeground", "editorError.foreground", "inputValidation.errorBorder"])
      ?? (polarity === "dark" ? [248, 113, 113, 1] : [220, 38, 38, 1]),
    [bgAppOpaque, bgElevated],
    3.0,
    polarity,
  ).color;
  const success = ensureReadableContrast(
    pickColor(rawColors, ["testing.iconPassed", "gitDecoration.addedResourceForeground", "terminal.ansiGreen"])
      ?? (polarity === "dark" ? [74, 222, 128, 1] : [22, 163, 74, 1]),
    [bgAppOpaque, bgElevated],
    3.0,
    polarity,
  ).color;
  const attention = ensureReadableContrast(
    pickColor(rawColors, ["editorWarning.foreground", "list.warningForeground", "terminal.ansiYellow"])
      ?? (polarity === "dark" ? [251, 146, 60, 1] : [214, 54, 140, 1]),
    [bgAppOpaque, bgElevated],
    3.0,
    polarity,
  ).color;
  const merged = ensureReadableContrast(
    pickColor(rawColors, ["terminal.ansiMagenta", "gitDecoration.submoduleResourceForeground"])
      ?? (polarity === "dark" ? [163, 113, 247, 1] : [130, 80, 223, 1]),
    [bgAppOpaque, bgElevated],
    3.0,
    polarity,
  ).color;

  const focusRing = pickColor(rawColors, ["focusBorder"]) ?? accent;
  const fgMutedHex = formatHex(fgMuted);
  const borderHex = formatHex(border, border[3] < 0.996);

  const cssVariables: ThreebotCssVariables = {
    "--bg-app": formatHex(bgAppOpaque),
    "--bg-sidebar": formatHex(bgSidebar),
    "--bg-chat": formatHex(bgAppOpaque),
    "--bg-details": formatHex(bgCard),
    "--bg-elevated": formatHex(bgElevated),
    "--bg-card": formatHex(bgCard),
    "--bg-card-inner": formatHex(bgInput),
    "--bg-input": formatHex(bgInput),
    "--bg-hover": formatHex(hover, hover[3] < 0.996),
    "--bg-active": formatHex(active, active[3] < 0.996),
    "--bubble-bot": formatHex(bubbleBot),
    "--bubble-user": formatHex(bubbleUser),
    "--bubble-user-fg": formatHex(bubbleUserFg),
    "--fg": formatHex(fg),
    "--fg-muted": fgMutedHex,
    "--muted": fgMutedHex,
    "--fg-faint": formatHex(fgFaint),
    "--border": borderHex,
    "--line": borderHex,
    "--border-strong": formatHex(borderStrong, borderStrong[3] < 0.996),
    "--accent": formatHex(accent),
    "--focus-ring": formatHex(focusRing, focusRing[3] < 0.996),
    "--attention": formatHex(attention),
    "--danger": formatHex(danger),
    "--success": formatHex(success),
    "--merged": formatHex(merged),
    "--pill": formatHex(buttonBg),
    "--pill-fg": formatHex(pillFg),
    "--pill-soft": formatHex(withAlpha(accent, 0.16), true),
    "--code-bg": formatHex(bgInput),
    "--code-fg": formatHex(fg),
  };

  const resolvedName =
    (options.name && options.name.trim()) ||
    (typeof raw.name === "string" && raw.name.trim()) ||
    "Imported VS Code Theme";
  const source = options.source ?? "vscode";
  const id = (options.id && options.id.trim()) || slugifyThemeId(resolvedName, source);

  const theme: ImportedTheme = {
    id,
    name: resolvedName.slice(0, 160),
    type: polarity,
    source,
    ...(options.extensionId ? { extensionId: options.extensionId } : {}),
    ...(options.version ? { version: options.version } : {}),
    cssVariables,
    tokenColors,
    editorBackground: formatHex(bgAppOpaque),
    editorForeground: formatHex(fg),
    importedAt: new Date().toISOString(),
  };

  return { theme, warnings };
}

/**
 * Convert a stored `ImportedTheme` into a Shiki-compatible theme registration object
 * (`ThemeRegistrationRaw` shape) so code blocks can render with the imported theme's tokens.
 */
export function toShikiThemeRegistration(theme: ImportedTheme, activeDark?: boolean): ShikiThemeRegistration {
  const resolvedDark = activeDark ?? (theme.type === "dark");
  const modeVars = resolvedDark ? theme.modes?.dark : theme.modes?.light;
  const mergedVars = modeVars ? { ...theme.cssVariables, ...modeVars } : theme.cssVariables;
  const bg =
    modeVars?.["--code-bg"] ??
    modeVars?.["--bg-app"] ??
    theme.editorBackground ??
    mergedVars["--code-bg"] ??
    mergedVars["--bg-app"] ??
    (resolvedDark ? "#121218" : "#ffffff");
  const fg =
    modeVars?.["--code-fg"] ??
    modeVars?.["--fg"] ??
    theme.editorForeground ??
    mergedVars["--code-fg"] ??
    mergedVars["--fg"] ??
    (resolvedDark ? "#f2f0fb" : "#1b1830");
  const tokens =
    (resolvedDark ? theme.darkTokenColors : theme.lightTokenColors) ??
    theme.tokenColors;
  return {
    name: theme.id,
    displayName: theme.name,
    type: resolvedDark ? "dark" : "light",
    fg,
    bg,
    colors: {
      "editor.background": bg,
      "editor.foreground": fg,
    },
    settings: tokens,
    tokenColors: tokens,
  };
}
