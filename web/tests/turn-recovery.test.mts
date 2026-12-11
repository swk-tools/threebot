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
const win = domWindow(new Window({ url: "http://turn-recovery.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "turn-recovery-test",
    resolveId: (id) => id.endsWith("virtual:turn-recovery") ? "\0turn-recovery" : undefined,
    load: (id) => id === "\0turn-recovery" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { I18nProvider } from ${JSON.stringify(join(src, "i18n/index.tsx"))};
      export { default as zhCN } from ${JSON.stringify(join(src, "../../shared/i18n/locales/zh-CN.mts"))};
      export * from ${JSON.stringify(join(src, "components/TurnRecovery.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:turn-recovery", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "turn-recovery-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  I18nProvider,
  zhCN,
  EmptyTurnCard,
  OutputVerificationBar,
  isEmptyCompletedTurn,
  detectEmptyTurnFromTranscript,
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

test("isEmptyCompletedTurn and detectEmptyTurnFromTranscript detect dropped assistant output accurately", () => {
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "completed", assistantOutputs: [] }), true);
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "completed", assistantOutputs: [{ text: "   \n  " }] }), true);
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "running", assistantOutputs: [] }), false);
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "completed", assistantOutputs: [{ text: "", streaming: true }] }), false);
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "completed", assistantOutputs: [{ text: "Done!" }] }), false);
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "completed", assistantOutputs: [{ text: "", attachments: [{ id: "att-1" }] }] }), false);
  assert.equal(isEmptyCompletedTurn({ runId: "r1", status: "completed", assistantOutputs: [], hasVisibleArtifacts: true }), false);

  const run = (id: string, ordinal: number, status: string) => ({
    id, ordinal, status, requestedAt: "", startedAt: null, completedAt: null, modelSelection: { instanceId: "p1", model: "m1" },
  });
  const item = (id: string, runId: string, type: string, extra: Record<string, unknown> = {}) => ({
    id, threadId: "th-1", runId, ordinal: 1, status: "completed", title: null, type, startedAt: null, completedAt: null, updatedAt: "", parentItemId: null, ...extra,
  });

  const dropped = detectEmptyTurnFromTranscript(
    [run("r1", 1, "completed")],
    [item("u1", "r1", "user_message", { text: "Summarize Q3" }), item("a1", "r1", "assistant_message", { text: "  " })],
  );
  assert.deepEqual(dropped, { runId: "r1", promptText: "Summarize Q3" });

  const answered = detectEmptyTurnFromTranscript(
    [run("r1", 1, "completed")],
    [item("u1", "r1", "user_message", { text: "Hi" }), item("a1", "r1", "assistant_message", { text: "Hello!" })],
  );
  assert.equal(answered, null);

  const cardTurn = detectEmptyTurnFromTranscript(
    [run("r2", 2, "completed")],
    [item("u2", "r2", "user_message", { text: "Run" }), item("p2", "r2", "approval_request")],
  );
  assert.equal(cardTurn, null);
  // A turn that only ran tools (no prose) did its work: no "came back empty" card, no re-sent prompt.
  for (const type of ["mcp_tool_call", "dynamic_tool", "command_execution", "file_change", "subagent", "todo_list", "web_search", "file_search"]) {
    const toolTurn = detectEmptyTurnFromTranscript(
      [run("r3", 3, "completed")],
      [item("u3", "r3", "user_message", { text: "Fix the build" }), item("t3", "r3", type), item("a3", "r3", "assistant_message", { text: "" })],
    );
    assert.equal(toolTurn, null, `${type} counts as visible work`);
  }
});

test("EmptyTurnCard renders Try again and enforces idempotent retry per runId", async () => {
  const calls: unknown[] = [];
  let resolveRetry!: () => void;
  const view = await render(
    h(EmptyTurnCard, {
      runId: "run-empty-7",
      onRetry: (payload: unknown) => {
        calls.push(payload);
        return new Promise<void>((resolve) => { resolveRetry = resolve; });
      },
    }),
  );
  try {
    const card = view.container.querySelector("[data-empty-turn-card]");
    assert.ok(card);
    assert.match(card.textContent ?? "", /The response came back empty/);

    const btn = view.container.querySelector<HTMLButtonElement>("[data-empty-turn-retry]")!;
    assert.equal(btn.textContent, "Try again");

    // Rapid double click while in-flight must only trigger once.
    await act(async () => {
      btn.click();
      btn.click();
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { runId: "run-empty-7", idempotencyKey: "retry:run-empty-7" });
    assert.equal(card.getAttribute("data-retry-state"), "retrying");

    await act(async () => { resolveRetry(); });
    assert.equal(card.getAttribute("data-retry-state"), "retried");
    assert.equal(btn.disabled, true);

    // Clicking again after completion must stay idempotent.
    await act(async () => { btn.click(); });
    assert.equal(calls.length, 1);
  } finally {
    await view.unmount();
  }
});

test("EmptyTurnCard recovers on error and hides itself when turn prop is non-empty", async () => {
  let attempts = 0;
  const view = await render(
    h(EmptyTurnCard, {
      runId: "run-flaky",
      onRetry: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("offline");
      },
    }),
  );
  try {
    const btn = view.container.querySelector<HTMLButtonElement>("[data-empty-turn-retry]")!;
    await act(async () => { btn.click(); });
    assert.ok(view.container.querySelector("[role='alert']"), "error alert shown after failure");
    assert.equal(btn.disabled, false, "unlocked to retry after transport failure");

    await act(async () => { btn.click(); });
    assert.equal(attempts, 2);
    assert.equal(view.container.querySelector("[data-empty-turn-card]")?.getAttribute("data-retry-state"), "retried");
  } finally {
    await view.unmount();
  }

  const hidden = await render(
    h(EmptyTurnCard, {
      runId: "run-ok",
      turn: { runId: "run-ok", status: "completed", assistantOutputs: [{ text: "All done" }] },
      onRetry: () => {},
    }),
  );
  try {
    assert.equal(hidden.container.querySelector("[data-empty-turn-card]"), null);
  } finally {
    await hidden.unmount();
  }
});

test("OutputVerificationBar shows verified files, flags missing files, and invokes Redo with missing paths", async () => {
  const opened: string[] = [];
  const redone: string[][] = [];

  const view = await render(
    h(OutputVerificationBar, {
      files: [
        { path: "reports/q3.md", exists: true, size: 2048, action: "created" },
        { path: "charts/summary.png", exists: false, size: 0, action: "created" },
        { path: "notes/todo.md", exists: false, size: 0 },
      ],
      onOpenFile: (p: string) => { opened.push(p); },
      onRedo: async (missing: string[]) => { redone.push(missing); },
    }),
  );
  try {
    const bar = view.container.querySelector("[data-output-verification]");
    assert.ok(bar);
    assert.equal(bar.getAttribute("data-missing-count"), "2");
    assert.match(bar.textContent ?? "", /What I did/);
    assert.match(bar.textContent ?? "", /1 verified · 2 missing/);

    const verifiedItem = bar.querySelector("[data-file-path='reports/q3.md']");
    assert.equal(verifiedItem?.getAttribute("data-file-verified"), "true");
    assert.match(verifiedItem?.textContent ?? "", /q3\.md/);
    assert.match(verifiedItem?.textContent ?? "", /Created · 2kB/);

    const openBtn = verifiedItem?.querySelector<HTMLButtonElement>("button");
    assert.ok(openBtn);
    await act(async () => { openBtn.click(); });
    assert.deepEqual(opened, ["reports/q3.md"]);

    const missingItem = bar.querySelector("[data-file-path='charts/summary.png']");
    assert.equal(missingItem?.getAttribute("data-file-verified"), "false");
    assert.match(missingItem?.textContent ?? "", /Missing/);

    const redoBtn = bar.querySelector<HTMLButtonElement>("[data-output-redo]");
    assert.ok(redoBtn);
    assert.equal(redoBtn.textContent, "Redo");
    await act(async () => { redoBtn.click(); });
    assert.deepEqual(redone, [["charts/summary.png", "notes/todo.md"]]);
  } finally {
    await view.unmount();
  }

  // When all files exist, no Redo button is rendered.
  const allGood = await render(
    h(OutputVerificationBar, {
      files: [{ path: "out.txt", exists: true, size: 512 }],
      onRedo: () => {},
    }),
  );
  try {
    assert.equal(allGood.container.querySelector("[data-output-redo]"), null);
    assert.match(allGood.container.textContent ?? "", /1 file verified/);
  } finally {
    await allGood.unmount();
  }
});

test("EmptyTurnCard and OutputVerificationBar render localized zh-CN strings", async () => {
  const view = await render(
    h(
      I18nProvider,
      { initialLocale: "zh-CN", persist: false, syncDocument: false, loaders: { "zh-CN": async () => zhCN } },
      h(
        "div",
        null,
        h(EmptyTurnCard, { runId: "run-zh-1", onRetry: () => {} }),
        h(OutputVerificationBar, {
          files: [
            { path: "a.txt", exists: true, size: 100, action: "created" },
            { path: "b.txt", exists: false, size: 0 },
          ],
          onRedo: () => {},
        }),
      ),
    ),
  );
  try {
    await act(async () => { await Promise.resolve(); });
    const card = view.container.querySelector("[data-empty-turn-card]")!;
    assert.match(card.textContent ?? "", /返回了空响应/);
    assert.equal(card.querySelector("[data-empty-turn-retry]")!.textContent, "再试一次");
    const bar = view.container.querySelector("[data-output-verification]")!;
    assert.match(bar.textContent ?? "", /我的操作/);
    assert.match(bar.textContent ?? "", /1 个已验证 · 1 个缺失/);
    assert.match(bar.textContent ?? "", /已创建/);
    assert.match(bar.textContent ?? "", /缺失/);
    assert.equal(bar.querySelector("[data-output-redo]")!.textContent, "重做");
  } finally {
    await view.unmount();
  }
});
