// Threebot Custom Theme Package format: dual-mode (light & dark) tokens, structural UI styles,
// bundled sanitized CSS overrides, and canonical Grok Bot ("Sand") theme export/import helpers.
import {
  CUSTOM_CSS_MAX_BYTES,
  IMPORTED_THEME_UI_STYLES,
  isSafeCssVariable,
  normalizeShikiTokenColors,
  utf8ByteLength,
  type ImportedTheme,
  type ImportedThemeUiStyle,
  type ThemePolarity,
  type ThemePreferences,
  type ThreebotCssVariables,
} from "../../../shared/theme-preferences.mts";
import { sanitizeCustomCss } from "./themeCssSanitizer";
import { PALETTES } from "./themes";
import { parseJsonc } from "./vscodeThemeImport";

export const THREEBOT_THEME_PACKAGE_FORMAT = "threebot-theme" as const;
export const THREEBOT_THEME_PACKAGE_VERSION = 2 as const;

export type ThreebotThemePackageDocument = {
  format: typeof THREEBOT_THEME_PACKAGE_FORMAT;
  schemaVersion: typeof THREEBOT_THEME_PACKAGE_VERSION;
  id: string;
  name: string;
  type: ThemePolarity;
  version?: string;
  author?: string;
  description?: string;
  uiStyle?: ImportedThemeUiStyle;
  cssVariables: ThreebotCssVariables;
  modes?: {
    light?: ThreebotCssVariables;
    dark?: ThreebotCssVariables;
  };
  customCss?: string;
  tokenColors?: ImportedTheme["tokenColors"];
  lightTokenColors?: ImportedTheme["lightTokenColors"];
  darkTokenColors?: ImportedTheme["darkTokenColors"];
};

/** Exact Grok Bot ("Sand") light surface, chrome, bubble, shadow, and semantic tokens. */
export const GROKBOT_LIGHT_VARIABLES: Readonly<ThreebotCssVariables> = Object.freeze({
  "--bg-app": "#fcfcfc",
  "--bg-sidebar": "#f5f5f5",
  "--bg-chat": "#fcfcfc",
  "--bg-details": "#fcfcfc",
  "--bg-elevated": "#ffffff",
  "--bg-hover": "#1c1c1c0f",
  "--bg-active": "#1c1c1c14",
  "--bg-card": "#1c1c1c0a",
  "--bg-card-inner": "#ffffff",
  "--bubble-bot": "#1c1c1c0f",
  "--bubble-user": "#1c1c1c",
  "--bubble-user-fg": "#ffffff",
  "--fg": "#1c1c1c",
  "--fg-muted": "#1c1c1cad",
  "--fg-faint": "#1c1c1c75",
  "--border": "#1c1c1c14",
  "--border-strong": "#1c1c1c1f",
  "--accent": "#1680f3",
  "--attention": "#da830e",
  "--danger": "#e72e3b",
  "--success": "#10ab61",
  "--merged": "#7845d7",
  "--pill": "#1c1c1c",
  "--pill-fg": "#ffffff",
  "--pill-soft": "#1c1c1c0f",
  "--overlay": "#00000080",
  "--shadow-pop": "0 10px 20px -3px #1c1c1c1a, 0 4px 6px -4px #1c1c1c1a, 0 0 0 0.5px #1c1c1c14",
  "--file-card-bg": "#ffffff",
  "--file-card-border": "#1c1c1c14",
  "--file-card-tile": "#e6e6e6",
  "--file-card-line": "#b4b4b4",
  "--file-card-grid": "#cbcbcb",
  "--file-card-tile-edge": "#1c1c1c14",
  "--file-card-wave": "#d6d6d6",
  "--file-card-pill": "#1c1c1c0f",
  "--usage-warn": "#da830e",
  "--usage-s1": "#1680f3",
  "--usage-s2": "#f59312",
  "--usage-s3": "#10ab61",
  "--usage-s4": "#e72e3b",
  "--dot-needs-you": "#aa6300",
  "--dot-needs-you-text": "#8a5000",
  "--dot-failed": "#cd2834",
  "--dot-failed-seen": "#b83b44",
  "--dot-failed-text": "#b31f2a",
  "--dot-unread": "#0b6dd3",
  "--dot-unread-text": "#0b6dd3",
  "--sand-bg-pane": "#ffffff",
  "--sand-bg-chrome": "#fcfcfc",
  "--sand-bg-sidebar": "#f5f5f5",
  "--sand-bg-elevated": "#ffffff",
  "--sand-bg-elevated-hover": "#f1f1f1",
  "--sand-bg-primary": "#1c1c1c",
  "--sand-bg-primary-hover": "#363636",
  "--sand-bg-secondary": "#1c1c1c0f",
  "--sand-bg-secondary-hover": "#1c1c1c1a",
  "--sand-border-primary": "#1c1c1c3d",
  "--sand-border-secondary": "#1c1c1c1f",
  "--sand-border-tertiary": "#1c1c1c14",
  "--sand-border-quaternary": "#1c1c1c0f",
  "--sand-border-focus": "#1e86fc",
  "--sand-specular-primary": "#ffffff8f",
  "--sand-specular-secondary": "#ffffff29",
  "--sand-shadow-card": "#1c1c1c09",
  "--sand-shadow-inline-key": "#1c1c1c0f",
  "--sand-shadow-inline": "0 4px 12px -1px #1c1c1c14, 0 2px 4px -2px #1c1c1c0f, 0 0 0 0.5px #1c1c1c1a",
  "--sand-shadow-popover": "0 10px 20px -3px #1c1c1c1a, 0 4px 6px -4px #1c1c1c1a, 0 0 0 0.5px #1c1c1c14",
  "--sand-shadow-modal": "0 20px 32px -5px #1c1c1c1a, 0 8px 12px -6px #1c1c1c1a, 0 0 0 0.5px #1c1c1c14",
  "--sand-accent": "#1680f3",
  "--sand-accent-hover": "#126fd4",
  "--sand-accent-text": "#0b6dd3",
});

/** Exact Grok Bot ("Sand") dark surface, chrome, bubble, shadow, and semantic tokens. */
export const GROKBOT_DARK_VARIABLES: Readonly<ThreebotCssVariables> = Object.freeze({
  "--bg-app": "#121212",
  "--bg-sidebar": "#0e0e0e",
  "--bg-chat": "#121212",
  "--bg-details": "#121212",
  "--bg-elevated": "#1f1f1f",
  "--bg-hover": "#f5f5f50f",
  "--bg-active": "#f5f5f514",
  "--bg-card": "#f5f5f50a",
  "--bg-card-inner": "#252525",
  "--bubble-bot": "#f5f5f50a",
  "--bubble-user": "#f5f5f52e",
  "--bubble-user-fg": "#f5f5f5",
  "--fg": "#f5f5f5",
  "--fg-muted": "#f5f5f5a8",
  "--fg-faint": "#f5f5f561",
  "--border": "#f5f5f50f",
  "--border-strong": "#f5f5f51a",
  "--accent": "#4d9bff",
  "--attention": "#f69412",
  "--danger": "#ff6463",
  "--success": "#00ba69",
  "--merged": "#a582ff",
  "--pill": "#f5f5f5",
  "--pill-fg": "#121212",
  "--pill-soft": "#f5f5f514",
  "--overlay": "#000000b2",
  "--shadow-pop": "0 10px 20px -3px #0000007a, 0 4px 6px -4px #00000052, 0 0 0 0.5px #f5f5f51f",
  "--file-card-bg": "#252525",
  "--file-card-border": "#f5f5f51f",
  "--file-card-tile": "#343434",
  "--file-card-line": "#626262",
  "--file-card-grid": "#535353",
  "--file-card-tile-edge": "#464646",
  "--file-card-wave": "#363636",
  "--file-card-pill": "#393939",
  "--usage-warn": "#f69412",
  "--usage-s1": "#4d9bff",
  "--usage-s2": "#f69412",
  "--usage-s3": "#00ba69",
  "--usage-s4": "#ff6463",
  "--dot-needs-you": "#f69412",
  "--dot-needs-you-text": "#f69412",
  "--dot-failed": "#ff6463",
  "--dot-failed-seen": "#cf5b5a",
  "--dot-failed-text": "#ff7a79",
  "--dot-unread": "#4d9bff",
  "--dot-unread-text": "#4d9bff",
  "--sand-bg-pane": "#161616",
  "--sand-bg-chrome": "#121212",
  "--sand-bg-sidebar": "#0e0e0e",
  "--sand-bg-elevated": "#1f1f1f",
  "--sand-bg-elevated-hover": "#2c2c2c",
  "--sand-bg-primary": "#f5f5f5",
  "--sand-bg-primary-hover": "#dbdbdb",
  "--sand-bg-secondary": "#f5f5f50a",
  "--sand-bg-secondary-hover": "#f5f5f514",
  "--sand-border-primary": "#f5f5f538",
  "--sand-border-secondary": "#f5f5f51a",
  "--sand-border-tertiary": "#f5f5f50f",
  "--sand-border-quaternary": "#f5f5f50a",
  "--sand-border-focus": "#1884fc",
  "--sand-specular-primary": "#ffffff1f",
  "--sand-specular-secondary": "#ffffff08",
  "--sand-shadow-card": "#0000003d",
  "--sand-shadow-inline-key": "#0000003d",
  "--sand-shadow-inline": "0 4px 12px -1px #0000005c, 0 2px 4px -2px #0000003d, 0 0 0 0.5px #f5f5f51a",
  "--sand-shadow-popover": "0 10px 20px -3px #0000007a, 0 4px 6px -4px #00000052, 0 0 0 0.5px #f5f5f51f",
  "--sand-shadow-modal": "0 20px 32px -5px #0000008f, 0 8px 12px -6px #0000005c, 0 0 0 0.5px #f5f5f51f",
  "--sand-accent": "#116dd2",
  "--sand-accent-hover": "#1784fb",
  "--sand-accent-text": "#4d9bff",
});

/** Canonical Threebot Custom Theme Pack representing Grok Bot ("Sand") in both light & dark modes. */
export function createGrokBotThemePackage(overrides?: { id?: string; name?: string; customCss?: string }): ImportedTheme {
  return {
    id: overrides?.id ?? "custom:grokbot-sand",
    name: overrides?.name ?? "Grok Bot (Custom)",
    type: "dark",
    source: "custom",
    version: "1.0.0",
    description: "Adaptive light & dark Sand theme with floating chrome, frosted controls, specular hairlines, and borderless bubbles.",
    uiStyle: "grokbot",
    cssVariables: { ...GROKBOT_DARK_VARIABLES },
    modes: {
      light: { ...GROKBOT_LIGHT_VARIABLES },
      dark: { ...GROKBOT_DARK_VARIABLES },
    },
    ...(overrides?.customCss?.trim() ? { customCss: overrides.customCss } : {}),
    tokenColors: [],
    editorBackground: "#121212",
    editorForeground: "#f5f5f5",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function slugifyCustomId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `custom:${slug || "theme"}`;
}

/** Detect whether a parsed JSON object is a Threebot Custom Theme Pack (vs a VS Code color theme). */
export function isThreebotThemePackage(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw.format === THREEBOT_THEME_PACKAGE_FORMAT) return true;
  if (isRecord(raw.cssVariables)) return true;
  if (isRecord(raw.modes) && (isRecord(raw.modes.light) || isRecord(raw.modes.dark))) return true;
  if (typeof raw.uiStyle === "string" && (IMPORTED_THEME_UI_STYLES as readonly string[]).includes(raw.uiStyle)) return true;
  return false;
}

function collectSafeVars(raw: unknown, warnings: string[], label: string): ThreebotCssVariables {
  const out: ThreebotCssVariables = {};
  if (!isRecord(raw)) return out;
  let dropped = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" && isSafeCssVariable(key, value.trim())) {
      out[key] = value.trim();
    } else {
      dropped++;
    }
  }
  if (dropped > 0) {
    warnings.push(`Ignored ${dropped} unsupported or unsafe CSS variable${dropped === 1 ? "" : "s"} in ${label}.`);
  }
  return out;
}

export type ParseCustomThemePackageResult = {
  theme: ImportedTheme;
  warnings: string[];
};

/**
 * Parse a Threebot Custom Theme Pack (`.json` / `.jsonc`) with support for adaptive light+dark modes,
 * structural `uiStyle` presets, and bundled sanitized CSS overrides.
 */
export function parseCustomThemePackage(
  input: string | Record<string, unknown>,
  options: { id?: string; name?: string } = {},
): ParseCustomThemePackageResult {
  const raw = typeof input === "string" ? parseJsonc<unknown>(input) : input;
  if (!isRecord(raw)) {
    throw new Error("Theme package must be a JSON object.");
  }

  const warnings: string[] = [];
  const baseVars = collectSafeVars(raw.cssVariables, warnings, "cssVariables");
  const lightVars = isRecord(raw.modes) ? collectSafeVars(raw.modes.light, warnings, "modes.light") : {};
  const darkVars = isRecord(raw.modes) ? collectSafeVars(raw.modes.dark, warnings, "modes.dark") : {};

  const hasLight = Object.keys(lightVars).length > 0;
  const hasDark = Object.keys(darkVars).length > 0;
  const hasBase = Object.keys(baseVars).length > 0;
  const rawUiStyle = typeof raw.uiStyle === "string" ? raw.uiStyle.trim() : "";
  const uiStyle: ImportedThemeUiStyle | undefined = (IMPORTED_THEME_UI_STYLES as readonly string[]).includes(rawUiStyle)
    ? (rawUiStyle as ImportedThemeUiStyle)
    : undefined;

  let customCss: string | undefined;
  if (typeof raw.customCss === "string" && raw.customCss.trim().length > 0) {
    if (utf8ByteLength(raw.customCss) > CUSTOM_CSS_MAX_BYTES) {
      throw new Error(`Theme package customCss exceeds the ${CUSTOM_CSS_MAX_BYTES} byte (100 KB) limit.`);
    }
    const sanitized = sanitizeCustomCss(raw.customCss, CUSTOM_CSS_MAX_BYTES);
    if (sanitized.violations.length > 0) {
      warnings.push("Removed unsafe rules from bundled customCss before importing.");
    }
    if (sanitized.css.trim()) customCss = sanitized.css;
  }

  if (!hasBase && !hasLight && !hasDark && !uiStyle && !customCss) {
    throw new Error("Theme package must include cssVariables, modes, uiStyle, or customCss.");
  }

  const explicitType: ThemePolarity | null =
    raw.type === "light" || raw.type === "dark" ? raw.type : null;
  const type: ThemePolarity = explicitType ?? (hasLight && !hasDark ? "light" : "dark");

  const resolvedVars: ThreebotCssVariables = hasBase
    ? baseVars
    : type === "light" && hasLight
      ? { ...lightVars }
      : hasDark
        ? { ...darkVars }
        : { ...lightVars };

  const name =
    (options.name && options.name.trim()) ||
    (typeof raw.name === "string" && raw.name.trim()) ||
    "Custom Theme";

  const rawId =
    (options.id && options.id.trim()) ||
    (typeof raw.id === "string" && raw.id.trim()) ||
    slugifyCustomId(name);
  const id = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(rawId) ? rawId : slugifyCustomId(name);

  const theme: ImportedTheme = {
    id,
    name: name.slice(0, 160),
    type,
    source: "custom",
    ...(uiStyle ? { uiStyle } : {}),
    ...(typeof raw.version === "string" && raw.version.trim() ? { version: raw.version.trim().slice(0, 48) } : {}),
    ...(typeof raw.author === "string" && raw.author.trim() ? { author: raw.author.trim().slice(0, 120) } : {}),
    ...(typeof raw.description === "string" && raw.description.trim() ? { description: raw.description.trim().slice(0, 280) } : {}),
    cssVariables: resolvedVars,
    ...(hasLight || hasDark
      ? {
          modes: {
            ...(hasLight ? { light: lightVars } : {}),
            ...(hasDark ? { dark: darkVars } : {}),
          },
        }
      : {}),
    ...(customCss ? { customCss } : {}),
    tokenColors: normalizeShikiTokenColors(raw.tokenColors),
    ...(Array.isArray(raw.lightTokenColors) ? { lightTokenColors: normalizeShikiTokenColors(raw.lightTokenColors) } : {}),
    ...(Array.isArray(raw.darkTokenColors) ? { darkTokenColors: normalizeShikiTokenColors(raw.darkTokenColors) } : {}),
    ...(resolvedVars["--bg-app"] && /^#[0-9a-f]{3,8}$/i.test(resolvedVars["--bg-app"])
      ? { editorBackground: resolvedVars["--bg-app"] }
      : {}),
    ...(resolvedVars["--fg"] && /^#[0-9a-f]{3,8}$/i.test(resolvedVars["--fg"])
      ? { editorForeground: resolvedVars["--fg"] }
      : {}),
    importedAt: new Date().toISOString(),
  };

  return { theme, warnings };
}

/** Serialize an `ImportedTheme` to a portable Threebot Custom Theme Pack JSON document. */
export function serializeThemePackage(theme: ImportedTheme): string {
  const doc: ThreebotThemePackageDocument = {
    format: THREEBOT_THEME_PACKAGE_FORMAT,
    schemaVersion: THREEBOT_THEME_PACKAGE_VERSION,
    id: theme.id,
    name: theme.name,
    type: theme.type,
    ...(theme.version ? { version: theme.version } : {}),
    ...(theme.author ? { author: theme.author } : {}),
    ...(theme.description ? { description: theme.description } : {}),
    ...(theme.uiStyle ? { uiStyle: theme.uiStyle } : {}),
    cssVariables: theme.cssVariables,
    ...(theme.modes ? { modes: theme.modes } : {}),
    ...(theme.customCss ? { customCss: theme.customCss } : {}),
    ...(theme.tokenColors.length > 0 ? { tokenColors: theme.tokenColors } : {}),
    ...(theme.lightTokenColors && theme.lightTokenColors.length > 0 ? { lightTokenColors: theme.lightTokenColors } : {}),
    ...(theme.darkTokenColors && theme.darkTokenColors.length > 0 ? { darkTokenColors: theme.darkTokenColors } : {}),
  };
  return JSON.stringify(doc, null, 2);
}

const EXPORTED_TOKEN_NAMES = [
  "--bg-app", "--bg-sidebar", "--bg-chat", "--bg-details", "--bg-elevated",
  "--bg-hover", "--bg-active", "--bg-card", "--bg-card-inner",
  "--bubble-bot", "--bubble-user", "--bubble-user-fg",
  "--fg", "--fg-muted", "--fg-faint", "--border", "--border-strong",
  "--accent", "--attention", "--danger", "--success", "--merged",
  "--pill", "--pill-fg", "--pill-soft", "--overlay", "--shadow-pop",
] as const;

/** Build an exportable Custom Theme Pack from the currently active Threebot theme + custom CSS. */
export function exportActiveThemePackage(
  prefs: ThemePreferences,
  options: { dark?: boolean; doc?: Document } = {},
): ImportedTheme {
  const activeImported = prefs.importedThemes.find((t) => t.id === prefs.activeThemeId);
  const bundledCss = [activeImported?.customCss?.trim(), prefs.customCss.trim()].filter(Boolean).join("\n\n");
  const resolvedUiStyle: ImportedThemeUiStyle =
    prefs.uiStyle === "grokbot"
      ? "grokbot"
      : prefs.uiStyle === "default"
        ? "default"
        : activeImported?.uiStyle ?? (prefs.activeThemeId === "grokbot" ? "grokbot" : "default");

  if (activeImported) {
    return {
      ...activeImported,
      source: "custom",
      uiStyle: resolvedUiStyle,
      ...(bundledCss ? { customCss: bundledCss } : {}),
    };
  }

  if (prefs.activeThemeId === "grokbot") {
    return createGrokBotThemePackage({
      id: "custom:grokbot-sand",
      name: "Grok Bot (Custom)",
      ...(bundledCss ? { customCss: bundledCss } : {}),
    });
  }

  const palette = PALETTES.find((p) => p.id === prefs.activeThemeId) ?? PALETTES[0];
  const dark = options.dark ?? (prefs.appearance !== "light");
  const doc = options.doc ?? (typeof document !== "undefined" ? document : undefined);
  const computed = doc?.defaultView?.getComputedStyle(doc.documentElement);
  const cssVariables: ThreebotCssVariables = {};
  if (computed) {
    for (const token of EXPORTED_TOKEN_NAMES) {
      const value = computed.getPropertyValue(token).trim();
      if (value && isSafeCssVariable(token, value)) cssVariables[token] = value;
    }
  }
  if (!cssVariables["--bg-app"]) {
    const [bg, accent] = dark ? palette.dark : (palette.light ?? palette.dark);
    cssVariables["--bg-app"] = bg;
    cssVariables["--accent"] = accent;
  }

  return {
    id: `custom:${palette.id}`,
    name: `${palette.label} (Custom)`,
    type: dark ? "dark" : "light",
    source: "custom",
    uiStyle: resolvedUiStyle,
    cssVariables,
    ...(bundledCss ? { customCss: bundledCss } : {}),
    tokenColors: [],
  };
}
