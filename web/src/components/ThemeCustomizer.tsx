import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import clsx from "clsx";
import {
  AlertTriangle,
  Check,
  Code2,
  Download,
  Image as ImageIcon,
  Monitor,
  Moon,
  Palette,
  RotateCcw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  Type,
  Upload,
} from "lucide-react";
import {
  CODE_FONT_PRESETS,
  CUSTOM_CSS_MAX_BYTES,
  DEFAULT_THEME_TYPOGRAPHY,
  MAX_WALLPAPER_VALUE_BYTES,
  SANS_FONT_PRESETS,
  TYPOGRAPHY_BOUNDS,
  WALLPAPER_PRESETS,
  normalizeThemePreferences,
  type ImportedTheme,
  type ThemeAppearance,
  type ThemeDensity,
  type ThemePreferences,
  type ThemeWallpaper,
} from "../../../shared/theme-preferences.mts";
import {
  CURATED_OPENVSX_THEMES,
  installOpenVsxTheme,
  searchCuratedOpenVsxThemes,
  searchOpenVsxThemes,
  type OpenVsxCatalogItem,
} from "../lib/openVsxThemes";
import { sanitizeCustomCss } from "../lib/themeCssSanitizer";
import {
  applyThemePreferences,
  loadThemePreferences,
  saveThemePreferences,
  syncFromT3Preferences,
  type T3ThemeSettingsInput,
} from "../lib/themeEngine";
import { PALETTES } from "../lib/themes";
import { parseVsCodeTheme } from "../lib/vscodeThemeImport";
import { Group, Row, Select } from "./SettingsParts";
import { IconButton, Pill, Spinner, Switch } from "./ui";

export type ThemeCustomizerProps = {
  /** Controlled preferences; omit to manage state locally with localStorage persistence. */
  preferences?: ThemePreferences;
  /** Called whenever the user changes any theme preference. */
  onChange?: (next: ThemePreferences) => void;
  /** Latest T3 Code settings snapshot (e.g. from `server.getSettings` / `server.getConfig().settings`). */
  t3Settings?: T3ThemeSettingsInput | null;
  /** Active Bot's color name or hex for live per-Bot accent tint previews. */
  activeBotColor?: string | null;
  /** Override fetch implementation (used by tests and custom transports). */
  fetchImpl?: typeof fetch;
  /** Automatically apply preferences to the document on change (default true). */
  applyLive?: boolean;
};

const COMPOSER_FONT_OPTIONS: readonly (readonly [string, string])[] = [
  ...SANS_FONT_PRESETS.map((p): [string, string] => [p.value, p.label]),
  ...CODE_FONT_PRESETS.map((p): [string, string] => [p.value, `${p.label} (Mono)`]),
];

const SANS_FONT_OPTIONS: readonly (readonly [string, string])[] = SANS_FONT_PRESETS.map((p): [string, string] => [p.value, p.label]);
const CODE_FONT_OPTIONS: readonly (readonly [string, string])[] = CODE_FONT_PRESETS.map((p): [string, string] => [p.value, p.label]);

const APPEARANCE_CHOICES: readonly { id: ThemeAppearance; label: string; icon: "system" | "light" | "dark" }[] = [
  { id: "system", label: "System", icon: "system" },
  { id: "light", label: "Light", icon: "light" },
  { id: "dark", label: "Dark", icon: "dark" },
];

const DENSITY_CHOICES: readonly { id: ThemeDensity; label: string; hint: string }[] = [
  { id: "comfortable", label: "Comfortable", hint: "Balanced spacing for reading" },
  { id: "compact", label: "Compact", hint: "Tighter rows and bubbles" },
];

function formatKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function ThemeCustomizer({
  preferences,
  onChange,
  t3Settings = null,
  activeBotColor = null,
  fetchImpl,
  applyLive = true,
}: ThemeCustomizerProps) {
  const [internalPrefs, setInternalPrefs] = useState<ThemePreferences>(() =>
    preferences ? normalizeThemePreferences(preferences) : loadThemePreferences(),
  );
  const prefs = preferences ? normalizeThemePreferences(preferences) : internalPrefs;

  const commit = (updater: (current: ThemePreferences) => ThemePreferences) => {
    const next = normalizeThemePreferences(updater(prefs));
    if (!preferences) {
      setInternalPrefs(next);
      saveThemePreferences(next);
    }
    onChange?.(next);
    if (applyLive) {
      applyThemePreferences(next, { activeBotColor });
    }
  };

  useEffect(() => {
    if (!applyLive) return;
    applyThemePreferences(prefs, { activeBotColor });
  }, [prefs, activeBotColor, applyLive]);

  // Open VSX search state
  const [searchQuery, setSearchQuery] = useState("");
  const [catalog, setCatalog] = useState<OpenVsxCatalogItem[]>(() => [...CURATED_OPENVSX_THEMES]);
  const [searching, setSearching] = useState(false);
  const [offlineMode, setOfflineMode] = useState(false);
  const [searchMessage, setSearchMessage] = useState("");
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installError, setInstallError] = useState("");

  // VS Code JSON / JSONC paste & drop state
  const [jsonDraft, setJsonDraft] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [importError, setImportError] = useState("");
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [importSuccess, setImportSuccess] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const [wallpaperError, setWallpaperError] = useState("");

  const cssId = useId();
  const jsonId = useId();
  const uiSizeId = useId();
  const chatSizeId = useId();
  const codeSizeId = useId();

  // Live Custom CSS draft allows user to type even beyond 100 KB so live counter & rejection warning stay visible.
  const [cssDraft, setCssDraft] = useState(prefs.customCss);
  useEffect(() => {
    setCssDraft(prefs.customCss);
  }, [prefs.customCss]);

  const cssAnalysis = useMemo(() => sanitizeCustomCss(cssDraft, CUSTOM_CSS_MAX_BYTES), [cssDraft]);
  const isDarkPreview =
    prefs.appearance === "dark" ||
    (prefs.appearance === "system" &&
      typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark"));

  const handleSearch = async (queryText = searchQuery) => {
    setSearching(true);
    setSearchMessage("");
    try {
      const result = await searchOpenVsxThemes(queryText, { fetchImpl });
      setCatalog(result.items);
      setOfflineMode(result.offline);
      if (result.offline) {
        setSearchMessage("Offline catalog active — popular Open VSX themes remain installable locally.");
      }
    } finally {
      setSearching(false);
    }
  };

  const handleInstallOpenVsx = async (item: OpenVsxCatalogItem) => {
    setInstallingId(item.id);
    setInstallError("");
    try {
      const { themes } = await installOpenVsxTheme(item, {
        fetchImpl,
        preferOffline: item.curated && offlineMode,
      });
      const primary = themes[0];
      if (!primary) return;
      commit((current) => {
        const merged = [...current.importedThemes];
        for (const imported of themes) {
          const idx = merged.findIndex((existing) => existing.id === imported.id);
          if (idx >= 0) merged[idx] = imported;
          else merged.push(imported);
        }
        return {
          ...current,
          themeSource: "openvsx",
          activeThemeId: primary.id,
          appearance: primary.type,
          importedThemes: merged,
          matchT3Theme: false,
        };
      });
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : "Couldn't install Open VSX theme.");
    } finally {
      setInstallingId(null);
    }
  };

  const importVsCodeJsonText = (rawText: string, fileName?: string) => {
    setImportError("");
    setImportWarnings([]);
    setImportSuccess("");
    if (!rawText.trim()) {
      setImportError("Paste a VS Code theme JSON/JSONC payload or drop a theme file first.");
      return;
    }
    try {
      const inferredName = fileName ? fileName.replace(/\.(?:jsonc?|color-theme\.json)$/i, "").trim() : undefined;
      const { theme, warnings } = parseVsCodeTheme(rawText, {
        name: inferredName || undefined,
        source: "vscode",
      });
      commit((current) => {
        const nextImported = [...current.importedThemes];
        const existingIndex = nextImported.findIndex((item) => item.id === theme.id);
        if (existingIndex >= 0) nextImported[existingIndex] = theme;
        else nextImported.push(theme);
        return {
          ...current,
          themeSource: "vscode",
          activeThemeId: theme.id,
          appearance: theme.type,
          importedThemes: nextImported,
          matchT3Theme: false,
        };
      });
      setImportWarnings(warnings);
      setImportSuccess(`Imported "${theme.name}" (${theme.type}, ${theme.tokenColors.length} syntax token rules).`);
      setJsonDraft("");
    } catch (error) {
      setImportError(error instanceof Error ? error.message : "Couldn't parse VS Code theme JSON.");
    }
  };

  const handleThemeFile = async (file: File | undefined | null) => {
    if (!file) return;
    try {
      const text = await file.text();
      importVsCodeJsonText(text, file.name);
    } catch {
      setImportError("Couldn't read that theme file.");
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void handleThemeFile(file);
    } else {
      const text = event.dataTransfer.getData("text/plain");
      if (text) importVsCodeJsonText(text);
    }
  };

  const handleWallpaperUpload = (event: ChangeEvent<HTMLInputElement>) => {
    setWallpaperError("");
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!/^image\/(?:png|jpeg|webp|gif|avif)$/i.test(file.type)) {
      setWallpaperError("Only PNG, JPEG, WebP, GIF, or AVIF images are supported for wallpapers.");
      return;
    }
    if (file.size > Math.floor((MAX_WALLPAPER_VALUE_BYTES * 3) / 4)) {
      setWallpaperError("Wallpaper image is too large (max ~1.5 MB).");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") return;
      commit((current) => ({
        ...current,
        wallpaper: {
          kind: "image-data",
          value: reader.result as string,
          opacity: current.wallpaper.opacity || 0.25,
          blur: current.wallpaper.blur,
        },
      }));
    };
    reader.onerror = () => setWallpaperError("Couldn't read wallpaper image.");
    reader.readAsDataURL(file);
  };

  const handleMatchT3Toggle = (enabled: boolean) => {
    commit((current) => {
      if (!enabled) {
        return {
          ...current,
          matchT3Theme: false,
          themeSource: current.themeSource === "t3-sync" ? "builtin" : current.themeSource,
        };
      }
      const enabledBase: ThemePreferences = { ...current, matchT3Theme: true };
      return t3Settings ? syncFromT3Preferences(t3Settings, enabledBase) : { ...enabledBase, themeSource: "t3-sync" };
    });
  };

  const selectImportedTheme = (theme: ImportedTheme) => {
    commit((current) => ({
      ...current,
      themeSource: theme.source ?? "vscode",
      activeThemeId: theme.id,
      appearance: theme.type,
      matchT3Theme: false,
    }));
  };

  const removeImportedTheme = (id: string) => {
    commit((current) => {
      const remaining = current.importedThemes.filter((t) => t.id !== id);
      const removingActive = current.activeThemeId === id;
      return {
        ...current,
        importedThemes: remaining,
        ...(removingActive ? { themeSource: "builtin", activeThemeId: "amoled" } : {}),
      };
    });
  };

  const updateWallpaper = (patch: Partial<ThemeWallpaper>) => {
    commit((current) => ({
      ...current,
      wallpaper: { ...current.wallpaper, ...patch },
    }));
  };

  const handleCssChange = (nextRaw: string) => {
    setCssDraft(nextRaw);
    const analysis = sanitizeCustomCss(nextRaw, CUSTOM_CSS_MAX_BYTES);
    if (!analysis.rejected) {
      commit((current) => ({ ...current, customCss: nextRaw }));
    }
  };

  const typographyModified =
    prefs.typography.uiFontSize !== DEFAULT_THEME_TYPOGRAPHY.uiFontSize ||
    prefs.typography.chatFontSize !== DEFAULT_THEME_TYPOGRAPHY.chatFontSize ||
    prefs.typography.codeFontSize !== DEFAULT_THEME_TYPOGRAPHY.codeFontSize ||
    prefs.typography.sansFamily !== DEFAULT_THEME_TYPOGRAPHY.sansFamily ||
    prefs.typography.codeFamily !== DEFAULT_THEME_TYPOGRAPHY.codeFamily ||
    prefs.typography.composerFamily !== DEFAULT_THEME_TYPOGRAPHY.composerFamily;

  return (
    <div className="theme-customizer space-y-6" data-testid="theme-customizer">
      {/* 1. Built-in Theme, Appearance & T3 Code Sync */}
      <Group title="Theme & T3 Code sync">
        <Row
          title="Match T3 Code theme"
          desc="Automatically mirror T3 Code's defaultTheme, defaultAppearance, and font settings."
        >
          <Switch
            checked={prefs.matchT3Theme}
            onChange={handleMatchT3Toggle}
            label="Match T3 Code theme"
          />
        </Row>

        <div className="border-b border-line px-4 py-3.5">
          <div className="mb-2 text-[13.5px]">Appearance</div>
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Theme appearance">
            {APPEARANCE_CHOICES.map((choice) => {
              const selected = prefs.appearance === choice.id;
              return (
                <button
                  key={choice.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => commit((c) => ({ ...c, appearance: choice.id }))}
                  className={clsx(
                    "flex items-center justify-center gap-2 rounded-xl border px-3 py-2 text-[13px] transition-colors",
                    selected
                      ? "border-[var(--accent)] bg-active text-fg font-medium"
                      : "border-line bg-transparent text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {choice.icon === "system" && <Monitor size={15} aria-hidden="true" />}
                  {choice.icon === "light" && <Sun size={15} aria-hidden="true" />}
                  {choice.icon === "dark" && <Moon size={15} aria-hidden="true" />}
                  <span>{choice.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="px-4 py-3.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[13.5px]">Built-in palettes</span>
            <span className="text-[12px] text-muted">
              Source: {prefs.themeSource}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5" role="radiogroup" aria-label="Built-in palettes">
            {PALETTES.map((palette) => {
              const [bg, accent] = (isDarkPreview ? palette.dark : palette.light) ?? palette.dark;
              const active =
                (prefs.themeSource === "builtin" || prefs.themeSource === "t3-sync") &&
                prefs.activeThemeId === palette.id;
              return (
                <button
                  key={palette.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() =>
                    commit((c) => ({
                      ...c,
                      themeSource: "builtin",
                      activeThemeId: palette.id,
                      matchT3Theme: false,
                    }))
                  }
                  className={clsx(
                    "flex flex-col items-center gap-1.5 rounded-xl border p-2 text-[12px] transition-colors",
                    active ? "border-[var(--accent)] bg-active text-fg font-medium" : "border-line text-muted hover:bg-hover",
                  )}
                >
                  <span
                    className="grid h-8 w-full place-items-center rounded-lg border border-line"
                    style={{ background: bg }}
                  >
                    <span className="size-3.5 rounded-full" style={{ background: accent }} />
                  </span>
                  <span className="truncate">{palette.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {prefs.importedThemes.length > 0 && (
          <div className="border-t border-line px-4 py-3.5">
            <div className="mb-2 text-[13.5px]">Installed themes ({prefs.importedThemes.length})</div>
            <div className="grid gap-2 sm:grid-cols-2">
              {prefs.importedThemes.map((theme) => {
                const isActive = prefs.activeThemeId === theme.id;
                return (
                  <div
                    key={theme.id}
                    className={clsx(
                      "flex items-center gap-2.5 rounded-xl border px-3 py-2",
                      isActive ? "border-[var(--accent)] bg-active" : "border-line bg-card",
                    )}
                  >
                    <span
                      className="grid size-8 shrink-0 place-items-center rounded-lg border border-line"
                      style={{ background: theme.cssVariables["--bg-app"] ?? "#18181b" }}
                    >
                      <span
                        className="size-3 rounded-full"
                        style={{ background: theme.cssVariables["--accent"] ?? "#60a5fa" }}
                      />
                    </span>
                    <button
                      type="button"
                      onClick={() => selectImportedTheme(theme)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="truncate text-[13px] font-medium text-fg">{theme.name}</div>
                      <div className="text-[11.5px] text-muted">
                        {theme.type} · {theme.source === "openvsx" ? "Open VSX" : "VS Code JSON"}
                      </div>
                    </button>
                    {isActive && <Check size={14} className="shrink-0 text-accent" aria-label="Active theme" />}
                    <IconButton
                      aria-label={`Remove ${theme.name}`}
                      onClick={() => removeImportedTheme(theme.id)}
                    >
                      <Trash2 size={14} />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Group>

      {/* 2. Open VSX Theme Browser */}
      <Group title="Open VSX theme browser">
        <div className="space-y-3 px-4 py-3.5">
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSearch(searchQuery);
            }}
          >
            <div className="flex min-w-[180px] flex-1 items-center gap-2 rounded-xl border border-line bg-card-inner px-3 py-1.5">
              <Search size={14} className="shrink-0 text-muted" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search Open VSX themes"
                value={searchQuery}
                onChange={(event) => {
                  const val = event.target.value;
                  setSearchQuery(val);
                  if (!val.trim()) setCatalog([...CURATED_OPENVSX_THEMES]);
                  else setCatalog(searchCuratedOpenVsxThemes(val));
                }}
                placeholder="Search Tokyo Night, Catppuccin, Nord, Dracula…"
                className="min-w-0 flex-1 bg-transparent text-[13.5px] text-fg outline-none"
              />
            </div>
            <Pill type="submit" variant="soft" disabled={searching}>
              {searching ? <Spinner size={13} /> : <Search size={13} aria-hidden="true" />}
              <span>Search Open VSX</span>
            </Pill>
          </form>

          {searchMessage && (
            <p role="status" className="text-[12px] text-muted">
              {searchMessage}
            </p>
          )}
          {installError && (
            <p role="alert" className="text-[12.5px] text-danger">
              {installError}
            </p>
          )}

          <div className="grid gap-2 sm:grid-cols-2" data-testid="openvsx-theme-list">
            {catalog.map((item) => {
              const installed = prefs.importedThemes.some(
                (t) => t.id === item.id || (t.extensionId && t.extensionId === item.extensionId && t.name === item.displayName),
              );
              const active = prefs.activeThemeId === item.id;
              const busy = installingId === item.id;
              return (
                <div
                  key={item.id}
                  className="flex items-center gap-2.5 rounded-xl border border-line bg-card px-3 py-2.5"
                >
                  <span
                    className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line"
                    style={{ background: item.preview.bg }}
                    aria-hidden="true"
                  >
                    <span className="size-3.5 rounded-full" style={{ background: item.preview.accent }} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-fg">{item.displayName}</span>
                      <span className="shrink-0 rounded-full bg-active px-1.5 py-0.5 text-[10px] uppercase text-muted">
                        {item.type}
                      </span>
                    </div>
                    <div className="truncate text-[11.5px] text-muted">{item.extensionId}</div>
                  </div>
                  <Pill
                    variant={active ? "primary" : "soft"}
                    disabled={busy}
                    onClick={() => void handleInstallOpenVsx(item)}
                    aria-label={`Install ${item.displayName}`}
                  >
                    {busy ? <Spinner size={12} /> : active ? <Check size={12} /> : <Download size={12} />}
                    <span>{active ? "Active" : installed ? "Apply" : "Install"}</span>
                  </Pill>
                </div>
              );
            })}
            {catalog.length === 0 && (
              <p className="col-span-full py-3 text-center text-[13px] text-muted">
                No matching themes yet. Click Search Open VSX to query the registry.
              </p>
            )}
          </div>
        </div>
      </Group>

      {/* 3. Drag-and-Drop / Paste VS Code Theme JSON Import */}
      <Group title="Import VS Code theme (.json / .jsonc)">
        <div className="space-y-3 px-4 py-3.5">
          <div
            onDragOver={(event) => {
              event.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            data-drag-active={dragActive ? "true" : "false"}
            className={clsx(
              "flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-4 text-center transition-colors",
              dragActive ? "border-[var(--accent)] bg-active" : "border-line bg-card",
            )}
          >
            <Upload size={18} className="text-muted" aria-hidden="true" />
            <div className="text-[13px] text-fg">
              Drop a VS Code <code className="font-mono text-[12px]">.json</code> /{" "}
              <code className="font-mono text-[12px]">.jsonc</code> color theme here
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.jsonc,application/json"
              className="sr-only"
              aria-label="Upload VS Code theme file"
              onChange={(event) => {
                void handleThemeFile(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
            <Pill variant="soft" onClick={() => fileInputRef.current?.click()}>
              <Palette size={13} aria-hidden="true" />
              <span>Choose theme file</span>
            </Pill>
          </div>

          <div>
            <label htmlFor={jsonId} className="mb-1.5 block text-[12.5px] text-muted">
              Or paste VS Code theme JSON / JSONC directly
            </label>
            <textarea
              id={jsonId}
              aria-label="Paste VS Code theme JSON"
              value={jsonDraft}
              onChange={(event) => setJsonDraft(event.target.value)}
              rows={4}
              placeholder={'{\n  "name": "My Theme",\n  "type": "dark",\n  "colors": { "editor.background": "#1a1b26", "editor.foreground": "#c0caf5" }\n}'}
              className="settings-input w-full resize-y py-2 font-mono text-[12px]"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Pill
                variant="primary"
                disabled={!jsonDraft.trim()}
                onClick={() => importVsCodeJsonText(jsonDraft)}
              >
                Import VS Code JSON
              </Pill>
              {jsonDraft && (
                <Pill variant="ghost" onClick={() => setJsonDraft("")}>
                  Clear
                </Pill>
              )}
            </div>
          </div>

          {importError && (
            <p role="alert" className="text-[12.5px] text-danger">
              {importError}
            </p>
          )}
          {importSuccess && (
            <p role="status" className="text-[12.5px] text-success">
              {importSuccess}
            </p>
          )}
          {importWarnings.length > 0 && (
            <ul className="space-y-1 rounded-xl border border-line bg-card px-3 py-2 text-[12px] text-muted">
              {importWarnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      </Group>

      {/* 4. Typography */}
      <Group title="Typography">
        <div className="space-y-4 border-b border-line px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[13.5px]">
              <Type size={15} className="text-muted" aria-hidden="true" />
              <span>Font sizes</span>
            </div>
            {typographyModified && (
              <Pill
                variant="ghost"
                onClick={() =>
                  commit((c) => ({ ...c, typography: { ...DEFAULT_THEME_TYPOGRAPHY } }))
                }
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>Reset</span>
              </Pill>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <label htmlFor={uiSizeId} className="block">
              <div className="mb-1 flex justify-between text-[12.5px]">
                <span className="text-muted">UI size</span>
                <span className="font-mono text-fg">{prefs.typography.uiFontSize}px</span>
              </div>
              <input
                id={uiSizeId}
                type="range"
                aria-label="UI font size"
                min={TYPOGRAPHY_BOUNDS.uiFontSize.min}
                max={TYPOGRAPHY_BOUNDS.uiFontSize.max}
                step={1}
                value={prefs.typography.uiFontSize}
                onChange={(event) =>
                  commit((c) => ({
                    ...c,
                    typography: { ...c.typography, uiFontSize: Number(event.target.value) },
                  }))
                }
                className="w-full accent-[var(--accent)]"
              />
            </label>

            <label htmlFor={chatSizeId} className="block">
              <div className="mb-1 flex justify-between text-[12.5px]">
                <span className="text-muted">Chat size</span>
                <span className="font-mono text-fg">{prefs.typography.chatFontSize}px</span>
              </div>
              <input
                id={chatSizeId}
                type="range"
                aria-label="Chat font size"
                min={TYPOGRAPHY_BOUNDS.chatFontSize.min}
                max={TYPOGRAPHY_BOUNDS.chatFontSize.max}
                step={1}
                value={prefs.typography.chatFontSize}
                onChange={(event) =>
                  commit((c) => ({
                    ...c,
                    typography: { ...c.typography, chatFontSize: Number(event.target.value) },
                  }))
                }
                className="w-full accent-[var(--accent)]"
              />
            </label>

            <label htmlFor={codeSizeId} className="block">
              <div className="mb-1 flex justify-between text-[12.5px]">
                <span className="text-muted">Code size</span>
                <span className="font-mono text-fg">{prefs.typography.codeFontSize}px</span>
              </div>
              <input
                id={codeSizeId}
                type="range"
                aria-label="Code font size"
                min={TYPOGRAPHY_BOUNDS.codeFontSize.min}
                max={TYPOGRAPHY_BOUNDS.codeFontSize.max}
                step={1}
                value={prefs.typography.codeFontSize}
                onChange={(event) =>
                  commit((c) => ({
                    ...c,
                    typography: { ...c.typography, codeFontSize: Number(event.target.value) },
                  }))
                }
                className="w-full accent-[var(--accent)]"
              />
            </label>
          </div>
        </div>

        <Row title="Interface font" desc="Used for navigation, labels, and chat prose.">
          <Select
            label="Interface font family"
            value={prefs.typography.sansFamily}
            onChange={(sansFamily) =>
              commit((c) => ({ ...c, typography: { ...c.typography, sansFamily } }))
            }
            options={
              SANS_FONT_OPTIONS.some(([v]) => v === prefs.typography.sansFamily)
                ? SANS_FONT_OPTIONS
                : [[prefs.typography.sansFamily, "Custom"], ...SANS_FONT_OPTIONS]
            }
          />
        </Row>

        <Row title="Code font" desc="Used for inline code, code blocks, and terminal output.">
          <Select
            label="Code font family"
            value={prefs.typography.codeFamily}
            onChange={(codeFamily) =>
              commit((c) => ({ ...c, typography: { ...c.typography, codeFamily } }))
            }
            options={
              CODE_FONT_OPTIONS.some(([v]) => v === prefs.typography.codeFamily)
                ? CODE_FONT_OPTIONS
                : [[prefs.typography.codeFamily, "Custom"], ...CODE_FONT_OPTIONS]
            }
          />
        </Row>

        <Row title="Composer font" desc="Used while drafting messages in the chat input.">
          <Select
            label="Composer font family"
            value={prefs.typography.composerFamily}
            onChange={(composerFamily) =>
              commit((c) => ({ ...c, typography: { ...c.typography, composerFamily } }))
            }
            options={
              COMPOSER_FONT_OPTIONS.some(([v]) => v === prefs.typography.composerFamily)
                ? COMPOSER_FONT_OPTIONS
                : [[prefs.typography.composerFamily, "Custom"], ...COMPOSER_FONT_OPTIONS]
            }
          />
        </Row>
      </Group>

      {/* 5. Density & Per-Bot Accent Tinting */}
      <Group title="Layout & Bot tinting">
        <Row title="Interface density" desc="Choose between relaxed reading spacing or compact information density.">
          <div className="inline-flex rounded-full bg-pill-soft p-1" role="radiogroup" aria-label="Interface density">
            {DENSITY_CHOICES.map((choice) => {
              const selected = prefs.density === choice.id;
              return (
                <button
                  key={choice.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={choice.hint}
                  onClick={() => commit((c) => ({ ...c, density: choice.id }))}
                  className={clsx(
                    "rounded-full px-3 py-1 text-[12.5px] transition-colors",
                    selected ? "bg-pill text-pill-fg font-medium" : "text-muted hover:text-fg",
                  )}
                >
                  {choice.label}
                </button>
              );
            })}
          </div>
        </Row>

        <Row
          title="Per-Bot accent tint"
          desc="Subtly tint the chat header and top surface with the active Bot's accent color."
        >
          <Switch
            checked={prefs.perBotAccentTint}
            onChange={(perBotAccentTint) => commit((c) => ({ ...c, perBotAccentTint }))}
            label="Per-Bot accent tint"
          />
        </Row>
      </Group>

      {/* 6. Wallpaper & Surface Tint */}
      <Group title="Wallpaper & surface tint">
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[13.5px]">
              <Sparkles size={14} className="text-muted" aria-hidden="true" />
              <span>Presets</span>
            </span>
            <div>
              <input
                ref={wallpaperInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                className="sr-only"
                aria-label="Upload wallpaper image"
                onChange={handleWallpaperUpload}
              />
              <Pill variant="soft" onClick={() => wallpaperInputRef.current?.click()}>
                <ImageIcon size={13} aria-hidden="true" />
                <span>Upload image</span>
              </Pill>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6" role="radiogroup" aria-label="Wallpaper presets">
            {WALLPAPER_PRESETS.map((preset) => {
              const selected =
                prefs.wallpaper.kind === preset.wallpaper.kind &&
                prefs.wallpaper.value === preset.wallpaper.value;
              const swatchStyle =
                preset.wallpaper.kind === "gradient"
                  ? { backgroundImage: preset.wallpaper.value }
                  : preset.wallpaper.kind === "tint"
                    ? { backgroundColor: preset.wallpaper.value }
                    : undefined;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => updateWallpaper(preset.wallpaper)}
                  className={clsx(
                    "flex flex-col items-center gap-1.5 rounded-xl border p-2 text-[11.5px] transition-colors",
                    selected ? "border-[var(--accent)] bg-active text-fg font-medium" : "border-line text-muted hover:bg-hover",
                  )}
                >
                  <span
                    className="block h-8 w-full rounded-lg border border-line bg-card"
                    style={swatchStyle}
                  />
                  <span className="truncate">{preset.label}</span>
                </button>
              );
            })}
          </div>

          {wallpaperError && (
            <p role="alert" className="text-[12.5px] text-danger">
              {wallpaperError}
            </p>
          )}

          {prefs.wallpaper.kind !== "none" && (
            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              <label className="block">
                <div className="mb-1 flex justify-between text-[12.5px]">
                  <span className="text-muted">Wallpaper opacity</span>
                  <span className="font-mono text-fg">{Math.round(prefs.wallpaper.opacity * 100)}%</span>
                </div>
                <input
                  type="range"
                  aria-label="Wallpaper opacity"
                  min={0}
                  max={1}
                  step={0.05}
                  value={prefs.wallpaper.opacity}
                  onChange={(event) => updateWallpaper({ opacity: Number(event.target.value) })}
                  className="w-full accent-[var(--accent)]"
                />
              </label>

              <label className="block">
                <div className="mb-1 flex justify-between text-[12.5px]">
                  <span className="text-muted">Wallpaper blur</span>
                  <span className="font-mono text-fg">{prefs.wallpaper.blur}px</span>
                </div>
                <input
                  type="range"
                  aria-label="Wallpaper blur"
                  min={0}
                  max={40}
                  step={1}
                  value={prefs.wallpaper.blur}
                  onChange={(event) => updateWallpaper({ blur: Number(event.target.value) })}
                  className="w-full accent-[var(--accent)]"
                />
              </label>
            </div>
          )}
        </div>
      </Group>

      {/* 7. Sanitized Custom CSS Editor */}
      <Group title="Custom CSS (sanitized)">
        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={cssId} className="flex items-center gap-1.5 text-[13px] text-muted">
              <Code2 size={14} aria-hidden="true" />
              <span>Applied live inside <code className="font-mono text-[11.5px]">&lt;style id="threebot-custom-theme"&gt;</code></span>
            </label>
            <span
              data-testid="custom-css-byte-counter"
              className={clsx(
                "font-mono text-[12px]",
                cssAnalysis.rejected ? "font-semibold text-danger" : "text-muted",
              )}
            >
              {formatKb(cssAnalysis.bytes)} / {formatKb(cssAnalysis.maxBytes)} ({cssAnalysis.bytes.toLocaleString()} B)
            </span>
          </div>

          <textarea
            id={cssId}
            aria-label="Custom CSS"
            value={cssDraft}
            onChange={(event) => handleCssChange(event.target.value)}
            rows={6}
            spellCheck={false}
            placeholder={"/* Safe overrides only — @import and external url() are blocked */\n.chat-view .bubble { border-radius: 16px; }"}
            className="settings-input w-full resize-y py-2 font-mono text-[12px] leading-5"
          />

          {cssAnalysis.violations.length > 0 && (
            <div
              role="alert"
              data-testid="custom-css-warnings"
              className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger"
            >
              <div className="mb-1 flex items-center gap-1.5 font-medium">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>
                  {cssAnalysis.rejected
                    ? "Custom CSS rejected — exceeds 100 KB limit"
                    : "Unsafe CSS directives were automatically stripped"}
                </span>
              </div>
              <ul className="list-disc space-y-0.5 pl-4">
                {cssAnalysis.violations.map((v) => (
                  <li key={v.code}>{v.message}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 text-[12px] text-muted">
            <span>Blocks @import, external url(), javascript:, expression(), -moz-binding, behavior:, and &lt;/style&gt;.</span>
            {cssDraft && (
              <Pill
                variant="ghost"
                onClick={() => {
                  setCssDraft("");
                  commit((c) => ({ ...c, customCss: "" }));
                }}
              >
                Clear CSS
              </Pill>
            )}
          </div>
        </div>
      </Group>
    </div>
  );
}
