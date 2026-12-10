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
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "http://memory.test/", width: 390, height: 844 }));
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
      name: "memory-taint-banner-test",
      resolveId: (id) => (id.endsWith("virtual:memory-taint-banner") ? "\0memory-taint-banner" : undefined),
      load: (id) =>
        id === "\0memory-taint-banner"
          ? `
            export { createElement as h, act } from "react";
            export { createRoot } from "react-dom/client";
            export { MemoryTaintBanner } from ${JSON.stringify(`${src}components/MemoryTaintBanner.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:memory-taint-banner", write: false },
});

const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-taint-banner-"));
const filename = join(directory, "entry.mjs");
await writeFile(filename, entry.code);
const { h, act, createRoot, MemoryTaintBanner } = await import(pathToFileURL(filename).href);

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

test("MemoryTaintBanner shows compact Keep it? UI, calls Keep/Discard cleanly, and surfaces errors", async () => {
  // Empty queue renders nothing.
  await act(async () => {
    root.render(h(MemoryTaintBanner, { proposals: [], onKeep: async () => {}, onDiscard: async () => {} }));
  });
  assert.equal(host.querySelector("[data-memory-taint-banner]"), null);

  const kept: string[] = [];
  const discarded: string[] = [];
  const proposals = [
    {
      id: "p1",
      botSlug: "atlas",
      scope: "bot" as const,
      fact: "Quarterly board review moved to Tuesday 14:00",
      source: "email" as const,
      sourceLabel: "Email from Dana",
    },
    {
      id: "p2",
      botSlug: "atlas",
      scope: "shared" as const,
      fact: "New staging domain is staging.example.com",
      source: "web" as const,
      sourceUrl: "https://docs.example.com/deploy",
    },
  ];

  await act(async () => {
    root.render(
      h(MemoryTaintBanner, {
        proposals,
        onKeep: async (p: { id: string }) => {
          kept.push(p.id);
        },
        onDiscard: async (p: { id: string }) => {
          discarded.push(p.id);
        },
      }),
    );
  });

  const text = host.textContent ?? "";
  assert.match(text, /Keep it\?/);
  assert.match(text, /From email/);
  assert.match(text, /Email from Dana/);
  assert.match(text, /1 \/ 2/);
  assert.match(text, /Quarterly board review moved to Tuesday 14:00/);

  const keepBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Keep");
  const discardBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Discard");
  assert.ok(keepBtn && discardBtn);

  await act(async () => keepBtn.click());
  assert.deepEqual(kept, ["p1"]);

  // Failed Discard displays an accessible alert without crashing.
  await act(async () => {
    root.render(
      h(MemoryTaintBanner, {
        proposals: [proposals[1]!],
        onKeep: async () => {},
        onDiscard: async () => {
          throw new Error("Offline — try again");
        },
      }),
    );
  });
  const nextDiscard = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Discard");
  await act(async () => nextDiscard!.click());
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Offline — try again/);
});
