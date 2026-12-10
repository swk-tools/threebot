import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import type { Question } from "../src/lib/runtimeRequests.ts";
import type { RuntimeRequest, TurnItem } from "../src/lib/types.ts";

// The real cards and composer against the real store; only dispatch and streams are scripted.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://expired-question.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "File", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "expired-question-test",
    resolveId: (id) => id.endsWith("virtual:expired-question") ? "\0expired-question" : undefined,
    load: (id) => id === "\0expired-question" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatComposer as Composer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
      export { QuestionCard } from ${JSON.stringify(`${src}components/Cards.tsx`)};
      export { buildEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:expired-question", write: false },
});
const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-expired-question-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);
const { act, buildEntries, Composer, createElement: h, createRoot, QuestionCard, t3, useApp } = await import(pathToFileURL(filename).href);

const at = "2026-11-23T00:00:00Z";
const question: Question = { id: "choice", question: "Which example?", options: [{ label: "First", value: "first-id" }, { label: "Second", value: "second-id" }] };
let serial = 0;
let bot: { slug: string; name: string; mainThreadId: string; color: string; shape: string; projectId: null };
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let commands: Record<string, unknown>[];
let deliver: (() => Promise<unknown>) | null;

beforeEach(() => {
  localStorage.clear();
  serial += 1;
  commands = [];
  deliver = null;
  bot = { slug: `example-${serial}`, name: "Example", mainThreadId: `main-${serial}`, color: "teal", shape: "sphere", projectId: null };
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  useApp.setState({ bots: { [bot.slug]: bot }, threads: {}, threadData: {} });
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => true });
  t3.call = async () => ({});
  t3.dispatch = (command: Record<string, unknown>) => {
    commands.push(command);
    return deliver ? deliver() : Promise.resolve({ sequence: 1 });
  };
  globalThis.fetch = async () => Response.json({});
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

function fixture({ status = "expired", questions = [question], answers = undefined, capability = "live" }: {
  status?: RuntimeRequest["status"];
  questions?: Question[];
  answers?: Record<string, unknown>;
  capability?: "live" | "not_resumable";
} = {}) {
  const request: RuntimeRequest = {
    id: "request-1", kind: "user_input", status,
    ...(status === "pending" || status === "expired" ? { responseCapability: { type: capability } } : {}),
    ...(answers ? { answers } : {}),
  };
  const item: TurnItem = {
    id: "card-1", requestId: "request-1", questions, type: "user_input_request",
    status: status === "expired" || status === "resolved" ? "completed" : status === "cancelled" ? "cancelled" : "waiting",
    threadId: bot.mainThreadId, runId: "run", ordinal: 1, title: null, parentItemId: null,
    startedAt: at, completedAt: null, updatedAt: at,
  };
  return { item, request };
}

async function render(card = fixture(), { composer = true, readOnly = false } = {}) {
  const { item, request } = card;
  await act(async () => {
    useApp.setState({ threadData: { [bot.mainThreadId]: { items: { [item.id]: item }, requests: { [request.id]: request }, loaded: true, runs: {}, subagents: {} } } });
    const cards = buildEntries(Object.values({ [item.id]: item }), { bot, requests: { [request.id]: request }, botsByThread: new Map(), tasks: [] })
      .filter((entry) => entry.kind === "question")
      .map((entry) => h(QuestionCard, { key: entry.id, entry, threadId: bot.mainThreadId, readOnly }));
    root.render([...cards, composer ? h(Composer, { key: "composer", bot, threadId: bot.mainThreadId, working: false }) : null]);
  });
}

const option = (text: string) => [...host.querySelectorAll<HTMLButtonElement>(".question-option")].find((button) => button.textContent.includes(text));
const textButton = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent.trim() === text);
const click = async (element: HTMLElement | undefined) => { assert.ok(element, "control exists"); await act(async () => element.click()); };
const draft = () => host.querySelector("textarea") as HTMLTextAreaElement;
async function typeDraft(text: string) {
  const textarea = draft();
  assert.ok(textarea);
  await act(async () => {
    textarea.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const dispatches = () => commands.filter((command) => command.type === "message.dispatch");
const deferred = () => { let resolve: (value?: unknown) => void; let reject: (reason?: unknown) => void; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); deliver = () => promise; return { promise, resolve: resolve!, reject: reject! }; };

test("an expired card explains that a tap sends a new, quoted message and leaves the draft alone", async () => {
  await render();
  await typeDraft("My open draft");
  assert.match(host.textContent, /Expired/);
  assert.match(host.textContent, /This request expired\. Your answer will be sent as a new message\./);
  assert.equal(option("First")!.getAttribute("aria-describedby"), host.querySelector(".question-expired-note")!.id);
  assert.equal(dispatches().length, 0, "mounting sends nothing");

  await click(option("First"));
  const message = dispatches()[0];
  assert.ok(message, "the option becomes a normal message");
  assert.equal(message.threadId, bot.mainThreadId);
  assert.equal(message.text, "<reply-context>\nWhich example?\n</reply-context>\n\nFirst");
  assert.deepEqual(message.dispatchMode, { type: "start_immediately" });
  assert.equal(message.createdBy, "user");
  assert.equal(message.creationSource, "web");
  assert.equal(message.messageId, message.commandId, "retries replay the same command");
  assert.equal(draft().value, "My open draft", "the composer draft is never cleared or overwritten");
  assert.match(host.textContent, /Sent as a new message\./);
  assert.equal(commands.some((command) => command.type === "runtime-request.respond"), false);
});

test("expired options ignore duplicate taps while the message is in flight", async () => {
  const pending = deferred();
  await render();
  await act(async () => { option("First")!.click(); option("First")!.click(); });
  assert.equal(dispatches().length, 1);
  const first = dispatches()[0];
  assert.equal(option("First")!.disabled, true);
  await act(async () => pending.resolve({ sequence: 1 }));
  assert.match(host.textContent, /Sent as a new message\./);
  await click(option("First"));
  assert.equal(dispatches().length, 1);
  assert.equal(first.messageId, dispatches()[0].messageId);
});

test("an expired follow-up failure keeps the draft and retries the same message", async () => {
  const pending = deferred();
  await render();
  await typeDraft("Keep this draft");
  await click(option("First"));
  await act(async () => pending.reject(new Error("offline")));
  const alert = host.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /Couldn't send your answer/);
  assert.equal(draft().value, "Keep this draft");
  assert.equal(option("Second")!.disabled, true, "after a failure only Retry is offered, so it cannot resend a different answer");
  const first = dispatches()[0];
  await click(textButton("Retry"));
  assert.equal(dispatches().length, 2);
  assert.equal(dispatches()[1].messageId, first.messageId);
  assert.equal(draft().value, "Keep this draft");
});

test("multi-select confirms once and sends every chosen label in pick order", async () => {
  await render(fixture({ questions: [{ ...question, multiSelect: true }] }));
  await click(option("Second"));
  await click(option("First"));
  assert.equal(option("First")!.getAttribute("aria-pressed"), "true");
  assert.equal(dispatches().length, 0, "checking a box does not send");
  await click(textButton("Send answer"));
  assert.equal(dispatches().length, 1);
  assert.equal(dispatches()[0].text, "<reply-context>\nWhich example?\n</reply-context>\n\nSecond, First");
});

test("multi-step confirms each step and sends every question with its answer", async () => {
  await render(fixture({ questions: [question, { id: "detail", question: "Add detail", options: [{ label: "Note", value: "note" }] }] }));
  assert.match(host.textContent, /Step 1 of 2/);
  await click(option("First"));
  assert.equal(dispatches().length, 0);
  assert.match(host.textContent, /Step 2 of 2/);
  await click(option("Note"));
  assert.equal(dispatches().length, 1);
  assert.equal(dispatches()[0].text, "<reply-context>\nWhich example?\nAdd detail\n</reply-context>\n\nWhich example? First\nAdd detail Note");
});

test("cancelled, unavailable and answered cards never offer a follow-up", async () => {
  for (const status of ["cancelled", "unavailable", "resolved"] as const) {
    const card = status === "unavailable"
      ? fixture({ status: "pending", capability: "not_resumable" })
      : fixture({ status, ...(status === "resolved" ? { answers: { choice: "first-id" } } : {}) });
    await render(card, { composer: false });
    assert.equal(host.querySelector(".question-expired-note") === null, true, `${status} is not expired`);
    if (status === "resolved") assert.match(host.textContent, /Answered/);
    else assert.match(host.textContent, new RegExp(status, "i"));
    assert.ok([...host.querySelectorAll<HTMLButtonElement>("button.question-option")].every((button) => button.disabled), `${status} has no active option`);
    assert.equal(dispatches().length, 0);
  }
});

test("a mixed card skips questions without options but still quotes them", async () => {
  await render(fixture({ questions: [question, { id: "free", question: "Anything else?", options: [] }] }), { composer: false });
  assert.doesNotMatch(host.textContent, /Step 1 of/);
  await click(option("First"));
  assert.equal(dispatches().length, 1);
  assert.equal(dispatches()[0].text, "<reply-context>\nWhich example?\nAnything else?\n</reply-context>\n\nWhich example? First");
});

test("the same answer on a second expired card is a new message, not a replay of the first", async () => {
  await render(fixture(), { composer: false });
  await click(option("First"));
  const second = fixture();
  second.item = { ...second.item, id: "card-2" };
  await render(second, { composer: false });
  await click(option("First"));
  assert.equal(dispatches().length, 2);
  assert.equal(dispatches()[0].text, dispatches()[1].text);
  assert.notEqual(dispatches()[0].messageId, dispatches()[1].messageId);
});

test("an archived, read-only conversation never offers a follow-up", async () => {
  await render(fixture(), { composer: false, readOnly: true });
  assert.equal(host.querySelector(".question-expired-note"), null);
  assert.ok([...host.querySelectorAll<HTMLButtonElement>("button")].every((button) => button.disabled));
});

test("an expired request without options cannot start a follow-up", async () => {
  await render(fixture({ questions: [{ ...question, options: [] }] }), { composer: false });
  assert.match(host.textContent, /Expired/);
  assert.equal(host.querySelector(".question-expired-note") === null, true);
  assert.equal(host.querySelectorAll("button").length, 0);
});

test("request card controls meet the touch-target and reduced-motion rules", async () => {
  const css = await readFile(new URL("../src/components/RequestCards.css", import.meta.url), "utf8");
  assert.match(css, /\.question-option \{[^}]*min-height: 44px/);
  assert.match(css, /\.question-card \.question-navigation \{[^}]*min-height: 44px/);
  assert.match(css, /\.question-custom-trigger \{[^}]*min-height: 44px/);
  assert.match(css, /\.question-option:focus-visible,[\s\S]*?outline: 2px solid var\(--accent\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.question-option[\s\S]*?transition: none;/);
});
