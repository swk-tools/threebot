import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import {
  chunkSpeechText,
  createTtsController,
  stripMarkdownForSpeech,
  type SpeechSynthesisLike,
  type UtteranceLike,
} from "../src/lib/tts.ts";

function makeFakeSynth() {
  const spoken: UtteranceLike[] = [];
  let cancelCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;
  const synth: SpeechSynthesisLike = {
    speak(utterance) {
      spoken.push(utterance);
    },
    cancel() {
      cancelCount++;
    },
    pause() {
      pauseCount++;
    },
    resume() {
      resumeCount++;
    },
  };
  const createUtterance = (text: string): UtteranceLike => ({
    text,
    lang: "",
    rate: 1,
    pitch: 1,
    voice: null,
    onend: null,
    onerror: null,
  });
  return {
    synth,
    createUtterance,
    spoken,
    counts: () => ({ cancelCount, pauseCount, resumeCount }),
  };
}

test("stripMarkdownForSpeech removes markdown syntax, code blocks, links, tables, and HTML comments while keeping snake_case", () => {
  const md = [
    "## Deploy Summary <!-- yours -->",
    "",
    "- **Status**: Shipped `code_verifier` and [release notes](https://example.com/notes).",
    "- See https://status.example.com for live metrics.",
    "",
    "```ts",
    "const secret = 42;",
    "```",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    "| Latency | 12ms |",
    "",
    "![chart](https://example.com/chart.png)",
    "All _checks_ passed!",
  ].join("\n");

  const clean = stripMarkdownForSpeech(md);
  assert.ok(!clean.includes("##"));
  assert.ok(!clean.includes("<!--"));
  assert.ok(!clean.includes("```"));
  assert.ok(!clean.includes("const secret = 42"));
  assert.ok(!clean.includes("https://"));
  assert.ok(!clean.includes("**"));
  assert.ok(clean.includes("Deploy Summary"));
  assert.ok(clean.includes("code_verifier"), "underscores inside identifiers are preserved");
  assert.ok(clean.includes("release notes"));
  assert.ok(clean.includes("Code block."));
  assert.ok(clean.includes("All checks passed!"));

  const chunks = chunkSpeechText("First sentence. Second sentence is a bit longer to test splitting nicely. Third sentence.", 45);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 45));
});

test("createTtsController degrades gracefully when speechSynthesis is unavailable", () => {
  const controller = createTtsController({ speechSynthesis: null, createUtterance: null });
  assert.equal(controller.isSupported(), false);
  assert.equal(controller.getSnapshot().status, "unsupported");
  assert.equal(controller.play("r1", "Hello world"), false);
  assert.equal(controller.pause(), false);
  assert.equal(controller.resume(), false);
  controller.stop();
  assert.equal(controller.getSnapshot().status, "unsupported");
});

test("createTtsController manages play, pause, resume, stop, and auto-cancels when switching replies", () => {
  const fake = makeFakeSynth();
  const controller = createTtsController({
    speechSynthesis: fake.synth,
    createUtterance: fake.createUtterance,
    maxChunkLength: 50,
  });

  assert.equal(controller.play("reply-1", "First chunk here. Second chunk right after that is also spoken."), true);
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "reply-1");
  assert.equal(fake.spoken.length, 1);

  assert.equal(controller.pause(), true);
  assert.equal(controller.getSnapshot().status, "paused");
  assert.equal(fake.counts().pauseCount, 1);

  assert.equal(controller.resume(), true);
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(fake.counts().resumeCount, 1);

  // Switching to reply-2 cancels reply-1 immediately, and stale onend from reply-1 is ignored.
  const firstUtterance = fake.spoken[0]!;
  assert.equal(controller.play("reply-2", "Second reply."), true);
  assert.equal(controller.getSnapshot().activeId, "reply-2");
  assert.equal(fake.counts().cancelCount, 2);

  firstUtterance.onend?.();
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "reply-2");

  // Completing reply-2's utterance returns cleanly to idle.
  fake.spoken.at(-1)!.onend?.();
  assert.equal(controller.getSnapshot().status, "idle");
  assert.equal(controller.getSnapshot().activeId, null);
});

// ---------- ListenButton React component tests ----------

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "http://tts.test/", width: 390, height: 844 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "listen-button-test",
      resolveId: (id) => (id.endsWith("virtual:listen-button") ? "\0listen-button" : undefined),
      load: (id) =>
        id === "\0listen-button"
          ? `
            export { createElement as h, act } from "react";
            export { createRoot } from "react-dom/client";
            export { ListenButton } from ${JSON.stringify(`${src}components/ListenButton.tsx`)};
            export { createTtsController } from ${JSON.stringify(`${src}lib/tts.ts`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:listen-button", write: false },
});

const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-listen-btn-"));
const filename = join(directory, "entry.mjs");
await writeFile(filename, entry.code);
const { h, act, createRoot, ListenButton, createTtsController: createBundledTts } = await import(pathToFileURL(filename).href);

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

test("ListenButton toggles play/pause/stop, cancels on reply switch and unmount, and hides when unsupported", async () => {
  // Unsupported browser hides button cleanly without throwing.
  const unsupported = createBundledTts({ speechSynthesis: null, createUtterance: null });
  await act(async () => {
    root.render(h(ListenButton, { replyId: "r1", text: "Hello", controller: unsupported }));
  });
  assert.equal(host.querySelector("button"), null);

  // Supported browser: mount two replies side by side.
  const fake = makeFakeSynth();
  const controller = createBundledTts({ speechSynthesis: fake.synth, createUtterance: fake.createUtterance });

  await act(async () => {
    root.render(
      h(
        "div",
        null,
        h(ListenButton, { replyId: "r1", text: "Hello **first** reply.", controller }),
        h(ListenButton, { replyId: "r2", text: "Hello **second** reply.", controller }),
      ),
    );
  });

  const listenButtons = () => [...host.querySelectorAll("button")];
  assert.equal(listenButtons().length, 2);

  // Start playing r1 -> shows Pause + Stop on r1, Listen stays idle on r2.
  await act(async () => listenButtons()[0]!.click());
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "r1");
  assert.equal(host.querySelector('[aria-label="Pause"]') !== null, true);
  assert.equal(host.querySelector('[aria-label="Stop"]') !== null, true);

  // Pause r1 -> shows Resume.
  await act(async () => (host.querySelector('[aria-label="Pause"]') as HTMLButtonElement).click());
  assert.equal(controller.getSnapshot().status, "paused");
  assert.equal(host.querySelector('[aria-label="Resume"]') !== null, true);

  // Clicking Listen on r2 cancels r1 and plays r2.
  const r2Listen = host.querySelector('[aria-label="Listen"]') as HTMLButtonElement;
  await act(async () => r2Listen.click());
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "r2");

  // Unmounting active ListenButton automatically cancels playback.
  await act(async () => root.render(null));
  assert.equal(controller.getSnapshot().status, "idle");
  assert.equal(controller.getSnapshot().activeId, null);
});
