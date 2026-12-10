import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildUsageDashboard } from "../../server/usage-dashboard.mts";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://usage-dashboard.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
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
      name: "usage-dashboard-test-entry",
      resolveId: (id) => (id.endsWith("virtual:usage-dashboard-tests") ? "\0usage-dashboard-tests" : undefined),
      load: (id) =>
        id === "\0usage-dashboard-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export {
              UsageDashboardCard,
              computeNiceAxis,
              buildStackedAreaPaths,
              formatPercent,
              formatCurrency,
            } from ${JSON.stringify(`${src}components/UsageDashboardCard.tsx`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:usage-dashboard-tests",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const dir = await mkdtemp(join(tmpdir(), "bot-usage-dashboard-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h,
  act,
  createRoot,
  UsageDashboardCard,
  computeNiceAxis,
  buildStackedAreaPaths,
  formatPercent,
  formatCurrency,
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

const multiLabDashboard = buildUsageDashboard({
  rows: [
    // Anthropic / Claude: 444k You + 556k Routines = 1,000,000 tokens
    { day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 3 },
    { day: "2026-12-09", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 160_000, cached: 40_000, cacheWrite: 0, output: 20_000, turns: 5 },
    { day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 280_000, cached: 0, cacheWrite: 0, output: 44_000, turns: 7 },
    { day: "2026-12-10", bot: "scribe", source: "routine", model: "claude-opus-5-5", input: 300_000, cached: 0, cacheWrite: 0, output: 36_000, turns: 6 },
    // OpenAI / Codex: 300k You + 100k Routines = 400,000 tokens
    { day: "2026-12-09", bot: "codex-bot", source: "you", model: "gpt-6.1-sol", input: 240_000, cached: 0, cacheWrite: 0, output: 60_000, turns: 4 },
    { day: "2026-12-11", bot: "chief", source: "routine", model: "codex-mini", input: 80_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 2 },
  ],
  providerUsageLimits: {
    providers: [
      {
        instanceId: "claude-main",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        usageLimits: {
          windows: [
            { id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" },
            { id: "5h", label: "Session", usedPercent: 18, resetsAt: "2026-12-11T16:00:00Z" },
          ],
        },
      },
      {
        instanceId: "codex-main",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        usageLimits: {
          windows: [
            { id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" },
          ],
        },
      },
    ],
  },
  bots: [
    { slug: "scout", name: "Scout", color: "teal" },
    { slug: "chief", name: "Chief", color: "orange" },
    { slug: "scribe", name: "Scribe", color: "#ff309b" },
    { slug: "codex-bot", name: "Codex Reviewer", color: "violet" },
  ],
  timeZone: "UTC",
  now: NOW,
});

let root: any;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const renderCard = async (props: Record<string, unknown>) => {
  await act(async () => root.render(h(UsageDashboardCard, props)));
};

const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

test("renders Grok-Bot style UsageDashboardCard with hero %, lab pills, reset badge, stacked bar, legend, and SVG stacked areas", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "anthropic" });

  const card = host.querySelector<HTMLElement>('[data-usage-dashboard="ready"]');
  assert.ok(card, "card renders in ready state");
  assert.equal(card.dataset.usageMode, "percent");
  assert.equal(card.dataset.activeLab, "anthropic");

  // Hero figure & subtitle match Dec 8 - Dec 15 weekly window
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "36%");
  assert.match(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /of your weekly limit · Dec 8 – Dec 15/);
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]')?.textContent?.trim(), "Resets Dec 15");

  // Lab tabs only include active labs (All, Claude, Codex) — not Gemini/Grok/Other
  const tabs = [...host.querySelectorAll<HTMLButtonElement>("[data-lab-tab]")].map((el) => el.dataset.labTab);
  assert.deepEqual(tabs, ["all", "anthropic", "openai"]);
  assert.equal(host.querySelector('[data-lab-tab="anthropic"]')?.getAttribute("aria-selected"), "true");

  // Horizontal stacked progress bar shows blue You and amber Routines segments
  const youBar = host.querySelector<HTMLElement>('[data-usage-segment="you"]');
  const routineBar = host.querySelector<HTMLElement>('[data-usage-segment="routine"]');
  assert.ok(youBar && routineBar, "both source segments render in stacked bar");
  assert.match(youBar.getAttribute("style") ?? "", /#0a84ff|rgb\(10,\s*132,\s*255\)/i);
  assert.match(routineBar.getAttribute("style") ?? "", /#ff9f0a|rgb\(255,\s*159,\s*10\)/i);

  // Colored dot legend shows You 16% and Routines 20%
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /You/);
  assert.match(legendText, /16%/);
  assert.match(legendText, /Routines/);
  assert.match(legendText, /20%/);

  // Pure SVG stacked area chart has valid cubic paths, 2px top strokes, gradients, gridlines & date labels
  const areas = [...host.querySelectorAll<SVGPathElement>("[data-usage-area]")];
  const strokes = [...host.querySelectorAll<SVGPathElement>("[data-usage-stroke]")];
  assert.equal(areas.length, 2);
  assert.equal(strokes.length, 2);
  for (const area of areas) {
    const d = area.getAttribute("d") ?? "";
    assert.ok(d.startsWith("M") && d.includes("C") && d.endsWith("Z"), `valid closed cubic area path: ${d}`);
    assert.equal(d.includes("NaN"), false, "area path never contains NaN");
  }
  for (const stroke of strokes) {
    const d = stroke.getAttribute("d") ?? "";
    assert.ok(d.startsWith("M") && d.includes("C"), `valid top stroke path: ${d}`);
    assert.equal(stroke.getAttribute("stroke-width"), "2");
    assert.equal(d.includes("NaN"), false, "stroke path never contains NaN");
  }
  const xLabels = [...host.querySelectorAll("[data-usage-xlabel]")].map((el) => el.textContent?.trim());
  assert.equal(xLabels[0], "Dec 8");
  assert.equal(xLabels[xLabels.length - 1], "Dec 15");
});

test("switches cleanly between By source, By Bot (with real Bot accent colors), By lab, and Lab filter tabs", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "all" });

  // Initially on All + By source -> combined 30%
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "30%");
  assert.equal(host.querySelector('[data-group-mode="source"]')?.getAttribute("aria-pressed"), "true");

  // Switch to By Bot
  await click(host.querySelector('[data-group-mode="bot"]'));
  assert.equal(host.querySelector('[data-group-mode="bot"]')?.getAttribute("aria-pressed"), "true");
  const botLegendIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(botLegendIds.sort(), ["chief", "codex-bot", "scout", "scribe"]);
  // Verify actual Threebot accent color on Scout (#1CC3B0 teal) and Scribe (#ff309b)
  const scoutDot = host.querySelector<HTMLElement>('[data-usage-dot="scout"]');
  const scribeDot = host.querySelector<HTMLElement>('[data-usage-dot="scribe"]');
  assert.match(scoutDot?.getAttribute("style") ?? "", /#1cc3b0|rgb\(28,\s*195,\s*176\)/i);
  assert.match(scribeDot?.getAttribute("style") ?? "", /#ff309b|rgb\(255,\s*48,\s*155\)/i);
  assert.equal(host.querySelectorAll("[data-usage-area]").length, 4);

  // Switch to By lab
  await click(host.querySelector('[data-group-mode="lab"]'));
  assert.equal(host.querySelector('[data-group-mode="lab"]')?.getAttribute("aria-pressed"), "true");
  const labLegendIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(labLegendIds, ["anthropic", "openai"]);
  assert.equal(host.querySelectorAll("[data-usage-area]").length, 2);

  // Switch lab tab from All -> Codex
  await click(host.querySelector('[data-lab-tab="openai"]'));
  assert.equal(host.querySelector('[data-lab-tab="openai"]')?.getAttribute("aria-selected"), "true");
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "24%");
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]')?.textContent?.trim(), "Resets Dec 16");

  // Switch back to By source on Codex tab
  await click(host.querySelector('[data-group-mode="source"]'));
  assert.deepEqual(
    [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem),
    ["you", "routine"],
  );
});

test("shows interactive day breakdown tooltip on day hover/click", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "anthropic" });
  assert.equal(host.querySelector('[data-usage-tooltip="true"]'), null, "tooltip hidden initially");

  const dec10 = host.querySelector('[data-usage-day="2026-12-10"]');
  assert.ok(dec10, "Dec 10 interactive target exists");
  await click(dec10);

  const tooltip = host.querySelector('[data-usage-tooltip="true"]');
  assert.ok(tooltip, "tooltip renders for active day");
  assert.match(tooltip.textContent ?? "", /Dec 10/);
  assert.match(tooltip.textContent ?? "", /You/);
  assert.match(tooltip.textContent ?? "", /Routines/);
  assert.ok(host.querySelector('[data-usage-hover-guide="true"]'), "vertical guide line renders");
});

test("renders graceful token/USD fallback mode when provider limits are absent", async () => {
  const fallbackDashboard = buildUsageDashboard({
    rows: [
      { day: "2026-12-09", bot: "scout", source: "you", model: "gemini-4-neon", input: 450_000, cached: 50_000, cacheWrite: 0, output: 100_000, turns: 4 },
      { day: "2026-12-10", bot: "ops", source: "routine", model: "grok-4.7", input: 320_000, cached: 0, cacheWrite: 0, output: 80_000, turns: 3 },
    ],
    providerUsageLimits: null,
    accounts: [
      { account: "Antigravity", input: 450_000, cached: 50_000, cacheWrite: 0, output: 100_000, costUsd: 2.4, unpricedRecords: 0 },
      { account: "Grok", input: 320_000, cached: 0, cacheWrite: 0, output: 80_000, costUsd: 1.6, unpricedRecords: 0 },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  await renderCard({ data: fallbackDashboard });

  const card = host.querySelector<HTMLElement>('[data-usage-dashboard="ready"]');
  assert.equal(card?.dataset.usageMode, "tokens");
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "1.0M tokens");
  assert.match(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /≈ \$4\.00/);
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]'), null);

  // Relative % share shows 60% You / 40% Routines
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /60%/);
  assert.match(legendText, /40%/);

  // Stacked area SVG paths still render cleanly in token mode
  const areas = [...host.querySelectorAll<SVGPathElement>("[data-usage-area]")];
  assert.equal(areas.length, 2);
  for (const area of areas) {
    assert.equal((area.getAttribute("d") ?? "").includes("NaN"), false);
  }
});

test("chart axis and stacked area path builders handle edge cases cleanly", () => {
  assert.deepEqual(computeNiceAxis(0, "percent"), { max: 30, ticks: [0, 10, 20, 30] });
  assert.deepEqual(computeNiceAxis(26, "percent"), { max: 30, ticks: [0, 10, 20, 30] });
  const tokenAxis = computeNiceAxis(250_000, "tokens");
  assert.ok(tokenAxis.max >= 250_000 && tokenAxis.ticks[0] === 0);

  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.42), "0.4%");
  assert.equal(formatPercent(36.2), "36%");
  assert.equal(formatCurrency(0.004), "<$0.01");
  assert.equal(formatCurrency(4.2), "$4.20");

  // Single-day stacked area produces valid closed paths without NaN
  const single = buildStackedAreaPaths({
    slices: [
      {
        id: "you",
        label: "You",
        color: "#0a84ff",
        tokens: 1000,
        inputTokens: 800,
        cachedTokens: 0,
        outputTokens: 200,
        turns: 1,
        costUsd: null,
        sharePercent: 100,
        limitPercent: 12,
        dailyTokens: [1000],
        dailyLimitPercent: [12],
        dailySharePercent: [100],
      },
    ],
    dayCount: 1,
    mode: "percent",
    maxValue: 30,
    xAt: () => 200,
    yAt: (v) => 180 - (v / 30) * 160,
  });
  assert.equal(single.length, 1);
  assert.ok(single[0].areaPath.startsWith("M") && single[0].areaPath.endsWith("Z"));
  assert.equal(single[0].areaPath.includes("NaN"), false);
});

test("autonomous fetchDashboard recovers cleanly on Retry without re-fetching when switching preloaded lab tabs", async () => {
  let calls = 0;
  const fetchDashboard = async () => {
    calls++;
    if (calls === 1) throw new Error("network down");
    return multiLabDashboard;
  };

  await renderCard({ fetchDashboard });
  assert.equal(calls, 1);
  assert.ok(host.querySelector('[data-usage-dashboard="error"]'), "renders error state on failed fetch");

  const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry") ?? null;
  await click(retryBtn);
  assert.equal(calls, 2, "Retry fetches once without looping");
  assert.ok(host.querySelector('[data-usage-dashboard="ready"]'), "recovers into ready dashboard");

  // Switching to a preloaded lab tab uses cached `views` with zero extra network calls.
  await click(host.querySelector('[data-lab-tab="anthropic"]'));
  assert.equal(calls, 2);
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "36%");
});

