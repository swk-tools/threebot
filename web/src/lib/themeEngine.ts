// Runtime Theme Engine & T3 Code Preference Sync.
// Applies built-in palettes, imported VS Code / Open VSX themes, typography, density,
// per-Bot accent surface tinting, wallpaper overlays, and sanitized custom CSS live with zero flicker.
import { colorHex, isAvatarColor } from "../../../shared/avatar-color.mts";
import {
  BUILTIN_PALETTE_IDS,
  DEFAULT_THEME_PREFERENCES,
  normalizeThemePreferences,
  normalizeTypography,
  normalizeWallpaper,
  sanitizeFontFamily,
  TYPOGRAPHY_BOUNDS,
  type BuiltinPaletteId,
  type ImportedTheme,
  type ThemeAppearance,
  type ThemePreferences,
} from "../../../shared/theme-preferences.mts";
import { CURATED_OPENVSX_THEMES } from "./openVsxThemes";
import { sanitizeCustomCss, type SanitizedCssResult } from "./themeCssSanitizer";
import { DEFAULT_PALETTE, isDarkMode, PALETTES } from "./themes";
import { parseVsCodeTheme, toShikiThemeRegistration, type ShikiThemeRegistration } from "./vscodeThemeImport";

export const CUSTOM_THEME_STYLE_ID = "threebot-custom-theme";
export const RUNTIME_THEME_STYLE_ID = "threebot-theme-runtime";
export const WALLPAPER_LAYER_ID = "threebot-wallpaper-layer";
export const THEME_PREFERENCES_STORAGE_KEY = "threebot.themePreferences.v1";

/** Subset of T3 Code server settings (`server.getSettings` or `server.getConfig().settings`). */
export type T3ThemeSettingsInput = {
  defaultTheme?: unknown;
  defaultAppearance?: unknown;
  appearance?: unknown;
  theme?: unknown;
  fontSize?: unknown;
  uiFontSize?: unknown;
  chatFontSize?: unknown;
  messageFontSize?: unknown;
  codeFontSize?: unknown;
  editorFontSize?: unknown;
  monoFontSize?: unknown;
  fontFamily?: unknown;
  sansFontFamily?: unknown;
  uiFontFamily?: unknown;
  codeFontFamily?: unknown;
  monoFontFamily?: unknown;
  editorFontFamily?: unknown;
  composerFontFamily?: unknown;
  density?: unknown;
  compactMode?: unknown;
  fonts?: {
    sans?: unknown;
    mono?: unknown;
    code?: unknown;
    composer?: unknown;
    uiSize?: unknown;
    chatSize?: unknown;
    codeSize?: unknown;
  };
  typography?: {
    uiFontSize?: unknown;
    chatFontSize?: unknown;
    codeFontSize?: unknown;
    sansFamily?: unknown;
    codeFamily?: unknown;
    composerFamily?: unknown;
  };
  settings?: T3ThemeSettingsInput;
};

export type ApplyThemeOptions = {
  /** Override OS dark-mode check (defaults to `matchMedia("(prefers-color-scheme: dark)").matches`). */
  systemDark?: boolean;
  /** Active Bot's color (palette name like `"teal"` or `"#rrggbb"`) for optional per-Bot accent tinting. */
  activeBotColor?: string | null;
  /** Target Document (defaults to global `document`). */
  doc?: Document;
};

export type AppliedThemeState = {
  dark: boolean;
  palette: string;
  activeImportedTheme: ImportedTheme | null;
  shikiTheme: ShikiThemeRegistration | null;
  cssResult: SanitizedCssResult;
  botAccentTint: string | null;
};

const appliedCustomVarsByRoot = new WeakMap<HTMLElement, Set<string>>();

const RUNTIME_ENGINE_CSS = `
/* Threebot Theme Engine runtime bindings */
body {
  font-family: var(--font-sans);
  font-size: var(--ui-font-size, 14px);
}
.chat-view .bubble {
  font-size: var(--chat-font-size, 15px);
  line-height: calc(var(--chat-font-size, 15px) * 1.52);
}
.md code,
.md pre,
.md-code-block pre {
  font-family: var(--font-mono);
  font-size: var(--code-font-size, 13px);
}
.composer-controls textarea,
.chat-composer textarea {
  font-family: var(--font-composer, var(--font-sans));
}

/* Density modes */
html[data-density="compact"] {
  --density-scale: 0.85;
  --density-gap: 6px;
}
html[data-density="compact"] .chat-view .bubble {
  padding: 7px 12px;
}
html[data-density="compact"] .bot-row {
  min-height: 44px;
  padding-block: 5px;
}
html[data-density="compact"] .chat-header {
  height: 50px;
}
html[data-density="comfortable"] {
  --density-scale: 1;
  --density-gap: 10px;
}

/* Optional per-Bot subtle accent surface tinting */
html[data-bot-accent-tint="true"] .chat-header {
  background: color-mix(in srgb, var(--bot-accent-tint) 10%, var(--bg-chat));
  border-bottom-color: color-mix(in srgb, var(--bot-accent-tint) 24%, var(--border));
}
html[data-bot-accent-tint="true"] .chat-view,
html[data-bot-accent-tint="true"] main {
  background-image: linear-gradient(180deg, color-mix(in srgb, var(--bot-accent-tint) 7%, transparent) 0%, transparent 240px);
}

/* Wallpaper overlay layer */
#${WALLPAPER_LAYER_ID} {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 0;
  opacity: var(--wallpaper-opacity, 0);
  filter: blur(var(--wallpaper-blur, 0px));
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  transition: opacity 160ms ease;
}
html[data-wallpaper-kind="gradient"] #${WALLPAPER_LAYER_ID} {
  background-image: var(--wallpaper-value);
}
html[data-wallpaper-kind="tint"] #${WALLPAPER_LAYER_ID} {
  background-color: var(--wallpaper-value);
}
html[data-wallpaper-kind="image-data"] #${WALLPAPER_LAYER_ID} {
  background-image: var(--wallpaper-image);
}
`.trim();

function isBuiltinPalette(id: string): id is BuiltinPaletteId {
  return (BUILTIN_PALETTE_IDS as readonly string[]).includes(id);
}

function detectSystemDark(doc: Document): boolean {
  const win = doc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (win && typeof win.matchMedia === "function") {
    return win.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return true;
}

function ensureStyleTag(doc: Document, id: string): HTMLStyleElement {
  const existing = doc.getElementById(id);
  if (existing && existing.tagName.toLowerCase() === "style") {
    return existing as HTMLStyleElement;
  }
  const style = doc.createElement("style");
  style.id = id;
  (doc.head ?? doc.documentElement).appendChild(style);
  return style;
}

function resolveBotAccentHex(botColor: string | null | undefined): string | null {
  if (!botColor || typeof botColor !== "string") return null;
  const trimmed = botColor.trim();
  if (!trimmed || trimmed === "black") return null;
  if (isAvatarColor(trimmed) || /^#[0-9a-f]{3}$/i.test(trimmed)) {
    return colorHex(trimmed);
  }
  return null;
}

/**
 * Apply the full `ThemePreferences` state onto the DOM (`documentElement`, runtime `<style>`,
 * wallpaper overlay, and sanitized `<style id="threebot-custom-theme">`) with zero flicker.
 */
export function applyThemePreferences(
  rawPreferences: ThemePreferences,
  options: ApplyThemeOptions = {},
): AppliedThemeState {
  const prefs = normalizeThemePreferences(rawPreferences);
  const doc = options.doc ?? document;
  const root = doc.documentElement;
  const systemDark = options.systemDark ?? detectSystemDark(doc);

  // Ensure shared runtime stylesheet is mounted once.
  const runtimeStyle = ensureStyleTag(doc, RUNTIME_THEME_STYLE_ID);
  if (runtimeStyle.textContent !== RUNTIME_ENGINE_CSS) {
    runtimeStyle.textContent = RUNTIME_ENGINE_CSS;
  }

  // Locate active imported theme when using vscode / openvsx / t3-sync pointing at an imported theme.
  const activeImportedTheme =
    prefs.themeSource === "vscode" || prefs.themeSource === "openvsx" || !isBuiltinPalette(prefs.activeThemeId)
      ? prefs.importedThemes.find((t) => t.id === prefs.activeThemeId) ?? null
      : null;

  const dark = activeImportedTheme
    ? activeImportedTheme.type === "dark"
    : isDarkMode(prefs.appearance, systemDark);

  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
  root.dataset.themeSource = prefs.themeSource;
  root.dataset.themeId = prefs.activeThemeId;
  root.dataset.density = prefs.density;

  // Apply or clear custom CSS variables atomically (diffed against previous set to prevent flicker).
  const previousVars = appliedCustomVarsByRoot.get(root) ?? new Set<string>();
  const nextVars = new Set<string>();
  let resolvedPalette: string;

  if (activeImportedTheme) {
    resolvedPalette = "custom";
    root.dataset.palette = "custom";
    for (const [key, value] of Object.entries(activeImportedTheme.cssVariables)) {
      nextVars.add(key);
      if (root.style.getPropertyValue(key) !== value) {
        root.style.setProperty(key, value);
      }
    }
  } else {
    const requestedPalette = isBuiltinPalette(prefs.activeThemeId) ? prefs.activeThemeId : DEFAULT_PALETTE;
    const paletteInfo = PALETTES.find((p) => p.id === requestedPalette);
    // Dark-only built-in palettes (AMOLED, Graphite) fall back to Midnight in light mode.
    resolvedPalette = dark || paletteInfo?.light ? requestedPalette : "midnight";
    root.dataset.palette = resolvedPalette;
  }

  for (const oldVar of previousVars) {
    if (!nextVars.has(oldVar)) root.style.removeProperty(oldVar);
  }
  appliedCustomVarsByRoot.set(root, nextVars);

  // Typography custom properties.
  const { typography } = prefs;
  root.style.setProperty("--ui-font-size", `${typography.uiFontSize}px`);
  root.style.setProperty("--chat-font-size", `${typography.chatFontSize}px`);
  root.style.setProperty("--code-font-size", `${typography.codeFontSize}px`);
  root.style.setProperty("--font-sans", typography.sansFamily);
  root.style.setProperty("--font-mono", typography.codeFamily);
  root.style.setProperty("--font-composer", typography.composerFamily);

  // Per-Bot accent surface tint.
  const botAccentTint = prefs.perBotAccentTint ? resolveBotAccentHex(options.activeBotColor) : null;
  if (botAccentTint) {
    root.style.setProperty("--bot-accent-tint", botAccentTint);
    root.dataset.botAccentTint = "true";
  } else {
    root.style.removeProperty("--bot-accent-tint");
    delete root.dataset.botAccentTint;
  }

  // Wallpaper overlay.
  const wallpaper = normalizeWallpaper(prefs.wallpaper);
  const existingLayer = doc.getElementById(WALLPAPER_LAYER_ID);
  if (wallpaper.kind === "none") {
    delete root.dataset.wallpaperKind;
    root.style.removeProperty("--wallpaper-opacity");
    root.style.removeProperty("--wallpaper-blur");
    root.style.removeProperty("--wallpaper-value");
    root.style.removeProperty("--wallpaper-image");
    existingLayer?.remove();
  } else {
    root.dataset.wallpaperKind = wallpaper.kind;
    root.style.setProperty("--wallpaper-opacity", String(wallpaper.opacity));
    root.style.setProperty("--wallpaper-blur", `${wallpaper.blur}px`);
    if (wallpaper.kind === "image-data") {
      root.style.setProperty("--wallpaper-image", `url("${wallpaper.value}")`);
      root.style.removeProperty("--wallpaper-value");
    } else {
      root.style.setProperty("--wallpaper-value", wallpaper.value);
      root.style.removeProperty("--wallpaper-image");
    }
    if (!existingLayer && doc.body) {
      const layer = doc.createElement("div");
      layer.id = WALLPAPER_LAYER_ID;
      layer.setAttribute("aria-hidden", "true");
      doc.body.prepend(layer);
    }
  }

  // Sanitized user custom CSS (`<style id="threebot-custom-theme">`).
  const cssResult = sanitizeCustomCss(prefs.customCss);
  const customStyleEl = ensureStyleTag(doc, CUSTOM_THEME_STYLE_ID);
  if (customStyleEl.textContent !== cssResult.css) {
    customStyleEl.textContent = cssResult.css;
  }

  // Keep browser chrome theme-color in sync if meta tag exists.
  const metaTheme = doc.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    const computedBg =
      activeImportedTheme?.cssVariables["--bg-app"] ||
      doc.defaultView?.getComputedStyle(root).getPropertyValue("--bg-app").trim() ||
      (dark ? "#000000" : "#f9f8fd");
    metaTheme.setAttribute("content", computedBg);
  }

  return {
    dark,
    palette: resolvedPalette,
    activeImportedTheme,
    shikiTheme: activeImportedTheme ? toShikiThemeRegistration(activeImportedTheme) : null,
    cssResult,
    botAccentTint,
  };
}

const T3_PALETTE_ALIASES: Record<string, BuiltinPaletteId> = {
  default: "t3",
  t3: "t3",
  "t3-default": "t3",
  "t3-code": "t3",
  t3chat: "t3-chat",
  "t3-chat": "t3-chat",
  amoled: "amoled",
  oled: "amoled",
  graphite: "graphite",
  midnight: "midnight",
  grove: "grove",
  ocean: "ocean",
  ember: "ember",
  iris: "iris",
};

function mapT3Appearance(raw: unknown, fallback: ThemeAppearance): ThemeAppearance {
  if (typeof raw !== "string") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "light") return "light";
  if (normalized === "dark") return "dark";
  if (normalized === "system" || normalized === "auto") return "system";
  return fallback;
}

function readOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim().replace(/px$/i, ""));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Map T3 Code's `defaultTheme`, `defaultAppearance`, and font/density preferences onto Threebot's
 * `ThemePreferences`. When `currentPreferences` is supplied with `matchT3Theme: false`, returns it
 * unchanged so explicit Threebot overrides are preserved.
 */
export function syncFromT3Preferences(
  t3Settings: T3ThemeSettingsInput | null | undefined,
  currentPreferences?: ThemePreferences,
): ThemePreferences {
  const base = currentPreferences
    ? normalizeThemePreferences(currentPreferences)
    : normalizeThemePreferences({ ...DEFAULT_THEME_PREFERENCES, matchT3Theme: true });

  if (currentPreferences && !base.matchT3Theme) {
    return base;
  }

  const raw = t3Settings?.settings && typeof t3Settings.settings === "object" ? t3Settings.settings : t3Settings;
  if (!raw || typeof raw !== "object") return base;

  const appearance = mapT3Appearance(
    raw.defaultAppearance ?? raw.appearance ?? raw.theme,
    base.appearance,
  );

  let activeThemeId = base.activeThemeId;
  const importedThemes = [...base.importedThemes];
  const rawTheme = typeof raw.defaultTheme === "string" ? raw.defaultTheme.trim() : "";

  if (rawTheme) {
    const slug = rawTheme.toLowerCase().replace(/[\s_]+/g, "-");
    if (Object.hasOwn(T3_PALETTE_ALIASES, slug)) {
      activeThemeId = T3_PALETTE_ALIASES[slug];
    } else {
      // Check existing imported themes by id or display name.
      const matchedImported = importedThemes.find(
        (t) => t.id.toLowerCase() === rawTheme.toLowerCase() || t.name.toLowerCase() === rawTheme.toLowerCase(),
      );
      if (matchedImported) {
        activeThemeId = matchedImported.id;
      } else {
        // Check curated Open VSX themes (e.g., "tokyo-night", "Catppuccin Mocha", "dracula").
        const curated = CURATED_OPENVSX_THEMES.find((item) => {
          const itemSlug = item.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
          return (
            item.id.toLowerCase() === rawTheme.toLowerCase() ||
            item.extensionId.toLowerCase() === rawTheme.toLowerCase() ||
            item.displayName.toLowerCase() === rawTheme.toLowerCase() ||
            itemSlug === slug
          );
        });
        if (curated?.offlineTheme) {
          const parsed = parseVsCodeTheme(curated.offlineTheme, {
            id: curated.id,
            name: curated.displayName,
            source: "openvsx",
            extensionId: curated.extensionId,
            version: curated.version,
          }).theme;
          if (!importedThemes.some((t) => t.id === parsed.id)) {
            importedThemes.push(parsed);
          }
          activeThemeId = parsed.id;
        }
      }
    }
  }

  const uiSize = readOptionalNumber(
    raw.typography?.uiFontSize ?? raw.fonts?.uiSize ?? raw.uiFontSize ?? raw.fontSize,
  );
  const chatSize = readOptionalNumber(
    raw.typography?.chatFontSize ?? raw.fonts?.chatSize ?? raw.chatFontSize ?? raw.messageFontSize ?? raw.fontSize,
  );
  const codeSize = readOptionalNumber(
    raw.typography?.codeFontSize ?? raw.fonts?.codeSize ?? raw.codeFontSize ?? raw.editorFontSize ?? raw.monoFontSize,
  );

  const sansRaw = raw.typography?.sansFamily ?? raw.fonts?.sans ?? raw.sansFontFamily ?? raw.uiFontFamily ?? raw.fontFamily;
  const codeRaw = raw.typography?.codeFamily ?? raw.fonts?.code ?? raw.fonts?.mono ?? raw.codeFontFamily ?? raw.monoFontFamily ?? raw.editorFontFamily;
  const composerRaw = raw.typography?.composerFamily ?? raw.fonts?.composer ?? raw.composerFontFamily ?? sansRaw;

  const typography = normalizeTypography({
    uiFontSize: uiSize ?? base.typography.uiFontSize,
    chatFontSize:
      chatSize !== undefined
        ? Math.min(TYPOGRAPHY_BOUNDS.chatFontSize.max, Math.max(TYPOGRAPHY_BOUNDS.chatFontSize.min, chatSize))
        : base.typography.chatFontSize,
    codeFontSize: codeSize ?? base.typography.codeFontSize,
    sansFamily: sanitizeFontFamily(sansRaw, base.typography.sansFamily),
    codeFamily: sanitizeFontFamily(codeRaw, base.typography.codeFamily),
    composerFamily: sanitizeFontFamily(composerRaw, base.typography.composerFamily),
  });

  let density = base.density;
  if (raw.density === "compact" || raw.density === "comfortable") {
    density = raw.density;
  } else if (typeof raw.compactMode === "boolean") {
    density = raw.compactMode ? "compact" : "comfortable";
  }

  return normalizeThemePreferences({
    ...base,
    themeSource: "t3-sync",
    activeThemeId,
    appearance,
    importedThemes,
    typography,
    density,
    matchT3Theme: true,
  });
}

export function loadThemePreferences(storage?: Pick<Storage, "getItem">): ThemePreferences {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    const raw = store?.getItem(THEME_PREFERENCES_STORAGE_KEY);
    if (!raw) return normalizeThemePreferences(DEFAULT_THEME_PREFERENCES);
    return normalizeThemePreferences(JSON.parse(raw));
  } catch {
    return normalizeThemePreferences(DEFAULT_THEME_PREFERENCES);
  }
}

export function saveThemePreferences(
  preferences: ThemePreferences,
  storage?: Pick<Storage, "setItem">,
): ThemePreferences {
  const normalized = normalizeThemePreferences(preferences);
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    store?.setItem(THEME_PREFERENCES_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage may be unavailable in private browsing or test sandboxes.
  }
  return normalized;
}

/**
 * Subscribe to OS color-scheme changes so `appearance: "system"` stays live without flicker.
 * Returns a cleanup function.
 */
export function watchThemePreferences(
  getPreferences: () => ThemePreferences,
  options: Omit<ApplyThemeOptions, "systemDark"> = {},
): () => void {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const mq = win && typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
  const reapply = () => {
    applyThemePreferences(getPreferences(), {
      ...options,
      systemDark: mq ? mq.matches : true,
    });
  };
  reapply();
  if (!mq) return () => {};
  mq.addEventListener("change", reapply);
  return () => mq.removeEventListener("change", reapply);
}
