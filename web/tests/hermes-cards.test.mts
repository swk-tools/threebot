// Hermes chat cards in the real React tree: every interactive card answers the gateway through
// /api/hermes with the right body, finished cards lose their buttons, unknown events stay visible,
// and streamed deltas build up the reply. Only fetch is mocked.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({ url: "http://127.0.0.1:3780/", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "SubmitEvent", "localStorage", "location", "history", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as unknown as Record<string, unknown>)[key] });
}
globalThis.matchMedia = window.matchMedia.bind(window);
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const directory = await mkdtemp(join(tmpdir(), "bot-hermes-cards-"));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  ssr: { noExternal: true },
  plugins: [{
    name: "hermes-cards-test",
    resolveId: (id) => (id.endsWith("virtual:hermes-cards") ? "\0hermes-cards" : undefined),
    load: (id) => (id === "\0hermes-cards"
      ? `export { createElement as h, act } from 'react';
         export { createRoot } from 'react-dom/client';
         export { HermesChat } from ${JSON.stringify(`${src}hermes/HermesChat.tsx`)};
         export { useHermes, applyHermesEvent, transcriptKey, hermesWaiting, mergeLoaded } from ${JSON.stringify(`${src}hermes/store.ts`)};`
      : undefined),
  }],
  build: {
    ssr: "virtual:hermes-cards",
    write: false,
    rollupOptions: { output: { entryFileNames: "entry.mjs", codeSplitting: false } },
  },
});
for (const output of bundle.output) {
  if (output.fileName.endsWith(".css")) continue;
  const file = join(directory, output.fileName);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, output.type === "chunk" ? output.code : output.source);
}

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };

const BOT = {
  id: "hm_0123456789abcdef", name: "Nas Hermes", color: "teal", shape: "ball", section: null, link: "online", activity: "waiting", waiting: 3,
  model: "hermes-default", models: ["hermes-default", "hermes-fast"], version: "0.13.0", profile: null, lastError: null,
  features: { cron: true, models: true, commands: false }, preview: null,
};
const SID = "s_1";
const at = "2026-12-11T10:00:00.000Z";
const ITEMS = [
  { id: "u1", kind: "user", text: "clean the build folder", at },
  { id: "t1", kind: "tool", name: "terminal", title: "rm -rf /tmp/build", status: "running", at },
  { id: "a1", kind: "approval", requestId: "p_approve", command: "rm -rf /tmp/build", description: "Delete the build folder", choices: ["once", "session", "always", "deny"], status: "pending", at },
  { id: "c1", kind: "clarify", requestId: "p_clarify", question: "Which color?", choices: ["Red", "Blue"], allowText: true, status: "pending", at },
  { id: "x1", kind: "unknown", eventType: "handoff.request", summary: "{\"question\":\"Take over the browser?\"}", needsResponse: true, requestId: "p_unknown", status: "pending", at },
  { id: "x2", kind: "unknown", eventType: "vision.frame", summary: "{\"url\":\"x\"}", needsResponse: false, requestId: null, at },
  { id: "s1", kind: "subagent", title: "Research the options", status: "done", detail: "Found three options.", at },
  { id: "k1", kind: "cron", job: "Morning digest", status: "failed", text: "quota", at },
  { id: "n1", kind: "notice", level: "info", text: "Queued behind another turn.", at },
  { id: "e1", kind: "error", text: "Provider error: rate limited", at },
  { id: "g1", kind: "usage", input: 12, output: 5, total: 17, at },
];

let serial = 0;
let mod: any;
let root: any;
let host: HTMLElement;
let posts: Array<{ url: string; body: unknown }>;
let reply: (url: string) => Response;

beforeEach(async () => {
  localStorage.clear();
  mod = await import(`${pathToFileURL(join(directory, "entry.mjs")).href}?test=${++serial}`);
  posts = [];
  reply = () => Response.json({ ok: true });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method && init.method !== "GET") posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
    if (url.endsWith("/sessions")) return Response.json({ sessions: [{ id: SID, title: "Cleanup", updatedAt: at, activity: "waiting", waiting: 3, preview: null }] });
    if (url.includes("/sessions/") && !init?.method) return Response.json({ items: ITEMS });
    return reply(url);
  }) as typeof fetch;
  mod.useHermes.setState({
    loaded: true, bots: { [BOT.id]: BOT }, order: [BOT.id], selected: { botId: BOT.id, sessionId: SID },
    sessions: { [BOT.id]: [{ id: SID, title: "Cleanup", updatedAt: at, activity: "waiting", waiting: 3, preview: null }] },
    transcripts: { [mod.transcriptKey(BOT.id, SID)]: { items: structuredClone(ITEMS), loaded: true, error: null } },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = mod.createRoot(host);
  await mod.act(async () => { root.render(mod.h(mod.HermesChat, { botId: BOT.id, sessionId: SID })); });
  await flush();
});

afterEach(async () => {
  await mod.act(async () => { root.unmount(); });
  host.remove();
});

after(async () => {
  for (const ch of channels) { ch.port1.close(); ch.port2.close(); }
  await rm(directory, { recursive: true, force: true });
});

const card = (name: string) => host.querySelector(`[data-hermes-card="${name}"]`) as HTMLElement;
const buttons = (el: Element) => [...el.querySelectorAll("button")] as HTMLButtonElement[];
const click = async (el: HTMLElement) => { await mod.act(async () => { el.click(); }); await flush(); };
const answerUrl = (requestId: string) => `/api/hermes/bots/${BOT.id}/sessions/${SID}/requests/${requestId}`;

test("every Hermes row type renders, unknown events included", () => {
  assert.ok(card("approval"));
  assert.ok(card("clarify"));
  assert.equal(host.querySelectorAll('[data-hermes-card="unknown"]').length, 2, "both unknown events are visible");
  for (const row of ["tool", "cron", "notice", "error", "usage"]) assert.ok(host.querySelector(`[data-hermes-row="${row}"]`), `${row} row`);
  assert.match(host.textContent ?? "", /rm -rf \/tmp\/build/);
  assert.match(host.textContent ?? "", /Research the options/);
  assert.match(host.textContent ?? "", /vision\.frame/);
  assert.match(host.textContent ?? "", /17/);
  assert.equal(mod.hermesWaiting().length, 3, "approval, clarify and the waiting unknown prompt count in Needs You");
});

test("approval buttons send the chosen scope and the card settles", async () => {
  const approval = card("approval");
  const labels = buttons(approval).map((b) => b.textContent?.trim());
  assert.equal(labels.length, 4, JSON.stringify(labels));
  const session = buttons(approval)[1];
  await click(session);
  assert.deepEqual(posts, [{ url: answerUrl("p_approve"), body: { kind: "approval", choice: "session" } }]);
  await mod.act(async () => {
    mod.applyHermesEvent({ type: "item", botId: BOT.id, sessionId: SID, item: { ...ITEMS[2], status: "answered", answer: "session" } });
  });
  assert.equal(buttons(card("approval")).length, 0, "an answered card has no buttons left");
  assert.equal(mod.hermesWaiting().length, 2);
});

test("deny sends deny; a refused answer shows the gateway's reason", async () => {
  reply = () => Response.json({ error: "This request is no longer waiting.", code: "request_gone" }, { status: 409 });
  await click(buttons(card("approval"))[3]);
  assert.deepEqual(posts.at(-1), { url: answerUrl("p_approve"), body: { kind: "approval", choice: "deny" } });
  assert.match(card("approval").textContent ?? "", /no longer waiting/);
});

test("clarify options and free text both answer the question", async () => {
  const clarify = card("clarify");
  const blue = buttons(clarify).find((b) => /Blue/.test(b.textContent ?? ""))!;
  await click(blue);
  assert.deepEqual(posts.at(-1), { url: answerUrl("p_clarify"), body: { kind: "clarify", text: "Blue" } });

  const other = buttons(card("clarify")).find((b) => b.classList.contains("question-custom-trigger"))!;
  await click(other);
  const input = card("clarify").querySelector("input, textarea") as HTMLInputElement;
  assert.ok(input, "free-text field opens");
  await mod.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
    setter.call(input, "Green, please");
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  const form = card("clarify").querySelector("form") as HTMLFormElement;
  await mod.act(async () => { form.requestSubmit(); });
  await flush();
  assert.deepEqual(posts.at(-1), { url: answerUrl("p_clarify"), body: { kind: "clarify", text: "Green, please" } });
});

test("a waiting unknown prompt can be dismissed", async () => {
  const waiting = [...host.querySelectorAll('[data-hermes-card="unknown"]')].find((el) => /Take over the browser/.test(el.textContent ?? "")) as HTMLElement;
  assert.ok(waiting);
  await click(buttons(waiting)[0]);
  assert.deepEqual(posts.at(-1), { url: answerUrl("p_unknown"), body: { kind: "unknown", dismiss: true } });
});

test("streamed deltas build the reply in place", async () => {
  await mod.act(async () => {
    mod.applyHermesEvent({ type: "item", botId: BOT.id, sessionId: SID, item: { id: "r:a0", kind: "assistant", text: "", streaming: true, at } });
    mod.applyHermesEvent({ type: "delta", botId: BOT.id, sessionId: SID, itemId: "r:a0", kind: "assistant", text: "Hello " });
    mod.applyHermesEvent({ type: "delta", botId: BOT.id, sessionId: SID, itemId: "r:a0", kind: "assistant", text: "there" });
  });
  await flush();
  const items = mod.useHermes.getState().transcripts[mod.transcriptKey(BOT.id, SID)].items;
  assert.equal(items.find((i: { id: string }) => i.id === "r:a0").text, "Hello there");
  assert.match(host.textContent ?? "", /Hello there/);
});

test("a new chat stops spinning, and a late transcript load keeps what streamed in meanwhile", async () => {
  let release!: (response: Response) => void;
  const base = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith("/sessions/s_new")
    ? new Promise<Response>((resolve) => { release = resolve; })
    : base(input, init))) as typeof fetch;
  const key = mod.transcriptKey(BOT.id, "s_new");
  // What sendHermes leaves behind for a brand-new chat: the user's row, not yet loaded.
  await mod.act(async () => {
    mod.applyHermesEvent({ type: "item", botId: BOT.id, sessionId: "s_new", item: { id: "local-1", kind: "user", text: "hi", at } });
    root.render(mod.h(mod.HermesChat, { botId: BOT.id, sessionId: "s_new" }));
  });
  await flush();
  await mod.act(async () => {
    mod.applyHermesEvent({ type: "item", botId: BOT.id, sessionId: "s_new", item: { id: "n:a0", kind: "assistant", text: "", streaming: true, at } });
    mod.applyHermesEvent({ type: "delta", botId: BOT.id, sessionId: "s_new", itemId: "n:a0", kind: "assistant", text: "Streaming now" });
  });
  await mod.act(async () => { release(Response.json({ items: [{ id: "u9", kind: "user", text: "hi", at }] })); });
  await flush();
  const transcript = mod.useHermes.getState().transcripts[key];
  assert.equal(transcript.loaded, true);
  assert.deepEqual(transcript.items.map((i: { id: string }) => i.id), ["u9", "n:a0"]);
  assert.match(host.textContent ?? "", /Streaming now/);
});

test("a late transcript joins streamed text at its overlap and drops rows it already stored", () => {
  const reply = (id: string, text: string, streaming = true) => ({ id, kind: "assistant", text, streaming, at });
  const ids = (items: Array<{ id: string; text?: string }>) => items.map((i) => `${i.id}:${i.text ?? ""}`);
  // Deltas sent after the snapshot, and deltas the snapshot already holds.
  assert.deepEqual(ids(mod.mergeLoaded([reply("r:a0", "Hello ")], [reply("r:a0", "world")], new Set(["r:a0"]))), ["r:a0:Hello world"]);
  assert.deepEqual(ids(mod.mergeLoaded([reply("r:a0", "Hello wor")], [reply("r:a0", "world")], new Set(["r:a0"]))), ["r:a0:Hello world"]);
  // The optimistic user row and a reply saved while loading each appear once.
  const fetched = [{ id: "m1", kind: "user", text: "hi", at }, reply("m2", "Done.", false)];
  const current = [{ id: "local-1", kind: "user", text: "hi", at }, reply("run:a0", "Done.", false)];
  assert.deepEqual(ids(mod.mergeLoaded(fetched, current, new Set(["local-1", "run:a0"]))), ["m1:hi", "m2:Done."]);
});
