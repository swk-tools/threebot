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
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({
  url: "http://127.0.0.1:3780/",
  width: 1280,
  height: 800,
  settings: { device: { prefersReducedMotion: "reduce" } },
}));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "location", "history", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as unknown as Record<string, unknown>)[key] });
}
globalThis.matchMedia = window.matchMedia.bind(window);
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const directory = await mkdtemp(join(tmpdir(), "bot-feedback-card-"));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  ssr: { noExternal: true },
  plugins: [{
    name: "feedback-card-test",
    resolveId: (id) => (id.endsWith("virtual:feedback-card") ? "\0feedback-card" : undefined),
    load: (id) => (id === "\0feedback-card"
      ? `export { createElement as h, act } from 'react';
         export { createRoot } from 'react-dom/client';
         export { ThreadFeedbackCards, GithubFeedbackSettings } from ${JSON.stringify(`${src}components/FeedbackCard.tsx`)};
         export { useApp } from ${JSON.stringify(`${src}store.ts`)};
         export { notifyFeedbackChange } from ${JSON.stringify(`${src}store/events.ts`)};`
      : undefined),
  }],
  build: {
    ssr: "virtual:feedback-card",
    write: false,
    rollupOptions: { output: { entryFileNames: "entry.mjs", codeSplitting: false } },
  },
});
for (const output of bundle.output) {
  const file = join(directory, output.fileName);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, output.type === "chunk" ? output.code : output.source);
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

const baseSettings = {
  userName: "Sam",
  theme: "dark" as const,
  palette: "amoled" as const,
  accent: "bot" as const,
  timezone: "UTC",
  sections: [],
  autoReview: true,
  chatPermissions: true,
  rules: { alwaysAsk: [], allowWithoutAsking: [] },
  defaultModel: null,
  beta: { projects: false },
  githubFeedback: "ask" as const,
};

let serial = 0;
let mod: any;
let root: any;
let host: HTMLElement;
let fetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

beforeEach(async () => {
  localStorage.clear();
  mod = await import(`${pathToFileURL(join(directory, "entry.mjs")).href}?test=${++serial}`);
  mod.useApp.setState({ settings: { ...baseSettings }, offline: false });
  fetchHandler = async () => Response.json({ mode: "ask", repo: "swk-tools/threebot", gh: { installed: true, authenticated: true, login: "octocat" }, proposals: [] });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => fetchHandler(String(input), init)) as typeof fetch;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = mod.createRoot(host);
});

afterEach(async () => {
  await mod.act(async () => { root.unmount(); });
  host.remove();
});

after(async () => {
  for (const ch of channels) { ch.port1.close(); ch.port2.close(); }
  await rm(directory, { recursive: true, force: true });
});

function sampleProposal(overrides: Record<string, unknown> = {}) {
  return {
    id: "prop-1",
    threadId: "thread-1",
    botSlug: "helper",
    botName: "Helper",
    kind: "bug",
    title: "Sidebar flickers when resizing",
    body: "Drag the sidebar divider quickly to reproduce.",
    repo: "swk-tools/threebot",
    status: "pending",
    issueUrl: null,
    issueNumber: null,
    error: null,
    createdAt: "2026-12-10T10:00:00Z",
    updatedAt: "2026-12-10T10:00:00Z",
    prefilledUrl: "https://github.com/swk-tools/threebot/issues/new?title=Sidebar+flickers+when+resizing",
    ...overrides,
  };
}

test("pending card sends edited issue with background opt-in and renders receipt", async () => {
  let sendPayload: Record<string, unknown> | null = null;
  let serverMode: "ask" | "background" = "ask";
  let proposal = sampleProposal();
  fetchHandler = async (url, init) => {
    if (url.startsWith("/api/feedback?") && (!init?.method || init.method === "GET")) {
      return Response.json({
        mode: serverMode,
        repo: "swk-tools/threebot",
        gh: { installed: true, authenticated: true, login: "octocat" },
        proposals: [proposal],
      });
    }
    if (url === "/api/feedback/prop-1/send" && init?.method === "POST") {
      sendPayload = JSON.parse(String(init.body ?? "{}"));
      if (sendPayload?.enableBackground) serverMode = "background";
      proposal = sampleProposal({
        title: String(sendPayload?.title ?? ""),
        body: String(sendPayload?.body ?? ""),
        status: "sent",
        issueNumber: 42,
        issueUrl: "https://github.com/swk-tools/threebot/issues/42",
      });
      return Response.json({
        proposal,
        mode: serverMode,
        gh: { installed: true, authenticated: true, login: "octocat" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });

  assert.match(host.textContent ?? "", /Suggest a Threebot bug report/);
  assert.match(host.textContent ?? "", /via @octocat/);

  const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
  assert.ok(checkbox);
  await mod.act(async () => {
    checkbox.click();
    await flush();
  });

  const sendBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Send to GitHub"));
  assert.ok(sendBtn);
  await mod.act(async () => {
    sendBtn.click();
    await flush();
  });

  assert.equal((sendPayload as Record<string, unknown> | null)?.enableBackground, true);
  assert.equal(mod.useApp.getState().settings?.githubFeedback, "background");
  assert.match(host.textContent ?? "", /Filed #42/);
});

test("Don't ask again permanently turns off feedback cards until re-enabled", async () => {
  let dismissPayload: Record<string, unknown> | null = null;
  let fetchCount = 0;
  fetchHandler = async (url, init) => {
    fetchCount++;
    if (url.startsWith("/api/feedback?") && (!init?.method || init.method === "GET")) {
      return Response.json({
        mode: "ask",
        repo: "swk-tools/threebot",
        gh: { installed: true, authenticated: true, login: "octocat" },
        proposals: [sampleProposal()],
      });
    }
    if (url === "/api/feedback/prop-1/dismiss" && init?.method === "POST") {
      dismissPayload = JSON.parse(String(init.body ?? "{}"));
      return Response.json({ proposal: sampleProposal({ status: "dismissed" }), mode: "off" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });

  const offBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Don't ask again"));
  assert.ok(offBtn);
  await mod.act(async () => {
    offBtn.click();
    await flush();
  });

  assert.equal((dismissPayload as Record<string, unknown> | null)?.disableForever, true);
  assert.equal(mod.useApp.getState().settings?.githubFeedback, "off");
  assert.equal(host.querySelector('[data-testid="thread-feedback-cards"]'), null);

  // Even if an SSE feedback event arrives while off, no extra fetch happens.
  const countAfterOff = fetchCount;
  await mod.act(async () => {
    mod.notifyFeedbackChange({ action: "proposed", threadId: "thread-1" });
    await flush();
  });
  assert.equal(fetchCount, countAfterOff);
});

test("falls back to prefilled GitHub link when gh is not authenticated", async () => {
  fetchHandler = async () => Response.json({
    mode: "ask",
    repo: "swk-tools/threebot",
    gh: { installed: false, authenticated: false, login: null },
    proposals: [sampleProposal({ kind: "feature", title: "Keyboard shortcut for search" })],
  });

  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });

  assert.match(host.textContent ?? "", /Install GitHub CLI/);
  const link = host.querySelector('a[href^="https://github.com/swk-tools/threebot/issues/new"]') as HTMLAnchorElement;
  assert.ok(link);
  assert.match(link.textContent ?? "", /Open on GitHub/);
});

test("GithubFeedbackSettings renders 3-state select and gh status", async () => {
  let chosen: string | null = null;
  fetchHandler = async () => Response.json({
    mode: "off",
    repo: "swk-tools/threebot",
    gh: { installed: true, authenticated: true, login: "santi" },
    proposals: [],
  });

  await mod.act(async () => {
    root.render(mod.h(mod.GithubFeedbackSettings, { mode: "off", onChange: (v: string) => { chosen = v; } }));
    await flush();
  });

  assert.match(host.textContent ?? "", /Signed in as @santi via gh/);
  const select = host.querySelector("select") as HTMLSelectElement;
  assert.ok(select);
  assert.equal(select.value, "off");
  await mod.act(async () => {
    select.value = "ask";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  assert.equal(chosen, "ask");
});
