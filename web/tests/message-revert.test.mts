import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The real Chat, message actions, confirm dialog, composer and runtime-work store. Only T3's RPC
// (stream, call, dispatch) is a boundary: it answers as T3 Code's checkpoint rollback does.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://message-revert.test", width: 1440, height: 900 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Text", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "IntersectionObserver", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "history"] as const)
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} } as unknown as typeof ResizeObserver;
const style = document.createElement("style");
style.textContent = await readFile(new URL("../src/components/ChatMessageActions.css", import.meta.url), "utf8");
document.head.append(style);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "message-revert-tests", resolveId: (id) => id.endsWith("virtual:message-revert-tests") ? "\0message-revert-tests" : undefined,
    load: (id) => id === "\0message-revert-tests" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Chat } from ${JSON.stringify(`${src}components/Chat.tsx`)};
      export { runtimeWork, decodeWorkProjection } from ${JSON.stringify(`${src}lib/runtimeApi.ts`)};
      export { revertTarget, canRevertConversation, withoutRolledBack, rollbackConversation, RevertError } from ${JSON.stringify(`${src}lib/messageRevert.ts`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }], ssr: { noExternal: true }, build: { ssr: "virtual:message-revert-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-message-revert-"));
const filename = join(directory, "entry.mjs");
await writeFile(filename, entryChunk(bundle).code);
const {
  createElement: h, act, createRoot, Chat, runtimeWork, decodeWorkProjection, revertTarget, canRevertConversation,
  withoutRolledBack, rollbackConversation, RevertError, chatDraft, useApp, t3,
} = await import(pathToFileURL(filename).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const STAMP = "2026-01-01T00:00:00Z";
let counter = 0;
let thread: string, bot: Record<string, unknown>, host: HTMLElement, root: { render(node: unknown): void; unmount(): void };
let runs: Record<string, Record<string, unknown>>, checkpoints: Record<string, unknown>[], rollbackFailure: unknown;
let dispatched: Record<string, unknown>[], diffCalls: Record<string, unknown>[], diff: string | Error, onDispatch: (command: Record<string, unknown>) => void | Promise<void>;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await flush(); }); };
const run = (id: string, ordinal: number, status = "completed", userMessageId = `m${ordinal}`) => ({ id, ordinal, status, userMessageId, requestedAt: STAMP, startedAt: STAMP, completedAt: STAMP, modelSelection: { instanceId: "codex", model: "gpt" } });
const userItem = (id: string, runId: string, messageId: string, text: string, ordinal: number) => ({ id, threadId: thread, runId, ordinal, status: "completed", title: null, type: "user_message", messageId, text, startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null, attachments: [] });
const replyItem = (id: string, runId: string, text: string, ordinal: number) => ({ id, threadId: thread, runId, ordinal, status: "completed", title: null, type: "assistant_message", text, startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null });
const checkpoint = (id: string, appRunOrdinal: number | null, status = "ready") => ({ id, scopeId: "scope", appRunOrdinal, status, files: [] });
const projection = () => ({
  thread: { id: thread, projectId: "project", modelSelection: { instanceId: "codex" }, activeProviderThreadId: "provider", ...(rollbackFailure ? { rollbackFailure } : {}) },
  runs: Object.values(runs), messages: [], plans: [], providerThreads: [], subagents: [], checkpoints,
});
const items = () => ({
  u1: userItem("u1", "r1", "m1", "First question", 1),
  a1: replyItem("a1", "r1", "First answer", 2),
  u2: userItem("u2", "r2", "m2", "Second qestion", 3),
  a2: replyItem("a2", "r2", "Second answer", 4),
  // Sent while r2 ran: a steer into it, not a turn of its own.
  s2: userItem("s2", "r2", "m-steer", "Also check tests", 5),
  u3: userItem("u3", "r3", "m3", "Third ask", 6),
  a3: replyItem("a3", "r3", "Third answer", 7),
});
const setThreadData = (patch: Record<string, unknown> = {}) => useApp.setState((s: { threadData: Record<string, unknown> }) => ({
  threadData: { ...s.threadData, [thread]: { loaded: true, stale: false, items: items(), runs: { ...runs }, requests: {}, subagents: {}, hasMoreHistory: false, ...patch } },
}));

beforeEach(() => {
  counter++;
  thread = `revert-thread-${counter}`;
  bot = { slug: `bot${counter}`, name: "Example", mainThreadId: thread, workspaceRoot: "/workspace/example", color: "teal", shape: "blob", projectId: "project" };
  runs = { r1: run("r1", 1), r2: run("r2", 2), r3: run("r3", 3) };
  checkpoints = [checkpoint("cp-start", null), checkpoint("cp-1", 1), checkpoint("cp-2", 2), checkpoint("cp-3", 3)];
  rollbackFailure = null; dispatched = []; diffCalls = [];
  diff = "diff --git a/memory/notes.md b/memory/notes.md\n+x\ndiff --git a/src/app.ts b/src/app.ts\n+y\n";
  // T3 accepts the rollback, then rolls back every run after the target checkpoint.
  onDispatch = (command) => {
    const target = checkpoints.find((candidate) => candidate.id === command.checkpointId) as { appRunOrdinal: number | null };
    for (const value of Object.values(runs)) if ((value.ordinal as number) > (target.appRunOrdinal ?? 0)) value.status = "rolled_back";
    setThreadData();
  };
  t3.stream = () => ({ cancel() {}, live: () => true, done: new Promise(() => {}) });
  t3.call = async (tag: string, payload: Record<string, unknown>) => {
    if (tag === "orchestration.getThreadProjection") return projection();
    if (tag === "orchestration.getTurnDiff") { diffCalls.push(payload); if (diff instanceof Error) throw diff; return { diff }; }
    return { entries: [], threads: [], sessions: [] };
  };
  t3.dispatch = async (command: Record<string, unknown>) => { dispatched.push(command); await onDispatch(command); return { sequence: 1 }; };
  globalThis.fetch = (async () => { throw new Error("Unexpected HTTP"); }) as typeof fetch;
  localStorage.clear();
  window.happyDOM.setWindowSize({ width: 1440, height: 900 });
  useApp.setState({ bots: { [bot.slug as string]: bot }, historicalBots: {}, threads: {}, threadData: {}, tasks: [], providers: [], projects: {}, vault: [], offline: false, selected: bot.slug, selectedThreadId: null, exchangeBotSlug: null, detailsOpen: false, settings: { userName: "", sections: [], theme: "dark" } });
  setThreadData();
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.querySelectorAll("[data-bot-modal]").forEach((node) => node.closest(".bot-modal-backdrop")?.remove()); });

const renderChat = async (threadId = thread) => {
  await act(async () => { root.render(h(Chat, { bot, threadId })); await flush(); });
  await act(async () => { await runtimeWork(threadId).refresh().catch(() => {}); });
  await settle();
};
const messageRow = (text: string) => [...document.querySelectorAll<HTMLElement>(".chat-message-actions")].find((node) => node.querySelector("[data-message-body]")?.textContent?.includes(text));
const revertButton = (text: string) => messageRow(text)?.querySelector<HTMLButtonElement>(".chat-message-revert-trigger") ?? null;
const dialog = () => document.querySelector<HTMLElement>("[data-bot-modal]");
const dialogButton = (label: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find((node) => node.textContent?.trim() === label);
const click = async (element: HTMLElement | null | undefined) => { assert.ok(element, "control exists"); await act(async () => { element.click(); await flush(); }); await settle(); };
const composer = () => document.querySelector<HTMLTextAreaElement>(".chat-view textarea");

// ── Turn-to-checkpoint mapping ────────────────────────────────────────────────

test("a message reverts to the checkpoint recorded just before its run; the first one to the thread start", () => {
  const list = Object.values({ r1: run("r1", 1), r2: run("r2", 2), r3: run("r3", 3) });
  const cps = decodeWorkProjection({ ...projection(), checkpoints: [checkpoint("cp-start", null), checkpoint("cp-1", 1), checkpoint("cp-2", 2), checkpoint("cp-3", 3)] }).checkpoints;
  const second = revertTarget({ runId: "r2", messageId: "m2" }, list, cps);
  assert.equal(second.checkpoint.id, "cp-1");
  assert.equal(second.turns, 2, "this turn and the one after it");
  assert.equal(second.latestTurn, 3);
  const first = revertTarget({ runId: "r1", messageId: "m1" }, list, cps);
  assert.equal(first.checkpoint.id, "cp-start");
  assert.equal(first.turns, 3);
  assert.equal(revertTarget({ runId: "r2", messageId: "m-steer" }, list, cps), null, "a steer never undoes the message that started its run");
  assert.equal(revertTarget({ runId: null }, list, cps), null);
  assert.equal(revertTarget({ runId: "missing" }, list, cps), null);
});

test("turns without a ready checkpoint, or from an older T3 without run ordinals, can't be reverted", () => {
  const list = [run("r1", 1), run("r2", 2)];
  const notGit = decodeWorkProjection({ ...projection(), checkpoints: [checkpoint("cp-1", 1, "missing"), checkpoint("cp-2", 2, "missing")] }).checkpoints;
  assert.equal(revertTarget({ runId: "r2", messageId: "m2" }, list, notGit), null);
  const older = decodeWorkProjection({ ...projection(), checkpoints: [{ id: "cp-1", scopeId: "scope", status: "ready", files: [] }] }).checkpoints;
  assert.equal(older[0].turn, null);
  assert.equal(revertTarget({ runId: "r2", messageId: "m2" }, list, older), null);
  assert.equal(revertTarget({ runId: "r2", messageId: "m2" }, list, []), null);
  // Live and already rolled-back runs aren't offered either.
  const cps = decodeWorkProjection({ ...projection(), checkpoints: [checkpoint("cp-1", 1)] }).checkpoints;
  assert.equal(revertTarget({ runId: "r2", messageId: "m2" }, [run("r1", 1), run("r2", 2, "running")], cps), null);
  assert.equal(revertTarget({ runId: "r2", messageId: "m2" }, [run("r1", 1), run("r2", 2, "rolled_back")], cps), null);
});

test("guardrails: running, waiting, offline, read-only or remote conversations can't revert", () => {
  const idle = { working: false, offline: false, readOnly: false, waiting: false, remote: false, unsupported: false };
  assert.equal(canRevertConversation(idle), true);
  for (const key of Object.keys(idle)) assert.equal(canRevertConversation({ ...idle, [key]: true }), false, key);
});

test("rolled-back turns leave the transcript; other rows stay", () => {
  const rows = [{ id: "a", runId: "r1" }, { id: "b", runId: "r2" }, { id: "c", runId: null }];
  assert.deepEqual(withoutRolledBack(rows, { r1: run("r1", 1), r2: run("r2", 2, "rolled_back") }).map((row: { id: string }) => row.id), ["a", "c"]);
  assert.equal(withoutRolledBack(rows, undefined), rows);
});

// ── The rollback protocol ─────────────────────────────────────────────────────

test("rollback sends T3's checkpoint.rollback and waits for the later runs to roll back", async () => {
  await act(async () => { await runtimeWork(thread).refresh(); });
  const target = runtimeWork(thread).getSnapshot().checkpoints.find((cp: { id: string }) => cp.id === "cp-1");
  await rollbackConversation(thread, target, false);
  assert.equal(dispatched.length, 1);
  const [command] = dispatched;
  assert.equal(command.type, "checkpoint.rollback");
  assert.equal(command.threadId, thread);
  assert.equal(command.scopeId, "scope");
  assert.equal(command.checkpointId, "cp-1");
  assert.equal(command.restoreFiles, false);
  assert.equal(typeof command.commandId, "string");
});

test("rollback surfaces T3's rollbackFailure for this command, a rejected command, and a stalled one", async () => {
  await act(async () => { await runtimeWork(thread).refresh(); });
  const target = runtimeWork(thread).getSnapshot().checkpoints.find((cp: { id: string }) => cp.id === "cp-1");
  onDispatch = (command) => { rollbackFailure = { requestId: command.commandId, message: "The workspace is shared with another thread." }; };
  await assert.rejects(rollbackConversation(thread, target, true), (error: InstanceType<typeof RevertError>) => error.reason === "failed" && error.message === "The workspace is shared with another thread.");
  onDispatch = () => { throw new Error("Unknown command checkpoint.rollback"); };
  await assert.rejects(rollbackConversation(thread, target, false), (error: InstanceType<typeof RevertError>) => error.reason === "rejected");
  rollbackFailure = null;
  onDispatch = () => {};
  await assert.rejects(rollbackConversation(thread, target, false, { timeoutMs: 20 }), (error: InstanceType<typeof RevertError>) => error.reason === "timeout");
});

// ── The chat ──────────────────────────────────────────────────────────────────

test("desktop: your turn-starting messages get a Revert button; steers and Bot replies don't", async () => {
  await renderChat();
  assert.ok(revertButton("First question"));
  assert.ok(revertButton("Second qestion"));
  assert.ok(revertButton("Third ask"));
  assert.equal(revertButton("Also check tests"), null);
  assert.equal(messageRow("Second answer")?.querySelector(".chat-message-revert-trigger") ?? null, null);
  assert.equal(revertButton("Second qestion")?.getAttribute("aria-label"), "Revert the conversation to before this message");
});

test("no revert while the Bot is running, waiting, offline, on a saved copy, archived or on another machine", async () => {
  runs.r3.status = "running";
  setThreadData();
  await renderChat();
  assert.equal(revertButton("Second qestion"), null, "running");
  runs.r3.status = "completed";
  await act(async () => { setThreadData({ stale: true }); });
  await settle();
  assert.equal(revertButton("Second qestion"), null, "saved copy");
  await act(async () => { setThreadData(); useApp.setState({ offline: true }); });
  await settle();
  assert.equal(revertButton("Second qestion"), null, "offline");
  await act(async () => { useApp.setState({ offline: false, threads: { [thread]: { id: thread, pendingRuntimeRequest: { id: "req", kind: "approval" }, lineage: { parentThreadId: null } } } }); });
  await settle();
  assert.equal(revertButton("Second qestion"), null, "waiting on an approval");
  await act(async () => { useApp.setState({ threads: {} }); });
  await settle();
  assert.ok(revertButton("Second qestion"), "idle again");
  await act(async () => { useApp.setState({ bots: { [bot.slug as string]: { ...bot, mainThreadId: "a-newer-thread" } } }); });
  await settle();
  assert.equal(revertButton("Second qestion"), null, "archived Bot");
});

test("no revert on a provider that says it can't roll a conversation back", async () => {
  useApp.setState({ allProviders: [{ instanceId: "codex", driver: "antigravity", displayName: "Antigravity", enabled: true, status: "ready", models: [], supportsConversationRollback: false }] });
  try {
    await renderChat();
    assert.ok(messageRow("Second qestion"));
    assert.equal(revertButton("Second qestion"), null);
  } finally { useApp.setState({ allProviders: [] }); }
});

test("a thread on another machine offers no revert", async () => {
  const remote = `environment:remote-machine:${thread}`;
  useApp.setState((s: { threadData: Record<string, unknown> }) => ({ threadData: { ...s.threadData, [remote]: s.threadData[thread] } }));
  await renderChat(remote);
  assert.ok(messageRow("Second qestion"));
  assert.equal(revertButton("Second qestion"), null);
});

test("confirming with changed files: lists them, restore is off by default, reverts and prefills the empty composer", async () => {
  await renderChat();
  await click(revertButton("Second qestion"));
  const modal = dialog();
  assert.ok(modal, "dialog opened");
  assert.match(modal.textContent ?? "", /Revert to this message\?/);
  assert.match(modal.textContent ?? "", /Second qestion/);
  assert.match(modal.textContent ?? "", /Undoes 2 turns: this message and everything after it\./);
  assert.deepEqual(diffCalls, [{ threadId: thread, fromTurnCount: 1, toTurnCount: 3 }]);
  assert.deepEqual([...modal.querySelectorAll(".message-revert-files li")].map((node) => node.textContent), ["memory/notes.md", "src/app.ts"]);
  const box = modal.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(box);
  assert.equal(box.checked, false, "Bot memory and workspace edits stay unless asked");
  assert.match(modal.textContent ?? "", /Files stay as they are now/);
  await click(dialogButton("Revert"));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].checkpointId, "cp-1");
  assert.equal(dispatched[0].restoreFiles, false);
  assert.equal(dialog(), null, "dialog closed");
  assert.ok(messageRow("First question"));
  assert.equal(messageRow("Second qestion"), undefined, "reverted turns left the transcript");
  assert.equal(messageRow("Third ask"), undefined);
  assert.equal(composer()?.value, "Second qestion", "one click to fix and resend");
  await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
  assert.equal(document.activeElement, composer(), "desktop focuses the message box");
  assert.equal(useApp.getState().toast, "Reverted. Your message is back in the message box.");
});

test("ticking restore sends restoreFiles; a draft in the message box is never overwritten", async () => {
  chatDraft(bot, thread).setText("my unsent draft");
  await renderChat();
  await click(revertButton("Third ask"));
  const box = dialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(box);
  await click(box);
  assert.equal(box.checked, true);
  assert.match(dialog()?.textContent ?? "", /These files go back to how they were before this message\./);
  await click(dialogButton("Revert"));
  assert.equal(dispatched[0].checkpointId, "cp-2");
  assert.equal(dispatched[0].restoreFiles, true);
  assert.equal(composer()?.value, "my unsent draft");
  assert.equal(useApp.getState().toast, "Reverted. Your draft was kept.");
});

test("no changed files, or a preview T3 can't give: a conversation-only revert without the checkbox", async () => {
  diff = "";
  await renderChat();
  await click(revertButton("Third ask"));
  assert.match(dialog()?.textContent ?? "", /No files changed since this message\. Only the conversation is reverted\./);
  assert.equal(dialog()?.querySelector('input[type="checkbox"]') ?? null, null);
  await click(dialogButton("Cancel"));
  assert.equal(dialog(), null);
  assert.equal(dispatched.length, 0, "cancel sends nothing");

  diff = new Error("getTurnDiff unavailable");
  await click(revertButton("Third ask"));
  assert.match(dialog()?.textContent ?? "", /Couldn't check changed files\. Only the conversation will be reverted\./);
  assert.equal(dialog()?.querySelector('input[type="checkbox"]') ?? null, null);
  await click(dialogButton("Revert"));
  assert.equal(dispatched[0].restoreFiles, false);
});

test("a failed rollback stays in the dialog with T3's reason and can be retried", async () => {
  await renderChat();
  onDispatch = (command) => { rollbackFailure = { requestId: command.commandId, message: "The workspace is shared with another thread." }; };
  await click(revertButton("Second qestion"));
  await click(dialogButton("Revert"));
  const alert = dialog()?.querySelector('[role="alert"]');
  assert.equal(alert?.textContent, "Couldn't revert: The workspace is shared with another thread.");
  assert.ok(messageRow("Second qestion"), "nothing was undone");
  assert.equal(composer()?.value, "");
  onDispatch = (command) => { rollbackFailure = null; const target = checkpoints.find((cp) => cp.id === command.checkpointId) as { appRunOrdinal: number }; for (const value of Object.values(runs)) if ((value.ordinal as number) > target.appRunOrdinal) value.status = "rolled_back"; setThreadData(); };
  await click(dialogButton("Revert"));
  assert.equal(dialog(), null);
  assert.equal(composer()?.value, "Second qestion");
});

test("phones reach Revert from the message actions menu", async () => {
  window.happyDOM.setWindowSize({ width: 390, height: 844 });
  await renderChat();
  const trigger = messageRow("Second qestion")?.querySelector<HTMLButtonElement>(".chat-message-action-trigger");
  await click(trigger);
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button[role="menuitem"]')].find((node) => node.textContent === "Revert to here");
  assert.ok(item, "menu offers Revert to here");
  await click(item);
  assert.ok(dialog(), "the same confirmation opens");
  // The steer's menu has no Revert.
  await click(dialogButton("Cancel"));
  await click(messageRow("Also check tests")?.querySelector<HTMLButtonElement>(".chat-message-action-trigger"));
  assert.equal([...document.querySelectorAll('[role="menu"] button[role="menuitem"]')].some((node) => node.textContent === "Revert to here"), false);
});

