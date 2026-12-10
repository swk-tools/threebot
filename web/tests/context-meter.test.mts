import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const win = domWindow(new Window({ url: "http://context-meter.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "PointerEvent", "KeyboardEvent", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "context-meter-test",
    resolveId: (id) => id.endsWith("virtual:context-meter") ? "\0context-meter" : undefined,
    load: (id) => id === "\0context-meter" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(join(src, "components/ContextMeter.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:context-meter", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "context-meter-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  ContextMeter,
  evaluateContextUsage,
  buildContinuationReference,
} = mod;

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("evaluateContextUsage classifies <60% neutral, 60-80% amber, and >80% red", () => {
  const low = evaluateContextUsage(59_000, 100_000);
  assert.equal(low.tone, "neutral");
  assert.equal(low.percent, 59);
  assert.equal(low.remainingTokens, 41_000);
  assert.equal(low.summaryLabel, "Context usage: 59.0k / 100k tokens (59%)");

  const boundaryAmberLow = evaluateContextUsage(60_000, 100_000);
  assert.equal(boundaryAmberLow.tone, "amber");
  assert.equal(boundaryAmberLow.percent, 60);

  const boundaryAmberHigh = evaluateContextUsage(80_000, 100_000);
  assert.equal(boundaryAmberHigh.tone, "amber");
  assert.equal(boundaryAmberHigh.percent, 80);

  const high = evaluateContextUsage(81_000, 100_000);
  assert.equal(high.tone, "red");
  assert.equal(high.percent, 81);

  const overflow = evaluateContextUsage(240_000, 200_000);
  assert.equal(overflow.tone, "red");
  assert.equal(overflow.percent, 100);
  assert.equal(overflow.clampedRatio, 1);
  assert.equal(overflow.remainingTokens, 0);

  const zeroMax = evaluateContextUsage(500, 0);
  assert.equal(zeroMax.tone, "neutral");
  assert.equal(zeroMax.summaryLabel, "Context usage unavailable");
});

test("buildContinuationReference produces XML-escaped <continued-from thread=\"...\" /> tags", () => {
  assert.equal(buildContinuationReference("th-abc-123"), '<continued-from thread="th-abc-123" />');
  assert.equal(
    buildContinuationReference('th-"1&2"', { title: "Q3 <Review>" }),
    '<continued-from thread="th-&quot;1&amp;2&quot;" title="Q3 &lt;Review&gt;" />',
  );
});

test("ContextMeter renders SVG ring with accurate tone, aria-label, and opens popover with breakdown", async () => {
  const view = await render(
    h(ContextMeter, {
      threadId: "th-42",
      usage: {
        usedTokens: 130_000,
        maxTokens: 200_000,
        breakdown: { system: 10_000, input: 70_000, cached: 40_000, output: 10_000 },
      },
      onCompact: () => {},
      onStartFresh: () => {},
    }),
  );
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("[data-context-meter]");
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("data-context-tone"), "amber");
    assert.equal(trigger.getAttribute("data-context-percent"), "65");
    assert.equal(trigger.getAttribute("aria-label"), "Context usage: 130k / 200k tokens (65%)");
    assert.equal(trigger.getAttribute("title"), "Context usage: 130k / 200k tokens (65%)");

    const progress = trigger.querySelector("[data-ring-progress]");
    assert.ok(progress, "SVG progress circle rendered");
    const dasharray = Number(progress.getAttribute("stroke-dasharray"));
    const dashoffset = Number(progress.getAttribute("stroke-dashoffset"));
    assert.ok(dasharray > 0 && Math.abs(dashoffset - dasharray * 0.35) < 0.5, "arc length matches 65%");

    // Popover closed initially
    assert.equal(view.container.querySelector("[role='dialog']"), null);

    // Click to open popover
    await act(async () => { trigger.click(); });
    const dialog = view.container.querySelector("[role='dialog']");
    assert.ok(dialog);
    const text = dialog.textContent ?? "";
    assert.match(text, /130,000 \/ 200,000 tokens/);
    assert.match(text, /70,000 left/);
    assert.match(text, /System/);
    assert.match(text, /70,000/);
    assert.match(text, /40,000/);
    assert.match(text, /\/compact/);
    assert.match(text, /<continued-from thread="th-42" \/>/);
  } finally {
    await view.unmount();
  }
});

test("Compact and Start fresh actions trigger callbacks with expected payloads and handle errors", async () => {
  let compactCalls = 0;
  const freshPayloads: unknown[] = [];

  const view = await render(
    h(ContextMeter, {
      threadId: "th-99",
      usage: { usedTokens: 170_000, maxTokens: 200_000 },
      onCompact: async () => { compactCalls += 1; },
      onStartFresh: async (payload: unknown) => { freshPayloads.push(payload); },
    }),
  );
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("[data-context-meter]")!;
    assert.equal(trigger.getAttribute("data-context-tone"), "red");

    await act(async () => { trigger.click(); });
    const compactBtn = view.container.querySelector<HTMLButtonElement>("[data-context-action='compact']")!;
    await act(async () => { compactBtn.click(); });
    assert.equal(compactCalls, 1);
    assert.equal(view.container.querySelector("[role='dialog']"), null, "popover closes after compact");

    await act(async () => { trigger.click(); });
    const freshBtn = view.container.querySelector<HTMLButtonElement>("[data-context-action='start-fresh']")!;
    await act(async () => { freshBtn.click(); });
    assert.deepEqual(freshPayloads, [{
      threadId: "th-99",
      reference: '<continued-from thread="th-99" />',
      freshContext: true,
    }]);
    assert.equal(view.container.querySelector("[role='dialog']"), null, "popover closes after start fresh");
  } finally {
    await view.unmount();
  }

  // Verify Escape closes the popover and errors show role="alert"
  const failing = await render(
    h(ContextMeter, {
      threadId: "th-fail",
      usage: { usedTokens: 20_000, maxTokens: 200_000 },
      onCompact: async () => { throw new Error("boom"); },
    }),
  );
  try {
    const trigger = failing.container.querySelector<HTMLButtonElement>("[data-context-meter]")!;
    assert.equal(trigger.getAttribute("data-context-tone"), "neutral");
    await act(async () => { trigger.click(); });
    const compactBtn = failing.container.querySelector<HTMLButtonElement>("[data-context-action='compact']")!;
    await act(async () => { compactBtn.click(); });
    const alert = failing.container.querySelector("[role='alert']");
    assert.ok(alert);
    assert.match(alert.textContent ?? "", /Couldn't compact context/);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    assert.equal(failing.container.querySelector("[role='dialog']"), null);
  } finally {
    await failing.unmount();
  }
});
