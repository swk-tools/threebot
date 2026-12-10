import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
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
    url: "https://visualizations-extra.test/",
    width: 1200,
    height: 820,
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
  "PointerEvent",
  "WheelEvent",
  "KeyboardEvent",
  "MessageEvent",
  "DOMParser",
  "XMLSerializer",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Blob",
  "File",
  "Image",
]) {
  if (window[key] !== undefined) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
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
      name: "visualizations-extra-test-entry",
      resolveId: (id) => (id.endsWith("virtual:visualizations-extra") ? "\0visualizations-extra" : undefined),
      load: (id) =>
        id === "\0visualizations-extra"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export * from ${JSON.stringify(`${shared}theme-preferences.mts`)};
            export * from ${JSON.stringify(`${src}lib/vscodeThemeImport.ts`)};
            export * from ${JSON.stringify(`${src}lib/themeEngine.ts`)};
            export * from ${JSON.stringify(`${src}lib/htmlRenderProtocol.ts`)};
            export * from ${JSON.stringify(`${src}lib/useHtmlRenderTheme.ts`)};
            export * from ${JSON.stringify(`${src}lib/mermaidTheme.ts`)};
            export * from ${JSON.stringify(`${src}lib/pinchZoom.ts`)};
            export * from ${JSON.stringify(`${src}lib/tablePngExport.ts`)};
            export * from ${JSON.stringify(`${src}components/MermaidExportBar.tsx`)};
            export * from ${JSON.stringify(`${src}components/CodeBlockPreview.tsx`)};
            export * from ${JSON.stringify(`${src}components/ImageAnnotatorModal.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:visualizations-extra", write: false },
});

const entry = entryChunk(bundle);
const testDir = await mkdtemp(join(tmpdir(), "bot-visualizations-extra-"));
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
  HTML_RENDER_SANDBOX,
  readActiveHtmlRenderTheme,
  buildMermaidThemeVariables,
  buildMermaidConfig,
  pinchDistance,
  pinchMidpoint,
  computePinchScale,
  computeZoomOriginPan,
  attachPinchZoom,
  extractTableData,
  buildTableSvgMarkup,
  exportTableAsPng,
  copyTableAsPng,
  MermaidExportBar,
  normalizeSvgForExport,
  isPreviewableCodeLanguage,
  CodeBlockPreview,
  ImageAnnotatorModal,
  annotatedFileName,
  drawAnnotation,
  flattenAnnotationsToBlob,
} = mod;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (fn: () => unknown) => {
  await act(async () => {
    await fn();
    await flush();
  });
};

function mockCanvasApi() {
  const drawCalls: string[] = [];
  const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
  const originalToBlob = window.HTMLCanvasElement.prototype.toBlob;

  const fakeCtx = {
    save: () => drawCalls.push("save"),
    restore: () => drawCalls.push("restore"),
    scale: () => drawCalls.push("scale"),
    clearRect: () => drawCalls.push("clearRect"),
    fillRect: () => drawCalls.push("fillRect"),
    strokeRect: () => drawCalls.push("strokeRect"),
    beginPath: () => drawCalls.push("beginPath"),
    closePath: () => drawCalls.push("closePath"),
    moveTo: () => drawCalls.push("moveTo"),
    lineTo: () => drawCalls.push("lineTo"),
    quadraticCurveTo: () => drawCalls.push("quadraticCurveTo"),
    clip: () => drawCalls.push("clip"),
    fill: () => drawCalls.push("fill"),
    stroke: () => drawCalls.push("stroke"),
    fillText: (text: string) => drawCalls.push(`fillText:${text}`),
    strokeText: (text: string) => drawCalls.push(`strokeText:${text}`),
    drawImage: () => drawCalls.push("drawImage"),
    measureText: (text: string) => ({ width: text.length * 8 }),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
  };

  Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => fakeCtx,
  });
  Object.defineProperty(window.HTMLCanvasElement.prototype, "toBlob", {
    configurable: true,
    value: (cb: (blob: Blob | null) => void, type = "image/png") => {
      cb(new Blob(["fake-png-bytes"], { type }));
    },
  });

  return {
    drawCalls,
    restore: () => {
      Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
        configurable: true,
        value: originalGetContext,
      });
      Object.defineProperty(window.HTMLCanvasElement.prototype, "toBlob", {
        configurable: true,
        value: originalToBlob,
      });
    },
  };
}

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  document.documentElement.className = "dark";
  document.documentElement.dataset.palette = "ocean";
  document.documentElement.dataset.themeId = "ocean";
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

test("buildMermaidThemeVariables and buildMermaidConfig adapt richly to active palettes and custom VS Code themes", () => {
  document.documentElement.className = "dark";
  document.documentElement.dataset.palette = "ocean";
  const oceanTheme = readActiveHtmlRenderTheme(document);
  const oceanVars = buildMermaidThemeVariables(oceanTheme);

  document.documentElement.dataset.palette = "ember";
  const emberTheme = readActiveHtmlRenderTheme(document);
  const emberVars = buildMermaidThemeVariables(emberTheme);

  assert.equal(oceanVars.darkMode, true);
  assert.equal(emberVars.darkMode, true);
  assert.notEqual(oceanVars.primaryBorderColor, emberVars.primaryBorderColor, "palette-specific accent border");
  assert.notEqual(oceanVars.primaryColor, emberVars.primaryColor, "palette-specific node surface tint");
  assert.equal(oceanVars.pie1, oceanTheme.charts[0]);
  assert.equal(oceanVars.pie6, oceanTheme.charts[5]);
  assert.equal(oceanVars.git0, oceanTheme.charts[0]);

  const parsed = parseVsCodeTheme(
    {
      name: "Emerald Custom",
      type: "dark",
      colors: {
        "editor.background": "#0a1914",
        "editor.foreground": "#ecfdf5",
        "focusBorder": "#10b981",
      },
    },
    { id: "vscode:emerald-custom", source: "vscode" },
  );
  applyThemePreferences(
    {
      ...DEFAULT_THEME_PREFERENCES,
      themeSource: "vscode",
      activeThemeId: parsed.theme.id,
      importedThemes: [parsed.theme],
      typography: { ...DEFAULT_THEME_PREFERENCES.typography, sansFamily: '"IBM Plex Sans", sans-serif' },
    },
    { doc: document },
  );

  const config = buildMermaidConfig(readActiveHtmlRenderTheme(document));
  assert.equal(config.theme, "base");
  assert.equal(config.securityLevel, "strict");
  assert.equal(config.htmlLabels, false);
  assert.equal(config.fontFamily, '"IBM Plex Sans", sans-serif');
  assert.equal(config.themeVariables?.background, "#0a1914");
});

test("MermaidExportBar supports Copy PNG to clipboard and Download SVG", async () => {
  const sampleSvg = '<svg viewBox="0 0 200 100"><rect width="200" height="100" fill="#3b82f6"/></svg>';
  const normalized = normalizeSvgForExport(sampleSvg);
  assert.match(normalized.svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal(normalized.width, 200);
  assert.equal(normalized.height, 100);

  let downloaded: { svg: string; filename: string; type: string } | null = null;
  const clipboardWrites: unknown[] = [];

  class MockClipboardItem {
    items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  }

  await settle(() =>
    root.render(
      h(MermaidExportBar, {
        svg: sampleSvg,
        filename: "Auth Flow",
        clipboard: {
          write: async (items: unknown) => {
            clipboardWrites.push(items);
          },
        } as unknown as Pick<Clipboard, "write">,
        ClipboardItemCtor: MockClipboardItem as unknown as typeof ClipboardItem,
        renderPng: async () => new Blob(["png-data"], { type: "image/png" }),
        onDownloadSvg: ({ svg, filename, blob }) => {
          downloaded = { svg, filename, type: blob.type };
        },
      }),
    ),
  );

  const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy PNG"]');
  const svgBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Download SVG"]');
  assert.ok(copyBtn && svgBtn);

  await settle(() => svgBtn.click());
  assert.ok(downloaded);
  assert.equal(downloaded.filename, "auth-flow.svg");
  assert.match(downloaded.type, /^image\/svg\+xml/);
  assert.match(downloaded.svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  await settle(() => copyBtn.click());
  assert.equal(clipboardWrites.length, 1);
  const writtenItems = clipboardWrites[0] as MockClipboardItem[];
  const pngBlob = await writtenItems[0].items["image/png"];
  assert.equal(pngBlob.type, "image/png");
  assert.equal(host.querySelector('[role="status"]')?.textContent, "Diagram PNG copied.");
});

test("pinchZoom geometry math and DOM gesture attachment scale smoothly and clean up", () => {
  assert.equal(pinchDistance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.deepEqual(pinchMidpoint({ x: 10, y: 20 }, { x: 30, y: 60 }), { x: 20, y: 40 });
  assert.equal(computePinchScale(1, 100, 200), 2);
  assert.equal(computePinchScale(1, 100, 500, { minScale: 0.5, maxScale: 3 }), 3);
  assert.equal(computePinchScale(1, 100, 10, { minScale: 0.5, maxScale: 3 }), 0.5);
  assert.equal(computePinchScale(1.5, 0, 100), 1.5);

  // Focal-point invariance: world coordinate under focal point stays fixed
  const focal = { x: 150, y: 90 };
  const prev = { scale: 1, x: 20, y: 10 };
  const next = computeZoomOriginPan(prev, 2, focal);
  assert.equal(next.scale, 2);
  assert.equal((focal.x - next.x) / next.scale, (focal.x - prev.x) / prev.scale);
  assert.equal((focal.y - next.y) / next.scale, (focal.y - prev.y) / prev.scale);

  // Attach two-finger pointer pinch & ctrl+wheel zoom to an element
  const el = document.createElement("div");
  document.body.append(el);
  let scale = 1;
  const seenScales: number[] = [];
  const detach = attachPinchZoom(el, {
    getScale: () => scale,
    onScaleChange: (nextScale) => {
      scale = nextScale;
      seenScales.push(nextScale);
    },
    minScale: 0.5,
    maxScale: 3,
  });

  const makePointer = (type: string, pointerId: number, clientX: number, clientY: number) => {
    const ev = new window.Event(type, { bubbles: true, cancelable: true }) as unknown as PointerEvent;
    Object.defineProperties(ev, {
      pointerId: { value: pointerId },
      pointerType: { value: "touch" },
      clientX: { value: clientX },
      clientY: { value: clientY },
    });
    return ev;
  };

  el.dispatchEvent(makePointer("pointerdown", 1, 100, 100));
  el.dispatchEvent(makePointer("pointerdown", 2, 200, 100)); // start dist = 100
  el.dispatchEvent(makePointer("pointermove", 2, 300, 100)); // dist = 200 -> 2x
  assert.equal(scale, 2);
  el.dispatchEvent(makePointer("pointerup", 1, 100, 100));
  el.dispatchEvent(makePointer("pointerup", 2, 300, 100));

  // Trackpad ctrl+wheel zooms in when deltaY < 0
  const wheelEv = new window.Event("wheel", { bubbles: true, cancelable: true }) as unknown as WheelEvent;
  Object.defineProperties(wheelEv, {
    ctrlKey: { value: true },
    deltaY: { value: -50 },
    clientX: { value: 150 },
    clientY: { value: 100 },
  });
  el.dispatchEvent(wheelEv);
  assert.ok(scale > 2);

  const countBeforeDetach = seenScales.length;
  detach();
  el.dispatchEvent(wheelEv);
  assert.equal(seenScales.length, countBeforeDetach, "listeners removed on cleanup");
});

test("tablePngExport extracts data, sanitizes SVG foreignObject, renders Canvas fallback PNG, and copies to clipboard", async () => {
  const canvasMock = mockCanvasApi();
  try {
    const table = document.createElement("table");
    table.innerHTML = `
      <thead>
        <tr>
          <th align="left">Metric</th>
          <th align="right">Q1</th>
          <th align="center">Status</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Revenue<script>alert(1)</script></td>
          <td onclick="evil()">$1.2M</td>
          <td><a href="javascript:alert(2)">On Track</a></td>
        </tr>
        <tr>
          <td>Latency</td>
          <td>42ms</td>
          <td>Green</td>
        </tr>
      </tbody>
    `;

    const extracted = extractTableData(table);
    assert.deepEqual(extracted.headers, ["Metric", "Q1", "Status"]);
    assert.deepEqual(extracted.alignments, ["left", "right", "center"]);
    assert.equal(extracted.rows.length, 2);
    assert.equal(extracted.rows[1][1], "42ms");

    const theme = readActiveHtmlRenderTheme(document);
    const { svg, width, height } = buildTableSvgMarkup(table, theme);
    assert.ok(width > 0 && height > 0);
    assert.ok(svg.includes("<foreignObject"));
    assert.ok(svg.includes(theme.background));
    assert.ok(!svg.includes("<script"), "scripts stripped from table SVG");
    assert.ok(!svg.includes("onclick="), "event handlers stripped from table SVG");
    assert.ok(!svg.includes("javascript:"), "javascript: href stripped from table SVG");

    const pngBlob = await exportTableAsPng(table, theme, { preferCanvasFallback: true });
    assert.equal(pngBlob.type, "image/png");
    assert.ok(canvasMock.drawCalls.some((c) => c === "fillText:Metric"));
    assert.ok(canvasMock.drawCalls.some((c) => c === "fillText:42ms"));

    const writes: unknown[] = [];
    class MockClipboardItem {
      items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }
    const copied = await copyTableAsPng(table, theme, {
      preferCanvasFallback: true,
      clipboard: {
        write: async (items: unknown) => {
          writes.push(items);
        },
      } as unknown as Pick<Clipboard, "write">,
      ClipboardItemCtor: MockClipboardItem as unknown as typeof ClipboardItem,
    });
    assert.equal(copied.type, "image/png");
    assert.equal(writes.length, 1);
  } finally {
    canvasMock.restore();
  }
});

test("CodeBlockPreview toggles Code | Preview for html, svg, and markdown/md inside strict CSP sandbox", async () => {
  assert.equal(isPreviewableCodeLanguage("html"), "html");
  assert.equal(isPreviewableCodeLanguage("SVG"), "svg");
  assert.equal(isPreviewableCodeLanguage("markdown"), "markdown");
  assert.equal(isPreviewableCodeLanguage("md"), "markdown");
  assert.equal(isPreviewableCodeLanguage("typescript"), null);
  assert.equal(isPreviewableCodeLanguage("python"), null);

  // Non-previewable language renders plain code with no toggle bar
  await settle(() =>
    root.render(
      h(
        CodeBlockPreview,
        { language: "typescript", source: "const x = 1;" },
        h("pre", null, h("code", null, "const x = 1;")),
      ),
    ),
  );
  assert.equal(host.querySelector(".code-block-preview-bar"), null);
  assert.match(host.textContent ?? "", /const x = 1;/);

  // HTML block: starts in Code mode, switches to strict CSP sandboxed iframe in Preview mode
  let expanded: { kind: string; title: string } | null = null;
  await settle(() =>
    root.render(
      h(
        CodeBlockPreview,
        {
          language: "html",
          source: "<div><h2>Live Widget</h2><button>Go</button></div>",
          onExpand: ({ kind, title }) => {
            expanded = { kind, title };
          },
        },
        h("pre", null, h("code", null, "<div><h2>Live Widget</h2></div>")),
      ),
    ),
  );
  assert.equal(host.querySelector("iframe"), null);
  const previewTab = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Preview"));
  assert.ok(previewTab);
  await settle(() => previewTab.click());

  const htmlIframe = host.querySelector<HTMLIFrameElement>("iframe");
  assert.ok(htmlIframe, "HTML preview rendered in sandboxed iframe");
  assert.equal(htmlIframe.getAttribute("sandbox"), HTML_RENDER_SANDBOX);
  assert.ok(htmlIframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`));
  assert.ok(htmlIframe.srcdoc.includes("Live Widget"));

  const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Expand HTML preview"]');
  assert.ok(expandBtn);
  await settle(() => expandBtn.click());
  assert.deepEqual(expanded, { kind: "html", title: "HTML preview" });

  // SVG block: renders in the same strict CSP sandboxed iframe
  await settle(() =>
    root.render(
      h(CodeBlockPreview, {
        language: "svg",
        source: '<svg viewBox="0 0 80 80"><circle cx="40" cy="40" r="30"/></svg>',
        defaultMode: "preview",
      }),
    ),
  );
  const svgIframe = host.querySelector<HTMLIFrameElement>("iframe");
  assert.ok(svgIframe);
  assert.equal(svgIframe.getAttribute("sandbox"), "allow-scripts");
  assert.ok(svgIframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`));
  assert.ok(svgIframe.srcdoc.includes("<circle"));

  // Markdown block: renders GFM safely with skipHtml (no script tags)
  await settle(() =>
    root.render(
      h(CodeBlockPreview, {
        language: "md",
        source: "# Heading\n\n- **Bold item**\n\n<script>alert(1)</script>",
        defaultMode: "preview",
      }),
    ),
  );
  const mdPreview = host.querySelector("[data-markdown-preview]");
  assert.ok(mdPreview);
  assert.equal(mdPreview.querySelector("h1")?.textContent, "Heading");
  assert.equal(mdPreview.querySelector("strong")?.textContent, "Bold item");
  assert.equal(mdPreview.querySelector("script"), null);
});

test("ImageAnnotatorModal supports Pen, Arrow, Rect, Text, Undo, Clear, and flattened PNG File export", async () => {
  const canvasMock = mockCanvasApi();
  try {
    assert.equal(annotatedFileName("screenshot.jpg"), "screenshot-annotated.png");
    assert.equal(annotatedFileName("already-annotated.png"), "already-annotated.png");

    // Verify pure drawAnnotation + flattenAnnotationsToBlob cover all 4 tools
    const pureBlob = await flattenAnnotationsToBlob(null, 400, 300, [
      { kind: "pen", color: "#ef4444", width: 4, points: [{ x: 10, y: 10 }, { x: 80, y: 60 }] },
      { kind: "arrow", color: "#3b82f6", width: 4, start: { x: 20, y: 20 }, end: { x: 140, y: 90 } },
      { kind: "rect", color: "#22c55e", width: 3, start: { x: 50, y: 50 }, end: { x: 160, y: 130 } },
      { kind: "text", color: "#f59e0b", width: 4, at: { x: 40, y: 180 }, text: "Bug here" },
    ]);
    assert.equal(pureBlob.type, "image/png");
    assert.ok(canvasMock.drawCalls.includes("strokeRect"));
    assert.ok(canvasMock.drawCalls.includes("fillText:Bug here"));
    assert.ok(canvasMock.drawCalls.includes("strokeText:Bug here"));

    let saved: {
      file: File;
      blob: Blob;
      annotations: readonly { kind: string; text?: string; color: string }[];
      width: number;
      height: number;
    } | null = null;

    await settle(() =>
      root.render(
        h(ImageAnnotatorModal, {
          open: true,
          image: "data:image/png;base64,iVBORw0KGgo=",
          fileName: "screenshot.png",
          fallbackDimensions: { width: 640, height: 480 },
          onClose: () => {},
          onSave: (result) => {
            saved = result;
          },
        }),
      ),
    );

    const canvas = document.querySelector<HTMLCanvasElement>("[data-annotator-canvas]");
    assert.ok(canvas, "annotator canvas rendered");
    Object.defineProperty(canvas, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, width: 640, height: 480, right: 640, bottom: 480 }),
    });

    const firePointer = (type: string, clientX: number, clientY: number) => {
      const ev = new window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(ev, {
        pointerId: { value: 1 },
        pointerType: { value: "mouse" },
        button: { value: 0 },
        clientX: { value: clientX },
        clientY: { value: clientY },
      });
      canvas.dispatchEvent(ev);
    };

    // 1. Draw a freehand pen stroke (default tool)
    await settle(() => {
      firePointer("pointerdown", 20, 20);
      firePointer("pointermove", 60, 50);
      firePointer("pointerup", 60, 50);
    });
    assert.equal(canvas.dataset.annotationCount, "1");

    // 2. Switch to Arrow tool & pick Blue color, draw arrow
    const arrowBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Arrow"]');
    const blueSwatch = document.querySelector<HTMLButtonElement>('button[aria-label="Color Blue"]');
    assert.ok(arrowBtn && blueSwatch);
    await settle(() => {
      arrowBtn.click();
      blueSwatch.click();
    });
    await settle(() => {
      firePointer("pointerdown", 100, 100);
      firePointer("pointermove", 240, 180);
      firePointer("pointerup", 240, 180);
    });
    assert.equal(canvas.dataset.annotationCount, "2");

    // 3. Switch to Rectangle tool and draw box
    const rectBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Rectangle"]');
    assert.ok(rectBtn);
    await settle(() => rectBtn.click());
    await settle(() => {
      firePointer("pointerdown", 40, 200);
      firePointer("pointermove", 180, 320);
      firePointer("pointerup", 180, 320);
    });
    assert.equal(canvas.dataset.annotationCount, "3");

    // 4. Switch to Text tool, click canvas, type label, submit
    const textBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Text"]');
    assert.ok(textBtn);
    await settle(() => textBtn.click());
    await settle(() => firePointer("pointerdown", 220, 220));
    const textInput = document.querySelector<HTMLInputElement>('input[aria-label="Annotation text"]');
    assert.ok(textInput, "inline text label input appeared");
    await settle(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
        textInput,
        "Check CTA",
      );
      textInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const addTextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Apply text annotation"]');
    assert.ok(addTextBtn);
    await settle(() => addTextBtn.click());
    assert.equal(canvas.dataset.annotationCount, "4");

    // Undo removes last annotation (Text -> count 3), and Ctrl+Z undoes again
    const undoBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Undo"]');
    const clearBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Clear"]');
    assert.ok(undoBtn && clearBtn);
    assert.equal(undoBtn.disabled, false);
    await settle(() => undoBtn.click());
    assert.equal(canvas.dataset.annotationCount, "3");

    // Verify Ctrl+Z also triggers Undo cleanly, then re-draw rectangle to test Save with 3 shapes
    await settle(() =>
      window.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      ),
    );
    assert.equal(canvas.dataset.annotationCount, "2");
    await settle(() => rectBtn.click());
    await settle(() => {
      firePointer("pointerdown", 40, 200);
      firePointer("pointermove", 180, 320);
      firePointer("pointerup", 180, 320);
    });
    assert.equal(canvas.dataset.annotationCount, "3");

    // Save exports flattened PNG File with remaining 3 annotations (pen, arrow, rect)
    const saveBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Save");
    assert.ok(saveBtn);
    await settle(() => saveBtn.click());
    assert.ok(saved, "onSave invoked");
    assert.equal(saved.file.type, "image/png");
    assert.equal(saved.file.name, "screenshot-annotated.png");
    assert.equal(saved.blob.type, "image/png");
    assert.deepEqual(
      saved.annotations.map((a) => a.kind),
      ["pen", "arrow", "rect"],
    );
    assert.equal(saved.annotations[1].color, "#3b82f6");

    // Clear resets all annotations and disables Undo & Clear
    await settle(() => clearBtn.click());
    assert.equal(canvas.dataset.annotationCount, "0");
    assert.equal(undoBtn.disabled, true);
    assert.equal(clearBtn.disabled, true);

    // Direct drawAnnotation check doesn't throw on empty pen/text
    const emptyCanvas = document.createElement("canvas");
    const ctx = emptyCanvas.getContext("2d")!;
    drawAnnotation(ctx, { kind: "pen", color: "#fff", width: 2, points: [] });
    drawAnnotation(ctx, { kind: "text", color: "#fff", width: 2, at: { x: 0, y: 0 }, text: "   " });
  } finally {
    canvasMock.restore();
  }
});
