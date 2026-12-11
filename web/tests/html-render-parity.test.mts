import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { JSDOM } from "jsdom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as unknown as typeof MessageChannel;

const window = domWindow(
  new Window({
    url: "https://html-render-parity.test/",
    width: 1280,
    height: 840,
    settings: { navigation: { disableChildFrameNavigation: true } },
  }),
);
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "MessageEvent",
  "DOMParser",
  "XMLSerializer",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Blob",
  "File",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const shared = fileURLToPath(new URL("../../shared/", import.meta.url));

const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "html-render-parity-test-entry",
      resolveId: (id) => (id.endsWith("virtual:html-render-parity") ? "\0html-render-parity" : undefined),
      load: (id) =>
        id === "\0html-render-parity"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export * from ${JSON.stringify(`${shared}theme-preferences.mts`)};
            export * from ${JSON.stringify(`${src}lib/vscodeThemeImport.ts`)};
            export * from ${JSON.stringify(`${src}lib/themeEngine.ts`)};
            export * from ${JSON.stringify(`${src}lib/htmlRenderProtocol.ts`)};
            export * from ${JSON.stringify(`${src}lib/workspacePage.ts`)};
            export * from ${JSON.stringify(`${src}lib/useHtmlRenderTheme.ts`)};
            export { setKeyboardShortcutsMode } from ${JSON.stringify(`${src}lib/shortcuts.ts`)};
            export { HtmlRenderFrame } from ${JSON.stringify(`${src}components/HtmlRenderFrame.tsx`)};
            export { HtmlRenderDialog } from ${JSON.stringify(`${src}components/HtmlRenderDialog.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:html-render-parity", write: false },
});

const entry = entryChunk(bundle);
const testDir = await mkdtemp(join(tmpdir(), "bot-html-render-parity-"));
const testEntry = join(testDir, "bundle.mjs");
await writeFile(testEntry, entry.code);

const mod = await import(pathToFileURL(testEntry).href);
const {
  createElement: h,
  act,
  createRoot,
  DEFAULT_THEME_PREFERENCES,
  parseVsCodeTheme,
  applyThemePreferences,
  HTML_RENDER_CSP,
  HTML_RENDER_DIALOG_MAX_WIDTH,
  HTML_RENDER_HEIGHT_CACHE_MAX,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SANDBOX,
  HTML_RENDER_THEME_MESSAGE_TYPE,
  HTML_RENDER_RESIZE_MESSAGE_TYPE,
  HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
  LruHeightCache,
  measuredContentHeights,
  heightCacheKey,
  resolveBreakpointHeight,
  resolveInitialRenderHeight,
  computeZoomedLayoutWidth,
  parseCssColor,
  contrastRatioCss,
  graphicColorOn,
  buildAccessibleChartPalette,
  buildHtmlRenderSrcDoc,
  buildStandaloneDownloadHtml,
  renderHtmlToPngBlob,
  themedWorkspacePage,
  readActiveHtmlRenderTheme,
  buildHtmlPreviewThemePayload,
  setKeyboardShortcutsMode,
  HtmlRenderFrame,
  HtmlRenderDialog,
} = mod;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (fn: () => unknown) => {
  await act(async () => {
    await fn();
    await flush();
  });
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  measuredContentHeights.clear();
  document.documentElement.className = "dark";
  document.documentElement.dataset.palette = "amoled";
  document.documentElement.dataset.themeId = "amoled";
  document.documentElement.removeAttribute("style");
  document.head.replaceChildren();
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await settle(() => root.unmount());
  document.body.replaceChildren();
  document.body.style.overflow = "";
});

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(testDir, { recursive: true });
});

test("width-breakpoint height interpolation clamps bounds, interpolates linearly, and respects 20,000px cap", () => {
  const heights = [
    [1144, 420],
    [320, 920],
    [720, 620],
  ] as const;

  assert.equal(resolveBreakpointHeight(heights, 240), 920);
  assert.equal(resolveBreakpointHeight(heights, 320), 920);
  assert.equal(resolveBreakpointHeight(heights, 520), 770);
  assert.equal(resolveBreakpointHeight(heights, 720), 620);
  assert.equal(resolveBreakpointHeight(heights, 932), 520);
  assert.equal(resolveBreakpointHeight(heights, 1144), 420);
  assert.equal(resolveBreakpointHeight(heights, 1800), 420);

  // Fallback and upper bound cap at HTML_RENDER_MAX_FIT_HEIGHT (20,000px)
  assert.equal(HTML_RENDER_MAX_FIT_HEIGHT, 20_000);
  assert.equal(resolveBreakpointHeight([], 600, 512), 512);
  assert.equal(resolveBreakpointHeight([[320, 35_000]], 320), 20_000);
  assert.equal(resolveBreakpointHeight([[320, 16_500]], 320), 16_500);
});

test("LRU measuredContentHeights cache enforces 200-entry capacity, LRU eviction order, and 20,000px cap", () => {
  assert.equal(measuredContentHeights.capacity, HTML_RENDER_HEIGHT_CACHE_MAX);
  assert.equal(measuredContentHeights.capacity, 200);

  const lru = new LruHeightCache(3);
  lru.set("a", 400);
  lru.set("b", 500);
  lru.set("c", 600);
  // Touch "a" so "b" becomes least recently used
  assert.equal(lru.get("a"), 400);
  lru.set("d", 700);
  assert.equal(lru.has("b"), false);
  assert.equal(lru.has("a"), true);
  assert.equal(lru.has("c"), true);
  assert.equal(lru.has("d"), true);

  // Cap at 20,000px and ignore invalid values
  assert.equal(lru.set("huge", 45_000), 20_000);
  assert.equal(lru.get("huge"), 20_000);
  assert.equal(lru.set("bad", Number.NaN), undefined);
  assert.equal(lru.set("neg", -20), undefined);

  // Shared 200-entry cache evicts oldest entries past 200
  for (let i = 0; i < 205; i++) {
    measuredContentHeights.set(`item-${i}@640`, 300 + i);
  }
  assert.equal(measuredContentHeights.size, 200);
  assert.equal(measuredContentHeights.has("item-0@640"), false);
  assert.equal(measuredContentHeights.has("item-4@640"), false);
  assert.equal(measuredContentHeights.get("item-204@640"), 504);

  // Width bucketing stabilizes minor jitter
  assert.equal(heightCacheKey("viz-1", 641), heightCacheKey("viz-1", 639));
  assert.notEqual(heightCacheKey("viz-1", 640), heightCacheKey("viz-1", 720));

  // Initial height prefers LRU cache hit over breakpoint estimate
  const customCache = new LruHeightCache(10);
  customCache.set(heightCacheKey("viz-2", 640), 1_850);
  assert.equal(
    resolveInitialRenderHeight({
      cacheKey: "viz-2",
      containerWidth: 640,
      heights: [[640, 480]],
      cache: customCache,
    }),
    1_850,
  );
});

test("WCAG 3:1 graphicColorOn contrast solver handles hex, rgb, hsl, oklch, and all built-in + custom themes", () => {
  // Color parsing across formats
  assert.deepEqual(parseCssColor("#3b82f6"), [59, 130, 246, 1]);
  assert.deepEqual(parseCssColor("rgb(59 130 246 / 50%)"), [59, 130, 246, 0.5]);
  assert.ok(parseCssColor("oklch(0.759 0.106 242)") !== null);
  assert.ok(parseCssColor("hsl(210 80% 50%)") !== null);
  assert.ok(parseCssColor("color(srgb 0.2 0.5 0.9)") !== null);

  // Preserves already high-contrast colors
  const preserved = graphicColorOn("#60a5fa", "#000000", 3);
  assert.equal(preserved, "#60a5fa");

  // Solves low-contrast dark-on-dark to >= 3.0:1
  const fixedDark = graphicColorOn("#1f1e2e", "#000000", 3);
  assert.ok((contrastRatioCss(fixedDark, "#000000") ?? 0) >= 3.0);

  // Solves low-contrast light-on-light to >= 3.0:1
  const fixedLight = graphicColorOn("#e5e7eb", "#ffffff", 3);
  assert.ok((contrastRatioCss(fixedLight, "#ffffff") ?? 0) >= 3.0);

  // Solves OKLCH low-contrast foreground on OKLCH background
  const fixedOklch = graphicColorOn("oklch(0.92 0.03 326)", "oklch(0.982 0.010 326)", 3);
  assert.ok((contrastRatioCss(fixedOklch, "oklch(0.982 0.010 326)") ?? 0) >= 3.0);

  // Every built-in palette (dark + light faces) guarantees WCAG >= 3:1 on accent and all 6 chart tokens
  const cases: Array<[dark: boolean, palette: string]> = [
    [true, "amoled"],
    [true, "graphite"],
    [true, "grokbot"],
    [false, "grokbot"],
    [true, "midnight"],
    [false, "midnight"],
    [true, "t3"],
    [false, "t3"],
    [true, "t3-chat"],
    [false, "t3-chat"],
    [true, "grove"],
    [false, "grove"],
    [true, "ocean"],
    [false, "ocean"],
    [true, "ember"],
    [false, "ember"],
    [true, "iris"],
    [false, "iris"],
  ];

  for (const [dark, palette] of cases) {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.themeId = palette;
    const tokens = readActiveHtmlRenderTheme(document);
    const accentRatio = contrastRatioCss(tokens.accent, tokens.background) ?? 0;
    assert.ok(accentRatio >= 3.0, `${palette} (${dark ? "dark" : "light"}) accent contrast ${accentRatio} >= 3`);
    assert.equal(tokens.charts.length, 6);
    assert.equal(new Set(tokens.charts).size, 6, `${palette} charts are 6 distinct colors`);
    for (const c of tokens.charts) {
      const ratio = contrastRatioCss(c, tokens.background) ?? 0;
      assert.ok(ratio >= 3.0, `${palette} chart color ${c} contrast ${ratio} >= 3`);
    }
  }

  // Custom imported VS Code theme + custom fonts flow into active theme & htmlPreviewTheme payload
  const parsed = parseVsCodeTheme(
    {
      name: "Oceanic Test",
      type: "dark",
      colors: {
        "editor.background": "#101828",
        "editor.foreground": "#f8fafc",
        "sideBar.background": "#0b1220",
        "focusBorder": "#38bdf8",
        "button.background": "#38bdf8",
      },
    },
    { id: "vscode:oceanic-test", source: "vscode" },
  );
  applyThemePreferences(
    {
      ...DEFAULT_THEME_PREFERENCES,
      themeSource: "vscode",
      activeThemeId: parsed.theme.id,
      importedThemes: [parsed.theme],
      typography: {
        ...DEFAULT_THEME_PREFERENCES.typography,
        sansFamily: '"Inter", sans-serif',
        codeFamily: '"JetBrains Mono", monospace',
      },
    },
    { doc: document },
  );

  const customTokens = readActiveHtmlRenderTheme(document);
  assert.equal(customTokens.palette, "custom");
  assert.equal(customTokens.background, "#101828");
  assert.equal(customTokens.fontSans, '"Inter", sans-serif');
  assert.equal(customTokens.fontMono, '"JetBrains Mono", monospace');

  const previewPayload = buildHtmlPreviewThemePayload(customTokens);
  assert.equal(previewPayload.mode, "dark");
  assert.equal(previewPayload.background, "#101828");
  assert.equal(previewPayload.charts.length, 6);
  assert.equal(previewPayload.cssVariables["--chart-1"], customTokens.charts[0]);
  assert.equal(previewPayload.cssVariables["--font-sans"], '"Inter", sans-serif');

  const charts = buildAccessibleChartPalette("#38bdf8", "#101828", true);
  assert.equal(new Set(charts).size, 6);
});

test("HtmlRenderFrame renders interactively inline, enforces strict CSP/sandbox, caches height, and pushes live theme via postMessage without srcDoc reload", async () => {
  const sampleHtml = "<!doctype html><html><body><div id='app'>Interactive chart</div></body></html>";
  let paletteCalls = 0;
  let expandCalls = 0;
  const cache = new LruHeightCache(20);

  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: sampleHtml,
        title: "Revenue Dashboard",
        cacheKey: "att-rev-1",
        heights: [
          [320, 740],
          [1144, 480],
        ],
        heightCache: cache,
        onExpand: () => {
          expandCalls++;
        },
        onCommandPalette: () => {
          paletteCalls++;
        },
      }),
    ),
  );

  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  assert.ok(iframe, "iframe mounted");
  assert.equal(iframe.getAttribute("sandbox"), HTML_RENDER_SANDBOX);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.ok(!iframe.closest("[inert]"), "inline iframe is directly interactive (never inert)");
  assert.ok(iframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`), "strict CSP injected");
  assert.ok(iframe.srcdoc.includes('<style id="t3-theme">'), "theme style injected");

  const initialSrcDoc = iframe.srcdoc;
  const posted: unknown[] = [];
  const fakeWin = {
    postMessage: (msg: unknown) => {
      posted.push(msg);
    },
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

  // Switch Threebot theme live: must push `postMessage` WITHOUT changing `iframe.srcdoc`!
  await settle(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.palette = "ocean";
    document.documentElement.dataset.themeId = "ocean";
  });
  await window.happyDOM.waitUntilComplete();
  await settle(() => {});

  assert.equal(iframe.srcdoc, initialSrcDoc, "srcDoc MUST NOT reload on live theme update");
  const themeMsg = posted.find(
    (msg): msg is { type: string; colorScheme: string; css: string } =>
      typeof msg === "object" && msg !== null && (msg as { type?: string }).type === HTML_RENDER_THEME_MESSAGE_TYPE,
  );
  assert.ok(themeMsg, "live theme update pushed via postMessage");
  assert.equal(themeMsg.colorScheme, "light");
  assert.match(themeMsg.css, /color-scheme:light/);

  // Height update from foreign source is ignored; valid message updates height up to 20,000px & caches it
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: window,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 1500 },
      }),
    ),
  );
  assert.notEqual(iframe.style.height, "1500px");

  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 3450 },
      }),
    ),
  );
  assert.equal(iframe.style.height, "3450px");

  // Cap at 20,000px
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 35_000 },
      }),
    ),
  );
  assert.equal(iframe.style.height, "20000px");

  // Forwarded Cmd+K shortcut respects shortcut policy: ignored in regular browser tabs by default, forwarded when enabled
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCalls, 0);

  await settle(() => {
    setKeyboardShortcutsMode("always");
  });
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCalls, 1);
  await settle(() => {
    setKeyboardShortcutsMode("auto");
  });

  // Expand button fires callback
  const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Open visual, Revenue Dashboard"]');
  assert.ok(expandBtn);
  await settle(() => expandBtn.click());
  assert.equal(expandCalls, 1);

  // Remount with same cacheKey immediately restores cached 20,000px height (zero jump)
  await settle(() => root.unmount());
  root = createRoot(host);
  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: sampleHtml,
        title: "Revenue Dashboard",
        cacheKey: "att-rev-1",
        heights: [[1144, 480]],
        heightCache: cache,
      }),
    ),
  );
  assert.equal((host.querySelector("iframe") as HTMLIFrameElement).style.height, "20000px");
});

test("HtmlRenderDialog supports zoom reflow math (width / zoom), 1144px + Wide toggle, strict CSP/sandbox, shortcut forwarding, and HTML/PNG export", async () => {
  // Verify pure zoom reflow math
  assert.equal(computeZoomedLayoutWidth(1144, 1), 1144);
  assert.equal(computeZoomedLayoutWidth(1144, 1.25), 915.2);
  assert.equal(computeZoomedLayoutWidth(1144, 0.5), 2288);
  assert.equal(computeZoomedLayoutWidth(1144, 2), 572);

  let closedCount = 0;
  let paletteCount = 0;
  let downloadedHtml: { html: string; filename: string } | null = null;
  let savedPngArgs: { width: number; height: number; title: string } | null = null;

  const sampleHtml = "<!doctype html><html><body><h1>Quarterly Report</h1><p>Interactive table</p></body></html>";

  await settle(() =>
    root.render(
      h(HtmlRenderDialog, {
        open: true,
        onClose: () => {
          closedCount++;
        },
        html: sampleHtml,
        title: "Quarterly Report",
        onCommandPalette: () => {
          paletteCount++;
        },
        onDownloadHtml: (args) => {
          downloadedHtml = { html: args.html, filename: args.filename };
        },
        onSavePng: async (args) => {
          savedPngArgs = { width: args.width, height: args.height, title: args.title };
        },
      }),
    ),
  );

  const dialog = document.querySelector<HTMLDialogElement>("dialog[data-html-render-dialog]");
  assert.ok(dialog, "dialog rendered");
  assert.equal(dialog.dataset.wide, "false");

  const column = dialog.querySelector<HTMLElement>(".html-render-dialog-column");
  assert.ok(column);
  assert.equal(column.style.maxWidth, `${HTML_RENDER_DIALOG_MAX_WIDTH}px`);

  // Security invariants: strict sandbox="allow-scripts", NO allow-popups, NO target="_blank" raw asset links
  const iframe = dialog.querySelector<HTMLIFrameElement>("iframe");
  assert.ok(iframe);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.equal(iframe.getAttribute("sandbox")?.includes("allow-popups"), false);
  assert.equal(iframe.getAttribute("sandbox")?.includes("allow-same-origin"), false);
  assert.ok(iframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`));
  assert.equal(dialog.querySelector('a[target="_blank"]'), null, "no unguarded target=_blank asset link");

  // Zoom controls: 100% -> 125% reflows iframe layout width at `columnWidth / 1.25`
  const zoomIn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
  const zoomOut = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]');
  const zoomReset = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reset zoom"]');
  assert.ok(zoomIn && zoomOut && zoomReset);
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "100%");

  const shell = dialog.querySelector<HTMLElement>(".html-render-dialog-zoom-shell");
  assert.ok(shell);
  const baseWidth = Number(shell.dataset.layoutWidth);
  assert.ok(baseWidth > 0 && baseWidth <= HTML_RENDER_DIALOG_MAX_WIDTH);

  await settle(() => zoomIn.click());
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "125%");
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 1.25));
  assert.equal(iframe.style.transform, "scale(1.25)");

  // Zoom all the way up to 200% and verify clamp + disabled button
  for (let i = 0; i < 6; i++) {
    await settle(() => zoomIn.click());
  }
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "200%");
  assert.equal(zoomIn.disabled, true);
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 2));

  // Reset returns to 100%, zoom out clamps at 50%
  await settle(() => zoomReset.click());
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "100%");
  for (let i = 0; i < 4; i++) {
    await settle(() => zoomOut.click());
  }
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "50%");
  assert.equal(zoomOut.disabled, true);
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 0.5));
  await settle(() => zoomReset.click());

  // Wide toggle removes 1144px cap
  const wideBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Wide width"]');
  assert.ok(wideBtn);
  assert.equal(wideBtn.getAttribute("aria-pressed"), "false");
  await settle(() => wideBtn.click());
  assert.equal(dialog.dataset.wide, "true");
  assert.equal(column.style.maxWidth, "none");

  // Download .html generates sanitized standalone HTML (CSP + opaque bg + no bridge script)
  const dlHtmlBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Download HTML"]');
  assert.ok(dlHtmlBtn);
  await settle(() => dlHtmlBtn.click());
  assert.ok(downloadedHtml);
  assert.equal(downloadedHtml.filename, "quarterly-report.html");
  assert.match(downloadedHtml.html, /^<!doctype html>/i);
  assert.ok(downloadedHtml.html.includes(`content="${HTML_RENDER_CSP}"`));
  assert.ok(!downloadedHtml.html.includes("data-t3-html-render-bridge"));

  const standaloneCheck = buildStandaloneDownloadHtml(
    '<base href="https://evil.test"><script data-t3-html-render-bridge>1</script><p>Safe</p>',
    readActiveHtmlRenderTheme(document),
    "Test",
  );
  assert.ok(!standaloneCheck.includes("<base"));
  assert.ok(!standaloneCheck.includes("data-t3-html-render-bridge"));

  // Save PNG invokes export handler
  const savePngBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Save PNG"]');
  assert.ok(savePngBtn);
  await settle(() => savePngBtn.click());
  assert.ok(savedPngArgs);
  assert.equal(savedPngArgs.title, "Quarterly Report");

  // Forwarded shortcuts & live theme postMessage without srcDoc reload from dialog iframe
  const dialogPosted: unknown[] = [];
  const fakeWin = {
    postMessage: (msg: unknown) => {
      dialogPosted.push(msg);
    },
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

  const dialogInitialSrcDoc = iframe.srcdoc;
  await settle(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.palette = "grove";
    document.documentElement.dataset.themeId = "grove";
  });
  await window.happyDOM.waitUntilComplete();
  await settle(() => {});
  assert.equal(iframe.srcdoc, dialogInitialSrcDoc, "dialog srcDoc must not reload on live theme change");
  assert.ok(
    dialogPosted.some(
      (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        (msg as { type?: string }).type === HTML_RENDER_THEME_MESSAGE_TYPE,
    ),
    "dialog pushes live theme update via postMessage",
  );

  await settle(() => {
    setKeyboardShortcutsMode("always");
  });
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCount, 1);
  await settle(() => {
    setKeyboardShortcutsMode("auto");
  });

  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "Escape",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(closedCount, 1);
});

test("prefix-only CSP injection defeats quoted-attribute '>' and '<!-->' HTML5 parser bypasses (B1)", () => {
  const theme = readActiveHtmlRenderTheme(document);
  const attacks = [
    '<html data-x="><img src=https://evil.example/a.png><script src=https://evil.example/a.js></script><body>hi</body></html>',
    '<html><head data-x="><script src=https://evil.example/b.js></script></head><body>hi</body></html>',
    '<!--><script src="https://evil.example/c.js"></script><!-- --><html><head></head><body>hi</body></html>',
  ];

  for (const payload of attacks) {
    for (const [label, docHtml] of [
      ["buildHtmlRenderSrcDoc", buildHtmlRenderSrcDoc(payload, theme)],
      ["buildStandaloneDownloadHtml", buildStandaloneDownloadHtml(payload, theme, "Attack")],
      ["themedWorkspacePage", themedWorkspacePage(payload, true)],
    ] as const) {
      const dom = new JSDOM(docHtml);
      const parsedDoc = dom.window.document;
      const cspMeta = parsedDoc.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
      assert.ok(cspMeta, `${label} must produce a real <meta http-equiv="Content-Security-Policy"> in <head> for ${payload}`);
      assert.match(cspMeta.getAttribute("content") ?? "", /default-src 'none'/);
      const firstScript = parsedDoc.querySelector("script");
      if (firstScript) {
        assert.ok(
          Boolean(cspMeta.compareDocumentPosition(firstScript) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
          `${label}: CSP meta must precede every <script> in parsed DOM order`,
        );
      }
      dom.window.close();
    }
  }
});

test("renderHtmlToPngBlob sanitizes in an inert document and strips external URLs before serialization (S2)", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const capturedBlobs: string[] = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origCreateElement = document.createElement.bind(document);
  let liveDivInnerHtmlTouched = false;

  URL.createObjectURL = ((blob: Blob) => {
    void blob.text().then((text) => capturedBlobs.push(text));
    return "blob:png-test";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
  document.createElement = ((tag: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tag, options);
    if (tag.toLowerCase() === "div") {
      const desc = Object.getOwnPropertyDescriptor(window.Element.prototype, "innerHTML");
      Object.defineProperty(el, "innerHTML", {
        configurable: true,
        get() { return desc?.get?.call(this) ?? ""; },
        set(val: string) {
          if (val.includes("evil.example") || val.includes("Safe chart")) liveDivInnerHtmlTouched = true;
          desc?.set?.call(this, val);
        },
      });
    }
    if (tag.toLowerCase() === "canvas") {
      (el as unknown as Record<string, unknown>).getContext = () => ({
        scale() {},
        fillRect() {},
        strokeRect() {},
        fillText() {},
        drawImage() {},
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
      });
      (el as unknown as Record<string, unknown>).toBlob = (cb: (b: Blob | null) => void) =>
        cb(new Blob(["png"], { type: "image/png" }));
    }
    if (tag.toLowerCase() === "img") {
      (el as unknown as Record<string, unknown>).decode = async () => {};
    }
    return el;
  }) as typeof document.createElement;

  try {
    const malicious =
      '<div style="background:url(https://evil.example/bg.png)"><h1>Safe chart</h1>' +
      '<img src="https://evil.example/leak.png" srcset="https://evil.example/2x.png 2x, data:image/png;base64,AA== 1x" />' +
      '<video poster="https://evil.example/poster.jpg"></video>' +
      '<img src="data:image/png;base64,iVBORw0KGgo=" /></div>';
    const png = await renderHtmlToPngBlob(malicious, theme, { width: 640, height: 400, title: "Chart" });
    assert.equal(png.type, "image/png");
    await flush();
    assert.equal(liveDivInnerHtmlTouched, false, "untrusted HTML must never be assigned to a live document element");
    assert.ok(capturedBlobs.length >= 1, "SVG blob was created");
    assert.doesNotMatch(capturedBlobs[0]!, /evil\.example/, "all external image/media/style URLs stripped from serialized SVG");
    assert.match(capturedBlobs[0]!, /data:image\/png;base64,iVBORw0KGgo=/, "safe data: URI images preserved");
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    document.createElement = origCreateElement;
  }
});
