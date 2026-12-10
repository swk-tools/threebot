import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "http://tool-call-group.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "tool-call-group-test-entry",
      resolveId: (id) => (id.endsWith("virtual:tool-call-group-tests") ? "\0tool-call-group-tests" : undefined),
      load: (id) =>
        id === "\0tool-call-group-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { ToolCallGroup } from ${JSON.stringify(`${src}components/ToolCallGroup.tsx`)};
            export { buildEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
            export * as toolCalls from ${JSON.stringify(`${src}lib/toolCalls.ts`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:tool-call-group-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-tool-call-group-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ToolCallGroup, buildEntries, toolCalls } = await import(pathToFileURL(file).href);
after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const STAMP = "2026-12-08T10:00:00.000Z";
const bot = { slug: "dev", name: "Dev", workspaceRoot: "/repo" };
const ctx = { bot, botsByThread: new Map(), tasks: [], requests: {} };

function makeItem(type: string, extra: Record<string, unknown> = {}) {
  return {
    id: `${type}-${extra.ordinal ?? 1}`,
    threadId: "thread-1",
    runId: "run-1",
    ordinal: 1,
    status: "completed",
    title: null,
    type,
    startedAt: STAMP,
    completedAt: STAMP,
    updatedAt: STAMP,
    parentItemId: null,
    ...extra,
  };
}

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

const renderGroup = async (entry: unknown) => {
  await act(async () => root.render(h(ToolCallGroup, { entry })));
};
const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

test("buildEntries groups consecutive completed tool calls into compact summary rows and preserves boundaries", () => {
  const reads = Array.from({ length: 6 }, (_, i) =>
    makeItem("dynamic_tool", {
      id: `read-${i + 1}`,
      ordinal: i + 1,
      toolName: "read_file",
      input: { path: `/repo/src/file${i + 1}.ts` },
    }),
  );
  // Reasoning between tool calls does not split a consecutive tool group; an assistant message does.
  const items = [
    ...reads.slice(0, 3),
    makeItem("reasoning", { id: "think-1", ordinal: 4, text: "thinking" }),
    ...reads.slice(3).map((it, idx) => ({ ...it, ordinal: 5 + idx })),
    makeItem("assistant_message", { id: "msg-1", ordinal: 9, text: "Inspecting commands next." }),
    makeItem("command_execution", { id: "cmd-1", ordinal: 10, input: "npm test", output: "ok" }),
    makeItem("command_execution", { id: "cmd-2", ordinal: 11, input: "npm run typecheck", output: "ok" }),
    makeItem("command_execution", { id: "cmd-3", ordinal: 12, input: "npm run build", output: "ok" }),
    makeItem("assistant_message", { id: "msg-2", ordinal: 13, text: "Applying edits." }),
    makeItem("file_change", { id: "edit-1", ordinal: 14, fileName: "/repo/src/a.ts", oldStr: "const x = 1;\n", newStr: "const x = 2;\n" }),
    makeItem("file_change", { id: "edit-2", ordinal: 15, fileName: "/repo/src/b.ts", diffStr: "@@ -1 +1 @@\n-old\n+new" }),
    // Vault tools and running tools stay out of grouped tool rows.
    makeItem("dynamic_tool", { id: "vault-1", ordinal: 16, toolName: "vault_save_login", status: "failed", input: { password: "secret" } }),
    makeItem("command_execution", { id: "running-1", ordinal: 17, status: "running", input: "sleep 10" }),
  ];

  const entries = buildEntries(items, ctx).filter((e: { kind: string }) => e.kind !== "date");
  const groups = entries.filter((e: { kind: string }) => e.kind === "tool-group");
  assert.equal(groups.length, 3);
  assert.equal(toolCalls.formatToolGroupSummary(groups[0].calls), "Read 6 files");
  assert.equal(toolCalls.formatToolGroupSummary(groups[1].calls), "Ran 3 commands");
  assert.equal(toolCalls.formatToolGroupSummary(groups[2].calls), "Edited 2 files");
  assert.equal(groups[0].calls[0].filePath, "src/file1.ts");
  assert.equal(groups[2].calls[0].additions, 1);
  assert.equal(groups[2].calls[0].deletions, 1);
  assert.equal(groups.flatMap((g: { calls: any[] }) => g.calls).some((c: { id: string }) => c.id === "vault-1" || c.id === "running-1"), false);
});

test("collapsed group expands via accessible button to reveal all items and diff previews with syntax-colored additions/deletions", async () => {
  const entries = buildEntries(
    [
      makeItem("file_change", {
        id: "edit-1",
        ordinal: 1,
        fileName: "/repo/src/math.ts",
        oldStr: "export const a = 1;\nexport const b = 2;\n",
        newStr: "export const a = 1;\nexport const b = 42;\nexport const c = 3;\n",
      }),
      makeItem("file_change", {
        id: "edit-2",
        ordinal: 2,
        fileName: "/repo/src/app.ts",
        diffStr: "@@ -10,2 +10,2 @@\n-console.log('old');\n+console.log('new');",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger");
  assert.ok(trigger);
  assert.equal(trigger.tagName, "BUTTON");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.match(trigger.textContent ?? "", /Edited 2 files/);
  assert.match(trigger.textContent ?? "", /\+3/);
  assert.match(trigger.textContent ?? "", /-2/);
  assert.equal(host.querySelector(".tool-diff"), null, "diff stays collapsed until expanded");

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const controlsId = trigger.getAttribute("aria-controls");
  assert.ok(controlsId && document.getElementById(controlsId), "aria-controls points to the expanded panel");

  const diffs = host.querySelectorAll(".tool-diff");
  assert.equal(diffs.length, 2, "expanding reveals inline diff previews for both edits");
  const added = [...host.querySelectorAll('[data-diff-kind="add"]')].map((el) => el.textContent);
  const removed = [...host.querySelectorAll('[data-diff-kind="del"]')].map((el) => el.textContent);
  assert.deepEqual(added, ["+export const b = 42;", "+export const c = 3;", "+console.log('new');"]);
  assert.deepEqual(removed, ["-export const b = 2;", "-console.log('old');"]);
});

test("errors surface first, stay visibly expanded and red-badged while completed calls remain neatly collapsible", async () => {
  const entries = buildEntries(
    [
      makeItem("dynamic_tool", { id: "r1", ordinal: 1, toolName: "read_file", input: { path: "/repo/a.ts" } }),
      makeItem("dynamic_tool", { id: "r2", ordinal: 2, toolName: "read_file", input: { path: "/repo/b.ts" } }),
      makeItem("command_execution", {
        id: "cmd-fail",
        ordinal: 3,
        status: "failed",
        exitCode: 2,
        input: "npm run typecheck",
        output: "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        error: "Typecheck failed with 1 error",
      }),
      makeItem("dynamic_tool", { id: "r3", ordinal: 4, toolName: "read_file", input: { path: "/repo/c.ts" } }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const section = host.querySelector<HTMLElement>(".tool-call-group");
  assert.equal(section?.dataset.toolGroupStatus, "error");
  assert.equal(host.querySelector(".tool-error-badge")?.textContent?.trim(), "1 failed");

  // Error surfaces immediately before clicking anything.
  const surface = host.querySelector('[data-tool-error-surface="true"]');
  assert.ok(surface, "failed call is surfaced visibly outside the collapsed list");
  assert.match(surface.textContent ?? "", /npm run typecheck/);
  assert.match(surface.textContent ?? "", /Failed · exit 2/);
  assert.match(surface.textContent ?? "", /Typecheck failed with 1 error/);
  assert.match(surface.textContent ?? "", /error TS2322/);

  // Completed reads remain tucked away until expanded.
  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector('[data-tool-id="r1"]'), null);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const rows = [...host.querySelectorAll<HTMLElement>(".tool-row")].map((el) => el.dataset.toolId);
  assert.deepEqual(rows, ["cmd-fail", "r1", "r2", "r3"], "failed call stays ordered first above completed calls");
});

test("errors-only group starts expanded and can be collapsed via its accessible button", async () => {
  const entries = buildEntries(
    [
      makeItem("command_execution", {
        id: "only-err",
        ordinal: 1,
        status: "failed",
        exitCode: 1,
        input: "git push",
        stderr: "fatal: permission denied",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.match(host.textContent ?? "", /fatal: permission denied/);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector('[data-tool-id="only-err"]'), null);
});

test("shell commands show last-12-line output tail by default with Show full output toggle", async () => {
  const longOutput = Array.from({ length: 25 }, (_, i) => `log line ${i + 1}`).join("\n") + "\n";
  const shortOutput = "line 1\nline 2\nline 3\n";
  const entries = buildEntries(
    [
      makeItem("command_execution", { id: "cmd-long", ordinal: 1, input: "npm test", output: longOutput }),
      makeItem("command_execution", { id: "cmd-short", ordinal: 2, input: "git status", output: shortOutput }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  await click(host.querySelector(".tool-group-trigger"));

  const longRow = host.querySelector<HTMLElement>('[data-tool-id="cmd-long"]')!;
  const longPre = longRow.querySelector<HTMLElement>(".tool-shell-output")!;
  assert.equal(longPre.dataset.outputTruncated, "true");
  assert.equal(longPre.textContent?.split("\n").length, 12, "tail displays exactly 12 lines");
  assert.doesNotMatch(longPre.textContent ?? "", /\blog line 1\b/);
  assert.match(longPre.textContent ?? "", /\blog line 14\b/);
  assert.match(longPre.textContent ?? "", /\blog line 25\b/);

  const toggle = longRow.querySelector<HTMLButtonElement>(".tool-output-toggle")!;
  assert.ok(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.match(toggle.textContent ?? "", /Show full output/);

  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(longPre.dataset.outputTruncated, "false");
  assert.equal(longPre.textContent?.split("\n").length, 25);
  assert.match(longPre.textContent ?? "", /\blog line 1\b/);
  assert.match(toggle.textContent ?? "", /Show last 12 lines/);

  // Short output (<= 12 lines) shows directly with no toggle.
  const shortRow = host.querySelector<HTMLElement>('[data-tool-id="cmd-short"]')!;
  assert.equal(shortRow.querySelector(".tool-output-toggle"), null);
  assert.equal(shortRow.querySelector(".tool-shell-output")?.textContent, "line 1\nline 2\nline 3");
});
