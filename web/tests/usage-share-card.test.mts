import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildUsageDashboard } from "../../server/usage-dashboard.mts";
import { en } from "../../shared/i18n/en.mts";
import { validateCatalog } from "../../shared/i18n/validate.mts";
import { USAGE_LABS, type UsageDashboardResponse } from "../../shared/usage.mts";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://usage-share-card.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "getComputedStyle",
  "HTMLElement",
  "HTMLAnchorElement",
  "HTMLCanvasElement",
  "SVGElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "usage-share-card-test-entry",
      resolveId: (id) => (id.endsWith("virtual:usage-share-card-tests") ? "\0usage-share-card-tests" : undefined),
      load: (id) =>
        id === "\0usage-share-card-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export {
              USAGE_SHARE_CARD_WIDTH,
              USAGE_SHARE_CARD_HEIGHT,
              USAGE_SHARE_CARD_WATERMARK,
              USAGE_SHARE_CARD_LICENSE,
              UsageShareCardError,
              computePromptCacheHitRate,
              formatShareCardPercent,
              extractUsageShareCardData,
              drawUsageShareCard,
              renderUsageShareCardBlob,
              copyUsageShareCardImage,
              downloadUsageShareCardPng,
              usageShareCardFilename,
            } from ${JSON.stringify(`${src}lib/usageShareCard.ts`)};
            export { UsageDashboardCard } from ${JSON.stringify(`${src}components/UsageDashboardCard.tsx`)};
            export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:usage-share-card-tests",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const dir = await mkdtemp(join(tmpdir(), "bot-usage-share-card-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h,
  act,
  createRoot,
  USAGE_SHARE_CARD_WIDTH,
  USAGE_SHARE_CARD_HEIGHT,
  USAGE_SHARE_CARD_WATERMARK,
  USAGE_SHARE_CARD_LICENSE,
  UsageShareCardError,
  computePromptCacheHitRate,
  formatShareCardPercent,
  extractUsageShareCardData,
  drawUsageShareCard,
  renderUsageShareCardBlob,
  copyUsageShareCardImage,
  usageShareCardFilename,
  UsageDashboardCard,
  I18nProvider,
} = await import(pathToFileURL(file).href);

after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");

function createRecordingCanvasContext() {
  const texts: string[] = [];
  const fills: string[] = [];
  const gradientStub = () => ({ addColorStop() {} });
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    scale() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    arcTo() {},
    clip() {},
    setLineDash() {},
    stroke() {},
    fill() {
      if (typeof this.fillStyle === "string") fills.push(this.fillStyle);
    },
    fillRect() {
      if (typeof this.fillStyle === "string") fills.push(this.fillStyle);
    },
    fillText(text: string) {
      texts.push(String(text));
    },
    measureText(text: string) {
      return { width: String(text).length * 9 };
    },
    createLinearGradient: gradientStub,
    createRadialGradient: gradientStub,
  };
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    texts,
    fills,
  };
}

function createMockCanvas(recorded?: ReturnType<typeof createRecordingCanvasContext>) {
  const rec = recorded ?? createRecordingCanvasContext();
  const canvas = {
    width: 0,
    height: 0,
    getContext(kind: string) {
      return kind === "2d" ? rec.ctx : null;
    },
    toBlob(callback: (blob: Blob | null) => void, type?: string) {
      callback(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: type ?? "image/png" }));
    },
  };
  return { canvas: canvas as unknown as HTMLCanvasElement, rec };
}

const privateRichDashboard = buildUsageDashboard({
  rows: [
    {
      day: "2026-12-08",
      bot: "secret-payroll-bot",
      source: "you",
      model: "claude-opus-5-5-private",
      input: 120_000,
      cached: 480_000,
      cacheWrite: 0,
      output: 40_000,
      turns: 14,
    },
    {
      day: "2026-12-09",
      bot: "client-acme-repo",
      source: "routine",
      model: "gpt-5.4-codex-internal",
      input: 80_000,
      cached: 120_000,
      cacheWrite: 0,
      output: 20_000,
      turns: 9,
    },
    {
      day: "2026-12-10",
      bot: "my-personal-diary",
      source: "bot",
      model: "gemini-3.5-pro-secret",
      input: 40_000,
      cached: 60_000,
      cacheWrite: 0,
      output: 10_000,
      turns: 4,
    },
    {
      day: "2026-12-11",
      bot: "secret-payroll-bot",
      source: "you",
      model: "deepseek-r1-local",
      input: 10_000,
      cached: 20_000,
      cacheWrite: 0,
      output: 5_000,
      turns: 2,
    },
  ],
  bots: [
    { slug: "secret-payroll-bot", name: "Secret Payroll Bot" },
    { slug: "client-acme-repo", name: "Client Acme Repo" },
    { slug: "my-personal-diary", name: "Alice Personal Diary" },
  ],
  accounts: [
    {
      account: "alice@acme.corp (Claude Max)",
      input: 120_000,
      cached: 480_000,
      cacheWrite: 0,
      output: 40_000,
      costUsd: 142.87,
      unpricedRecords: 0,
    },
    {
      account: "bob@acme.corp (Codex)",
      input: 80_000,
      cached: 120_000,
      cacheWrite: 0,
      output: 20_000,
      costUsd: 54.32,
      unpricedRecords: 0,
    },
  ],
  lab: "anthropic",
  days: 7,
  timeZone: "America/New_York",
  now: NOW,
});

const emptyDashboard = buildUsageDashboard({
  rows: [],
  days: 7,
  timeZone: "UTC",
  now: NOW,
});

test("extractUsageShareCardData strips all PII (bots, models, accounts, costs, timeZone) and aggregates all labs", () => {
  const card = extractUsageShareCardData(privateRichDashboard, 7);
  assert.ok(card, "expected non-null share card data");

  // Always uses all-lab aggregate even though dashboard.activeLab === "anthropic"
  assert.equal(card.days, 7);
  assert.equal(card.totalTokens, 1_005_000);
  assert.equal(card.totalTurns, 29);

  // Prompt cache hit rate: cached = 680_000, input = 930_000 -> round(680/930 * 100) = 73%
  assert.equal(card.cacheHitRatePercent, Math.round((680_000 / 930_000) * 100));

  // Verify lab ordering (descending tokens, "other" last) & canonical colors
  assert.deepEqual(
    card.labs.map((l: { id: string; label: string; color: string }) => [l.id, l.label, l.color]),
    [
      ["anthropic", "Anthropic", USAGE_LABS.anthropic.color],
      ["openai", "OpenAI", USAGE_LABS.openai.color],
      ["google", "Google", USAGE_LABS.google.color],
      ["other", "Other", USAGE_LABS.other.color],
    ],
  );

  // Lab percentages sum cleanly to 100.0
  const pctSum = Math.round(
    card.labs.reduce((sum: number, l: { sharePercent: number }) => sum + l.sharePercent, 0) * 10,
  ) / 10;
  assert.equal(pctSum, 100);

  // Strict Zero-PII check across the entire serialized payload
  const serialized = JSON.stringify(card);
  for (const forbidden of [
    "secret-payroll-bot",
    "Secret Payroll Bot",
    "client-acme-repo",
    "Client Acme Repo",
    "my-personal-diary",
    "Alice Personal Diary",
    "claude-opus",
    "gpt-5.4",
    "gemini-3.5",
    "deepseek-r1",
    "alice@acme",
    "bob@acme",
    "142.87",
    "54.32",
    "costUsd",
    "America/New_York",
    "$",
  ]) {
    assert.ok(!serialized.includes(forbidden), `share card payload must never include "${forbidden}"`);
  }
});

test("extractUsageShareCardData sanitizes unknown/malformed lab slices into canonical Other and sums equal splits cleanly", () => {
  const synthetic: UsageDashboardResponse = {
    ...emptyDashboard,
    views: {
      all: {
        ...emptyDashboard.view,
        days: ["2026-12-09", "2026-12-10", "2026-12-11"],
        totalTokens: 300,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 300,
        turns: 3,
        groups: {
          ...emptyDashboard.view.groups,
          lab: {
            by: "lab",
            dailyTotalTokens: [100, 100, 100],
            dailyTotalLimitPercent: null,
            dailyTotalSharePercent: [33.33, 33.33, 33.33],
            slices: [
              {
                id: "anthropic",
                label: "Should Be Ignored Secret",
                color: "#000000",
                tokens: 100,
                inputTokens: 0,
                cachedTokens: 0,
                outputTokens: 100,
                turns: 1,
                costUsd: 9.99,
                sharePercent: 33.33,
                limitPercent: null,
                dailyTokens: [100, 0, 0],
                dailyLimitPercent: null,
                dailySharePercent: [33.33, 0, 0],
              },
              {
                id: "openai",
                label: "OpenAI Secret Org",
                color: "#000000",
                tokens: 100,
                inputTokens: 0,
                cachedTokens: 0,
                outputTokens: 100,
                turns: 1,
                costUsd: 9.99,
                sharePercent: 33.33,
                limitPercent: null,
                dailyTokens: [0, 100, 0],
                dailyLimitPercent: null,
                dailySharePercent: [0, 33.33, 0],
              },
              {
                id: "private-bot-name",
                label: "Top Secret Project",
                color: "#ff0000",
                tokens: 100,
                inputTokens: 0,
                cachedTokens: 0,
                outputTokens: 100,
                turns: 1,
                costUsd: 9.99,
                sharePercent: 33.33,
                limitPercent: null,
                dailyTokens: [0, 0, 100],
                dailyLimitPercent: null,
                dailySharePercent: [0, 0, 33.33],
              },
            ],
          },
        },
      },
    },
  };

  const card = extractUsageShareCardData(synthetic, 30);
  assert.ok(card);
  assert.equal(card.cacheHitRatePercent, null, "cache hit rate is null when inputTokens === 0");
  assert.deepEqual(
    card.labs.map((l: { id: string; label: string; sharePercent: number }) => [l.id, l.label, l.sharePercent]),
    [
      ["anthropic", "Anthropic", 33.4],
      ["openai", "OpenAI", 33.3],
      ["other", "Other", 33.3],
    ],
  );
  const sum = Math.round(card.labs.reduce((acc: number, l: { sharePercent: number }) => acc + l.sharePercent, 0) * 10) / 10;
  assert.equal(sum, 100);
  const serialized = JSON.stringify(card);
  assert.ok(!serialized.includes("Top Secret Project"));
  assert.ok(!serialized.includes("private-bot-name"));
  assert.ok(!serialized.includes("Should Be Ignored Secret"));
  assert.ok(!serialized.includes("OpenAI Secret Org"));
});

test("extractUsageShareCardData returns null for empty/null data and computes cache hit rate accurately", () => {
  assert.equal(extractUsageShareCardData(null, 7), null);
  assert.equal(extractUsageShareCardData(undefined, 30), null);
  assert.equal(extractUsageShareCardData(emptyDashboard, 7), null);

  assert.equal(computePromptCacheHitRate(0, 0), null);
  assert.equal(computePromptCacheHitRate(100, 0), null);
  assert.equal(computePromptCacheHitRate(0, 500), 0);
  assert.equal(computePromptCacheHitRate(425, 500), 85);
  assert.equal(computePromptCacheHitRate(600, 500), 100);
  assert.equal(formatShareCardPercent(62), "62%");
  assert.equal(formatShareCardPercent(33.4), "33.4%");
  assert.equal(formatShareCardPercent(0, 5), "<0.1%");
  assert.equal(formatShareCardPercent(0, 0), "0%");
  assert.equal(usageShareCardFilename(7), "threebot-usage-7d.png");
  assert.equal(usageShareCardFilename(30), "threebot-usage-30d.png");
});

test("drawUsageShareCard and renderUsageShareCardBlob draw 1200x675 card with watermark, lab labels, and zero PII", async () => {
  const card = extractUsageShareCardData(privateRichDashboard, 7);
  assert.ok(card);

  const rec = createRecordingCanvasContext();
  drawUsageShareCard(rec.ctx, card);

  const joined = rec.texts.join("\n");
  assert.ok(rec.texts.includes(USAGE_SHARE_CARD_WATERMARK), "draws exact footer watermark");
  assert.ok(rec.texts.includes(USAGE_SHARE_CARD_LICENSE), "draws MIT open-source badge");
  assert.ok(rec.texts.includes("tokens"), "draws tokens headline unit");
  assert.ok(rec.texts.includes(card.totalTokensLabel), "draws total tokens figure");
  assert.ok(rec.texts.includes("PROMPT CACHE HIT"), "draws prompt cache hit label");
  assert.ok(rec.texts.includes(`${card.cacheHitRatePercent}%`), "draws prompt cache hit percentage");
  assert.ok(rec.texts.includes("Anthropic"), "draws Anthropic lab label");
  assert.ok(rec.texts.includes("OpenAI"), "draws OpenAI lab label");
  assert.ok(rec.texts.includes("Google"), "draws Google lab label");
  assert.ok(rec.texts.includes("Other"), "draws Other lab label");
  assert.ok(!joined.includes("secret-payroll-bot"));
  assert.ok(!joined.includes("claude-opus"));
  assert.ok(!joined.includes("142.87"));
  assert.ok(!joined.includes("$"));

  // Verify 1200x675 PNG blob rendering
  const { canvas } = createMockCanvas();
  const blob = await renderUsageShareCardBlob(card, {
    createCanvas: (w: number, h: number) => {
      canvas.width = w;
      canvas.height = h;
      return canvas;
    },
  });
  assert.equal(canvas.width, USAGE_SHARE_CARD_WIDTH);
  assert.equal(canvas.height, USAGE_SHARE_CARD_HEIGHT);
  assert.equal(USAGE_SHARE_CARD_WIDTH, 1200);
  assert.equal(USAGE_SHARE_CARD_HEIGHT, 675);
  assert.equal(blob.type, "image/png");
  assert.ok(blob.size > 0);

  // Verify 30d window with no cache hit rate renders cleanly without throwing
  const noCacheCard = { ...card, days: 30 as const, cacheHitRatePercent: null };
  const rec30 = createRecordingCanvasContext();
  drawUsageShareCard(rec30.ctx, noCacheCard);
  assert.ok(!rec30.texts.includes("PROMPT CACHE HIT"), "omits cache hit block when cacheHitRatePercent is null");
  assert.ok(rec30.texts.includes("DAILY ACTIVITY (30D)"));
});

test("copyUsageShareCardImage writes image/png to clipboard and surfaces typed errors when unsupported or denied", async () => {
  const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
  const writes: unknown[] = [];

  class MockClipboardItem {
    readonly items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  }

  await copyUsageShareCardImage(png, {
    clipboard: {
      write: async (items) => {
        writes.push(items);
      },
    },
    ClipboardItemCtor: MockClipboardItem as unknown as typeof ClipboardItem,
  });

  assert.equal(writes.length, 1);
  const written = writes[0] as MockClipboardItem[];
  assert.equal(written.length, 1);
  assert.equal(written[0]!.items["image/png"], png);

  await assert.rejects(
    () =>
      copyUsageShareCardImage(png, {
        clipboard: undefined,
        ClipboardItemCtor: undefined,
      }),
    (err: unknown) => err instanceof UsageShareCardError && (err as { reason?: string }).reason === "unsupported",
  );

  await assert.rejects(
    () =>
      copyUsageShareCardImage(png, {
        clipboard: {
          write: async () => {
            const denied = new Error("blocked");
            denied.name = "NotAllowedError";
            throw denied;
          },
        },
        ClipboardItemCtor: MockClipboardItem as unknown as typeof ClipboardItem,
      }),
    (err: unknown) => err instanceof UsageShareCardError && (err as { reason?: string }).reason === "denied",
  );
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let originalGetContext: typeof window.HTMLCanvasElement.prototype.getContext;
let originalToBlob: typeof window.HTMLCanvasElement.prototype.toBlob;
let originalCreateObjectURL: typeof URL.createObjectURL;
let originalRevokeObjectURL: typeof URL.revokeObjectURL;
let originalClipboard: Clipboard | undefined;
let originalClipboardItem: typeof ClipboardItem | undefined;

beforeEach(() => {
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);

  originalGetContext = window.HTMLCanvasElement.prototype.getContext;
  originalToBlob = window.HTMLCanvasElement.prototype.toBlob;
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  originalClipboard = navigator.clipboard;
  originalClipboardItem = globalThis.ClipboardItem;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: originalGetContext,
  });
  Object.defineProperty(window.HTMLCanvasElement.prototype, "toBlob", {
    configurable: true,
    value: originalToBlob,
  });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreateObjectURL });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevokeObjectURL });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
  if (originalClipboardItem === undefined) {
    Reflect.deleteProperty(globalThis, "ClipboardItem");
  } else {
    Object.defineProperty(globalThis, "ClipboardItem", { configurable: true, value: originalClipboardItem });
  }
  host.remove();
});

test("UsageDashboardCard hides Share card on empty data, and opens preview modal with copy/download/privacy note on active data", async () => {
  const { rec } = createMockCanvas();
  Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: (kind: string) => (kind === "2d" ? rec.ctx : null),
  });
  Object.defineProperty(window.HTMLCanvasElement.prototype, "toBlob", {
    configurable: true,
    value: (cb: (b: Blob | null) => void, type?: string) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: type ?? "image/png" }));
    },
  });
  let createdUrls = 0;
  let revokedUrls = 0;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: () => `blob:usage-share-card-${++createdUrls}`,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: () => {
      revokedUrls += 1;
    },
  });

  // 1. Empty dashboard -> Share card button is hidden
  await act(async () => {
    root.render(
      h(
        I18nProvider,
        { initialLocale: "en", persist: false, syncDocument: false },
        h(UsageDashboardCard, {
          data: emptyDashboard,
          loading: false,
          error: "",
          onRetry: () => {},
          lab: "all",
          onLabChange: () => {},
          days: 7,
          onDaysChange: () => {},
        }),
      ),
    );
  });
  assert.equal(host.querySelector("[data-usage-share-button]"), null, "hidden when usage is empty");

  // 2. Populated dashboard -> switch UI grouping to By Bot, open Share card modal
  await act(async () => {
    root.render(
      h(
        I18nProvider,
        { initialLocale: "en", persist: false, syncDocument: false },
        h(UsageDashboardCard, {
          data: privateRichDashboard,
          loading: false,
          error: "",
          onRetry: () => {},
          lab: "anthropic",
          onLabChange: () => {},
          days: 7,
          onDaysChange: () => {},
        }),
      ),
    );
  });

  const groupSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Group usage by"]');
  assert.ok(groupSelect);
  await act(async () => {
    groupSelect.value = "bot";
    groupSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });

  const shareButton = host.querySelector<HTMLButtonElement>("[data-usage-share-button]");
  assert.ok(shareButton, "Share card button is shown for non-zero usage");
  assert.equal(shareButton.textContent?.trim(), "Share card");

  await act(async () => {
    shareButton.click();
    await Promise.resolve();
  });

  const modal = document.body.querySelector("[data-usage-share-modal]");
  assert.ok(modal, "preview modal opens");

  const previewImg = modal.querySelector<HTMLImageElement>("[data-usage-share-preview]");
  assert.ok(previewImg, "preview image is rendered");
  assert.ok(previewImg.src.startsWith("blob:usage-share-card-"));

  const privacyNote = modal.querySelector("[data-usage-share-privacy]");
  assert.equal(
    privacyNote?.textContent?.trim(),
    "Only lab totals, turns, and cache rate — never bot names, prompts, or spend.",
  );

  // Rendered canvas never included bot/model/cost PII even when UI was set to By Bot
  const drawnText = rec.texts.join("\n");
  assert.ok(drawnText.includes(USAGE_SHARE_CARD_WATERMARK));
  assert.ok(!drawnText.includes("secret-payroll-bot"));
  assert.ok(!drawnText.includes("Secret Payroll Bot"));
  assert.ok(!drawnText.includes("142.87"));

  // 3. Unsupported clipboard shows calm fallback message
  Reflect.deleteProperty(globalThis, "ClipboardItem");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });

  const copyBtn = modal.querySelector<HTMLButtonElement>("[data-usage-share-copy]");
  assert.ok(copyBtn);
  await act(async () => {
    copyBtn.click();
    await Promise.resolve();
  });
  const status = modal.querySelector("[data-usage-share-status]");
  assert.equal(
    status?.textContent?.trim(),
    "Copying images isn't supported in this browser. Use Download PNG instead.",
  );

  // 4. Supported clipboard copies image/png and updates button label
  const copiedItems: unknown[] = [];
  class MockClipboardItem {
    readonly items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  }
  Object.defineProperty(globalThis, "ClipboardItem", { configurable: true, value: MockClipboardItem });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write: async (items: unknown[]) => {
        copiedItems.push(items);
      },
    },
  });

  await act(async () => {
    copyBtn.click();
    await Promise.resolve();
  });
  assert.equal(copiedItems.length, 1);
  assert.equal(copyBtn.textContent?.trim(), "Copied image");

  // 5. Download PNG triggers download with `threebot-usage-7d.png`
  const downloads: string[] = [];
  const origAnchorClick = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  };
  try {
    const downloadBtn = modal.querySelector<HTMLButtonElement>("[data-usage-share-download]");
    assert.ok(downloadBtn);
    await act(async () => {
      downloadBtn.click();
    });
    assert.deepEqual(downloads, ["threebot-usage-7d.png"]);
  } finally {
    window.HTMLAnchorElement.prototype.click = origAnchorClick;
  }

  // Closing the modal revokes the preview blob URL
  const closeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
  assert.ok(closeBtn);
  await act(async () => {
    closeBtn.click();
  });
  assert.equal(document.body.querySelector("[data-usage-share-modal]"), null);
  assert.ok(revokedUrls >= 1, "preview blob URL is revoked on close");
});

test("all 8 locales define and translate all usage share card i18n keys cleanly", async () => {
  const keys = [
    "settings.usage.shareCard",
    "settings.usage.shareCardTitle",
    "settings.usage.shareCardCopy",
    "settings.usage.shareCardCopied",
    "settings.usage.shareCardDownload",
    "settings.usage.shareCardPrivacyNote",
    "settings.usage.shareCardPreviewAlt",
    "settings.usage.shareCardGenerating",
    "settings.usage.shareCardRenderFailed",
    "settings.usage.shareCardCopyUnsupported",
    "settings.usage.shareCardCopyDenied",
    "settings.usage.shareCardCopyFailed",
  ] as const;

  assert.equal(validateCatalog("en", en).ok, true);
  for (const locale of ["de", "es", "fr", "ja", "ko", "pt-BR", "zh-CN"] as const) {
    const { catalog } = await import(`../../shared/i18n/locales/${locale}.mts`);
    const result = validateCatalog(locale, catalog);
    assert.deepEqual(result.issues, [], `${locale} catalog passes validateCatalog`);
    for (const key of keys) {
      assert.ok(catalog[key], `${locale} has ${key}`);
      assert.notEqual(catalog[key], en[key], `${locale} translates ${key}`);
    }
  }
});
