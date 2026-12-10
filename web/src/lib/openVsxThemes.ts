// Open VSX theme browser client + built-in offline curated catalog of popular themes.
// Works seamlessly both online (via /api/themes/openvsx/*) and offline via bundled definitions.
import type { ImportedTheme, ThemePolarity } from "../../../shared/theme-preferences.mts";
import { parseVsCodeTheme, type VsCodeRawTheme } from "./vscodeThemeImport";

export type OpenVsxCatalogItem = {
  id: string;
  extensionId: string;
  namespace: string;
  name: string;
  displayName: string;
  description: string;
  version: string;
  type: ThemePolarity;
  preview: { bg: string; surface: string; fg: string; accent: string };
  curated: boolean;
  downloadCount?: number;
  downloadUrl?: string | null;
  iconUrl?: string | null;
  offlineTheme?: VsCodeRawTheme;
};

export type OpenVsxSearchResponse = {
  query: string;
  items: OpenVsxCatalogItem[];
  offline: boolean;
  error?: string;
};

type ServerSearchPayload = {
  query?: string;
  totalSize?: number;
  extensions?: Array<{
    extensionId: string;
    namespace: string;
    name: string;
    displayName: string;
    description: string;
    version: string;
    downloadCount: number;
    iconUrl: string | null;
    downloadUrl: string | null;
  }>;
};

type ServerFetchPayload = {
  extensionId: string;
  namespace: string;
  name: string;
  displayName: string;
  version: string;
  themes: Array<{
    id: string;
    label: string;
    uiTheme: string;
    type: ThemePolarity;
    path: string;
    theme: VsCodeRawTheme;
  }>;
};

function makeTokens(palette: {
  comment: string;
  keyword: string;
  string: string;
  number: string;
  func: string;
  type: string;
  variable: string;
  operator: string;
  tag: string;
}) {
  return [
    { name: "Comment", scope: ["comment", "punctuation.definition.comment"], settings: { foreground: palette.comment, fontStyle: "italic" } },
    { name: "Keyword", scope: ["keyword", "storage.type", "storage.modifier"], settings: { foreground: palette.keyword } },
    { name: "String", scope: ["string", "punctuation.definition.string"], settings: { foreground: palette.string } },
    { name: "Number & Constant", scope: ["constant.numeric", "constant.language", "constant.character"], settings: { foreground: palette.number } },
    { name: "Function", scope: ["entity.name.function", "support.function", "meta.function-call"], settings: { foreground: palette.func } },
    { name: "Type & Class", scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: palette.type } },
    { name: "Variable", scope: ["variable", "variable.parameter", "variable.other.property"], settings: { foreground: palette.variable } },
    { name: "Operator", scope: ["keyword.operator", "punctuation.separator"], settings: { foreground: palette.operator } },
    { name: "HTML/JSX Tag", scope: ["entity.name.tag", "support.class.component"], settings: { foreground: palette.tag } },
  ];
}

/**
 * Curated popular Open VSX themes bundled directly so browsing & 1-click install work offline.
 */
export const CURATED_OPENVSX_THEMES: readonly OpenVsxCatalogItem[] = [
  {
    id: "openvsx:enkia.tokyo-night/tokyo-night",
    extensionId: "enkia.tokyo-night",
    namespace: "enkia",
    name: "tokyo-night",
    displayName: "Tokyo Night",
    description: "A clean dark theme celebrating the lights of downtown Tokyo at night.",
    version: "1.0.9",
    type: "dark",
    preview: { bg: "#1a1b26", surface: "#16161e", fg: "#c0caf5", accent: "#7aa2f7" },
    curated: true,
    offlineTheme: {
      name: "Tokyo Night",
      type: "dark",
      colors: {
        "editor.background": "#1a1b26",
        "sideBar.background": "#16161e",
        "panel.background": "#16161e",
        "editorWidget.background": "#1f2335",
        "input.background": "#16161e",
        "editor.foreground": "#c0caf5",
        descriptionForeground: "#9aa5ce",
        "editorLineNumber.foreground": "#565f89",
        "panel.border": "#292e42",
        "list.hoverBackground": "#292e42",
        "list.activeSelectionBackground": "#33467c",
        focusBorder: "#7aa2f7",
        "button.background": "#3d59a1",
        "button.foreground": "#ffffff",
        errorForeground: "#f7768e",
        "testing.iconPassed": "#9ece6a",
        "editorWarning.foreground": "#e0af68",
        "terminal.ansiMagenta": "#bb9af7",
      },
      tokenColors: makeTokens({
        comment: "#565f89",
        keyword: "#bb9af7",
        string: "#9ece6a",
        number: "#ff9e64",
        func: "#7aa2f7",
        type: "#2ac3de",
        variable: "#c0caf5",
        operator: "#89ddff",
        tag: "#f7768e",
      }),
    },
  },
  {
    id: "openvsx:catppuccin.catppuccin-vsc/catppuccin-mocha",
    extensionId: "catppuccin.catppuccin-vsc",
    namespace: "catppuccin",
    name: "catppuccin-vsc",
    displayName: "Catppuccin Mocha",
    description: "Soothing pastel dark theme for cozy late-night sessions.",
    version: "3.15.0",
    type: "dark",
    preview: { bg: "#1e1e2e", surface: "#181825", fg: "#cdd6f4", accent: "#cba6f7" },
    curated: true,
    offlineTheme: {
      name: "Catppuccin Mocha",
      type: "dark",
      colors: {
        "editor.background": "#1e1e2e",
        "sideBar.background": "#181825",
        "panel.background": "#181825",
        "editorWidget.background": "#313244",
        "input.background": "#181825",
        "editor.foreground": "#cdd6f4",
        descriptionForeground: "#a6adc8",
        "editorLineNumber.foreground": "#6c7086",
        "panel.border": "#313244",
        "list.hoverBackground": "#313244",
        "list.activeSelectionBackground": "#45475a",
        focusBorder: "#cba6f7",
        "button.background": "#cba6f7",
        "button.foreground": "#11111b",
        errorForeground: "#f38ba8",
        "testing.iconPassed": "#a6e3a1",
        "editorWarning.foreground": "#f9e2af",
        "terminal.ansiMagenta": "#f5c2e7",
      },
      tokenColors: makeTokens({
        comment: "#6c7086",
        keyword: "#cba6f7",
        string: "#a6e3a1",
        number: "#fab387",
        func: "#89b4fa",
        type: "#f9e2af",
        variable: "#cdd6f4",
        operator: "#94e2d5",
        tag: "#f38ba8",
      }),
    },
  },
  {
    id: "openvsx:catppuccin.catppuccin-vsc/catppuccin-latte",
    extensionId: "catppuccin.catppuccin-vsc",
    namespace: "catppuccin",
    name: "catppuccin-vsc",
    displayName: "Catppuccin Latte",
    description: "Warm, crisp pastel light theme with balanced contrast.",
    version: "3.15.0",
    type: "light",
    preview: { bg: "#eff1f5", surface: "#e6e9ef", fg: "#4c4f69", accent: "#8839ef" },
    curated: true,
    offlineTheme: {
      name: "Catppuccin Latte",
      type: "light",
      colors: {
        "editor.background": "#eff1f5",
        "sideBar.background": "#e6e9ef",
        "panel.background": "#e6e9ef",
        "editorWidget.background": "#ffffff",
        "input.background": "#ffffff",
        "editor.foreground": "#4c4f69",
        descriptionForeground: "#5c5f77",
        "editorLineNumber.foreground": "#8c8fa1",
        "panel.border": "#ccd0da",
        "list.hoverBackground": "#dce0e8",
        "list.activeSelectionBackground": "#ccd0da",
        focusBorder: "#8839ef",
        "button.background": "#8839ef",
        "button.foreground": "#ffffff",
        errorForeground: "#d20f39",
        "testing.iconPassed": "#40a02b",
        "editorWarning.foreground": "#df8e1d",
        "terminal.ansiMagenta": "#ea76cb",
      },
      tokenColors: makeTokens({
        comment: "#8c8fa1",
        keyword: "#8839ef",
        string: "#40a02b",
        number: "#fe640b",
        func: "#1e66f5",
        type: "#df8e1d",
        variable: "#4c4f69",
        operator: "#179299",
        tag: "#d20f39",
      }),
    },
  },
  {
    id: "openvsx:jdinhlife.gruvbox/gruvbox-dark",
    extensionId: "jdinhlife.gruvbox",
    namespace: "jdinhlife",
    name: "gruvbox",
    displayName: "Gruvbox Dark",
    description: "Retro groove warm earthy palette designed for long readability.",
    version: "1.22.0",
    type: "dark",
    preview: { bg: "#282828", surface: "#1d2021", fg: "#ebdbb2", accent: "#fe8019" },
    curated: true,
    offlineTheme: {
      name: "Gruvbox Dark",
      type: "dark",
      colors: {
        "editor.background": "#282828",
        "sideBar.background": "#1d2021",
        "panel.background": "#1d2021",
        "editorWidget.background": "#32302f",
        "input.background": "#1d2021",
        "editor.foreground": "#ebdbb2",
        descriptionForeground: "#bdae93",
        "editorLineNumber.foreground": "#7c6f64",
        "panel.border": "#3c3836",
        "list.hoverBackground": "#3c3836",
        "list.activeSelectionBackground": "#504945",
        focusBorder: "#fe8019",
        "button.background": "#d65d0e",
        "button.foreground": "#fbf1c7",
        errorForeground: "#fb4934",
        "testing.iconPassed": "#b8bb26",
        "editorWarning.foreground": "#fabd2f",
        "terminal.ansiMagenta": "#d3869b",
      },
      tokenColors: makeTokens({
        comment: "#928374",
        keyword: "#fb4934",
        string: "#b8bb26",
        number: "#d3869b",
        func: "#fabd2f",
        type: "#8ec07c",
        variable: "#ebdbb2",
        operator: "#fe8019",
        tag: "#83a598",
      }),
    },
  },
  {
    id: "openvsx:arcticicestudio.nord-visual-studio-code/nord",
    extensionId: "arcticicestudio.nord-visual-studio-code",
    namespace: "arcticicestudio",
    name: "nord-visual-studio-code",
    displayName: "Nord",
    description: "Arctic, north-bluish clean and frost-inspired dark theme.",
    version: "0.19.0",
    type: "dark",
    preview: { bg: "#2e3440", surface: "#272c36", fg: "#eceff4", accent: "#88c0d0" },
    curated: true,
    offlineTheme: {
      name: "Nord",
      type: "dark",
      colors: {
        "editor.background": "#2e3440",
        "sideBar.background": "#272c36",
        "panel.background": "#272c36",
        "editorWidget.background": "#3b4252",
        "input.background": "#3b4252",
        "editor.foreground": "#eceff4",
        descriptionForeground: "#d8dee9",
        "editorLineNumber.foreground": "#616e88",
        "panel.border": "#3b4252",
        "list.hoverBackground": "#3b4252",
        "list.activeSelectionBackground": "#434c5e",
        focusBorder: "#88c0d0",
        "button.background": "#5e81ac",
        "button.foreground": "#eceff4",
        errorForeground: "#bf616a",
        "testing.iconPassed": "#a3be8c",
        "editorWarning.foreground": "#ebcb8b",
        "terminal.ansiMagenta": "#b48ead",
      },
      tokenColors: makeTokens({
        comment: "#616e88",
        keyword: "#81a1c1",
        string: "#a3be8c",
        number: "#b48ead",
        func: "#88c0d0",
        type: "#8fbcbb",
        variable: "#d8dee9",
        operator: "#81a1c1",
        tag: "#81a1c1",
      }),
    },
  },
  {
    id: "openvsx:mvllow.rose-pine/rose-pine",
    extensionId: "mvllow.rose-pine",
    namespace: "mvllow",
    name: "rose-pine",
    displayName: "Rosé Pine",
    description: "All natural pine, faux fur and a bit of soho vibes for the classy minimalist.",
    version: "2.11.0",
    type: "dark",
    preview: { bg: "#191724", surface: "#1f1d2e", fg: "#e0def4", accent: "#ebbcba" },
    curated: true,
    offlineTheme: {
      name: "Rosé Pine",
      type: "dark",
      colors: {
        "editor.background": "#191724",
        "sideBar.background": "#1f1d2e",
        "panel.background": "#1f1d2e",
        "editorWidget.background": "#26233a",
        "input.background": "#26233a",
        "editor.foreground": "#e0def4",
        descriptionForeground: "#908caa",
        "editorLineNumber.foreground": "#6e6a86",
        "panel.border": "#26233a",
        "list.hoverBackground": "#26233a",
        "list.activeSelectionBackground": "#403d52",
        focusBorder: "#ebbcba",
        "button.background": "#c4a7e7",
        "button.foreground": "#191724",
        errorForeground: "#eb6f92",
        "testing.iconPassed": "#9ccfd8",
        "editorWarning.foreground": "#f6c177",
        "terminal.ansiMagenta": "#c4a7e7",
      },
      tokenColors: makeTokens({
        comment: "#6e6a86",
        keyword: "#31748f",
        string: "#f6c177",
        number: "#ebbcba",
        func: "#ebbcba",
        type: "#9ccfd8",
        variable: "#e0def4",
        operator: "#908caa",
        tag: "#eb6f92",
      }),
    },
  },
  {
    id: "openvsx:dracula-theme.theme-dracula/dracula",
    extensionId: "dracula-theme.theme-dracula",
    namespace: "dracula-theme",
    name: "theme-dracula",
    displayName: "Dracula",
    description: "Iconic high-contrast dark theme with vibrant purple and cyan accents.",
    version: "2.25.1",
    type: "dark",
    preview: { bg: "#282a36", surface: "#21222c", fg: "#f8f8f2", accent: "#bd93f9" },
    curated: true,
    offlineTheme: {
      name: "Dracula",
      type: "dark",
      colors: {
        "editor.background": "#282a36",
        "sideBar.background": "#21222c",
        "panel.background": "#21222c",
        "editorWidget.background": "#343746",
        "input.background": "#21222c",
        "editor.foreground": "#f8f8f2",
        descriptionForeground: "#bfbfbf",
        "editorLineNumber.foreground": "#6272a4",
        "panel.border": "#44475a",
        "list.hoverBackground": "#343746",
        "list.activeSelectionBackground": "#44475a",
        focusBorder: "#bd93f9",
        "button.background": "#bd93f9",
        "button.foreground": "#191a21",
        errorForeground: "#ff5555",
        "testing.iconPassed": "#50fa7b",
        "editorWarning.foreground": "#f1fa8c",
        "terminal.ansiMagenta": "#ff79c6",
      },
      tokenColors: makeTokens({
        comment: "#6272a4",
        keyword: "#ff79c6",
        string: "#f1fa8c",
        number: "#bd93f9",
        func: "#50fa7b",
        type: "#8be9fd",
        variable: "#f8f8f2",
        operator: "#ff79c6",
        tag: "#ff79c6",
      }),
    },
  },
  {
    id: "openvsx:zhuangtongfa.material-theme/one-dark-pro",
    extensionId: "zhuangtongfa.material-theme",
    namespace: "zhuangtongfa",
    name: "material-theme",
    displayName: "One Dark Pro",
    description: "Atom's iconic One Dark theme with balanced syntax colors.",
    version: "3.17.12",
    type: "dark",
    preview: { bg: "#282c34", surface: "#21252b", fg: "#abb2bf", accent: "#61afef" },
    curated: true,
    offlineTheme: {
      name: "One Dark Pro",
      type: "dark",
      colors: {
        "editor.background": "#282c34",
        "sideBar.background": "#21252b",
        "panel.background": "#21252b",
        "editorWidget.background": "#2c313c",
        "input.background": "#1d1f23",
        "editor.foreground": "#dcdfe4",
        descriptionForeground: "#9da5b4",
        "editorLineNumber.foreground": "#5c6370",
        "panel.border": "#3e4451",
        "list.hoverBackground": "#2c313a",
        "list.activeSelectionBackground": "#323842",
        focusBorder: "#61afef",
        "button.background": "#528bff",
        "button.foreground": "#ffffff",
        errorForeground: "#e06c75",
        "testing.iconPassed": "#98c379",
        "editorWarning.foreground": "#e5c07b",
        "terminal.ansiMagenta": "#c678dd",
      },
      tokenColors: makeTokens({
        comment: "#7f848e",
        keyword: "#c678dd",
        string: "#98c379",
        number: "#d19a66",
        func: "#61afef",
        type: "#e5c07b",
        variable: "#e06c75",
        operator: "#56b6c2",
        tag: "#e06c75",
      }),
    },
  },
  {
    id: "openvsx:ryanolsonx.solarized/solarized-dark",
    extensionId: "ryanolsonx.solarized",
    namespace: "ryanolsonx",
    name: "solarized",
    displayName: "Solarized Dark",
    description: "Precision-engineered low-glare dark color scheme by Ethan Schoonover.",
    version: "2.0.3",
    type: "dark",
    preview: { bg: "#002b36", surface: "#073642", fg: "#eee8d5", accent: "#268bd2" },
    curated: true,
    offlineTheme: {
      name: "Solarized Dark",
      type: "dark",
      colors: {
        "editor.background": "#002b36",
        "sideBar.background": "#073642",
        "panel.background": "#073642",
        "editorWidget.background": "#073642",
        "input.background": "#00212b",
        "editor.foreground": "#eee8d5",
        descriptionForeground: "#93a1a1",
        "editorLineNumber.foreground": "#586e75",
        "panel.border": "#0e4b5a",
        "list.hoverBackground": "#0b414f",
        "list.activeSelectionBackground": "#0f4e5e",
        focusBorder: "#2aa198",
        "button.background": "#268bd2",
        "button.foreground": "#fdf6e3",
        errorForeground: "#dc322f",
        "testing.iconPassed": "#859900",
        "editorWarning.foreground": "#b58900",
        "terminal.ansiMagenta": "#d33682",
      },
      tokenColors: makeTokens({
        comment: "#586e75",
        keyword: "#859900",
        string: "#2aa198",
        number: "#d33682",
        func: "#268bd2",
        type: "#b58900",
        variable: "#93a1a1",
        operator: "#cb4b16",
        tag: "#268bd2",
      }),
    },
  },
  {
    id: "openvsx:ryanolsonx.solarized/solarized-light",
    extensionId: "ryanolsonx.solarized",
    namespace: "ryanolsonx",
    name: "solarized",
    displayName: "Solarized Light",
    description: "Warm parchment light palette designed to ease eye fatigue.",
    version: "2.0.3",
    type: "light",
    preview: { bg: "#fdf6e3", surface: "#eee8d5", fg: "#586e75", accent: "#268bd2" },
    curated: true,
    offlineTheme: {
      name: "Solarized Light",
      type: "light",
      colors: {
        "editor.background": "#fdf6e3",
        "sideBar.background": "#eee8d5",
        "panel.background": "#eee8d5",
        "editorWidget.background": "#f7f0dc",
        "input.background": "#ffffff",
        "editor.foreground": "#405259",
        descriptionForeground: "#586e75",
        "editorLineNumber.foreground": "#839496",
        "panel.border": "#dcd5c0",
        "list.hoverBackground": "#e6dfcb",
        "list.activeSelectionBackground": "#dcd4be",
        focusBorder: "#268bd2",
        "button.background": "#268bd2",
        "button.foreground": "#fdf6e3",
        errorForeground: "#dc322f",
        "testing.iconPassed": "#859900",
        "editorWarning.foreground": "#b58900",
        "terminal.ansiMagenta": "#d33682",
      },
      tokenColors: makeTokens({
        comment: "#93a1a1",
        keyword: "#859900",
        string: "#2aa198",
        number: "#d33682",
        func: "#268bd2",
        type: "#b58900",
        variable: "#586e75",
        operator: "#cb4b16",
        tag: "#268bd2",
      }),
    },
  },
];

export function searchCuratedOpenVsxThemes(query: string): OpenVsxCatalogItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...CURATED_OPENVSX_THEMES];
  return CURATED_OPENVSX_THEMES.filter((item) => {
    const haystack = `${item.displayName} ${item.extensionId} ${item.description} ${item.type}`.toLowerCase();
    return haystack.includes(normalized);
  });
}

/**
 * Query `/api/themes/openvsx/search?q=...` for live Open VSX themes, merging curated offline
 * matches and gracefully falling back to the curated list when offline or unavailable.
 */
export async function searchOpenVsxThemes(
  query: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; size?: number } = {},
): Promise<OpenVsxSearchResponse> {
  const trimmed = query.trim();
  const curatedMatches = searchCuratedOpenVsxThemes(trimmed);
  const fetchFn = options.fetchImpl ?? fetch;

  try {
    const params = new URLSearchParams();
    if (trimmed) params.set("q", trimmed);
    if (options.size) params.set("size", String(options.size));
    const response = await fetchFn(`/api/themes/openvsx/search?${params.toString()}`, {
      signal: options.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`Open VSX search failed (HTTP ${response.status})`);
    }
    const data = (await response.json()) as ServerSearchPayload;
    const remoteItems: OpenVsxCatalogItem[] = (data.extensions ?? []).map((ext) => ({
      id: `openvsx:${ext.extensionId.toLowerCase()}`,
      extensionId: ext.extensionId,
      namespace: ext.namespace,
      name: ext.name,
      displayName: ext.displayName,
      description: ext.description,
      version: ext.version,
      type: /\blight\b/i.test(`${ext.displayName} ${ext.name}`) ? "light" : "dark",
      preview: /\blight\b/i.test(`${ext.displayName} ${ext.name}`)
        ? { bg: "#f6f7fb", surface: "#eceef4", fg: "#232634", accent: "#3b82f6" }
        : { bg: "#1a1b26", surface: "#16161e", fg: "#e5e7eb", accent: "#60a5fa" },
      curated: false,
      downloadCount: ext.downloadCount,
      downloadUrl: ext.downloadUrl,
      iconUrl: ext.iconUrl,
    }));

    const seenExtensionIds = new Set(curatedMatches.map((item) => item.extensionId.toLowerCase()));
    const merged = [
      ...curatedMatches,
      ...remoteItems.filter((item) => !seenExtensionIds.has(item.extensionId.toLowerCase())),
    ];
    return { query: trimmed, items: merged, offline: false };
  } catch (error) {
    return {
      query: trimmed,
      items: curatedMatches,
      offline: true,
      error: error instanceof Error ? error.message : "Offline mode: showing curated themes.",
    };
  }
}

/**
 * Install a curated offline theme immediately, or fetch and extract a live Open VSX extension via
 * `POST /api/themes/openvsx/fetch` and map all contributed themes to `ImportedTheme[]`.
 */
export async function installOpenVsxTheme(
  item: Pick<OpenVsxCatalogItem, "id" | "extensionId" | "namespace" | "name" | "displayName" | "version" | "downloadUrl" | "offlineTheme">,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; preferOffline?: boolean } = {},
): Promise<{ themes: ImportedTheme[]; warnings: string[]; usedOfflineFallback: boolean }> {
  const fromOffline = () => {
    if (!item.offlineTheme) return null;
    const parsed = parseVsCodeTheme(item.offlineTheme, {
      id: item.id,
      name: item.displayName,
      source: "openvsx",
      extensionId: item.extensionId,
      version: item.version,
    });
    return { themes: [parsed.theme], warnings: parsed.warnings, usedOfflineFallback: true };
  };

  if (options.preferOffline && item.offlineTheme) {
    return fromOffline()!;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const response = await fetchFn("/api/themes/openvsx/fetch", {
      method: "POST",
      signal: options.signal,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        extensionId: item.extensionId,
        namespace: item.namespace,
        name: item.name,
        ...(item.version ? { version: item.version } : {}),
        ...(item.downloadUrl ? { downloadUrl: item.downloadUrl } : {}),
      }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `Failed to download Open VSX theme (HTTP ${response.status})`);
    }
    const data = (await response.json()) as ServerFetchPayload;
    const themes: ImportedTheme[] = [];
    const warnings: string[] = [];
    for (const extracted of data.themes ?? []) {
      const parsed = parseVsCodeTheme(extracted.theme, {
        id: extracted.id,
        name: extracted.label,
        source: "openvsx",
        extensionId: data.extensionId,
        version: data.version,
      });
      themes.push(parsed.theme);
      warnings.push(...parsed.warnings);
    }
    if (themes.length === 0) throw new Error("No valid color themes found in extension.");
    return { themes, warnings, usedOfflineFallback: false };
  } catch (error) {
    const fallback = fromOffline();
    if (fallback) return fallback;
    throw error;
  }
}
