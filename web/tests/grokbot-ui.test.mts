import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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

const window = domWindow(new Window({ url: "http://grokbot-ui.test", width: 1280, height: 860 }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const matchMediaList = window.matchMedia.bind(window);
window.matchMedia = (query: string) => matchMediaList(query.split(",")[0]);
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
  return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList;
};

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "grokbot-ui-test-entry",
      resolveId: (id) => (id.endsWith("virtual:grokbot-ui") ? "\0grokbot-ui" : undefined),
      load: (id) =>
        id === "\0grokbot-ui"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { useGrokBotUi, useUiStyle } from ${JSON.stringify(`${src}lib/useUiStyle.ts`)};
            export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
            export { SettingsDialog } from ${JSON.stringify(`${src}components/SettingsDialog.tsx`)};
            export { NewBotDialog } from ${JSON.stringify(`${src}components/NewBotDialog.tsx`)};
            export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
            export { useApp } from ${JSON.stringify(`${src}store.ts`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:grokbot-ui",
    write: false,
  },
});

const dir = await mkdtemp(join(tmpdir(), "threebot-grokbot-ui-"));
const entry = join(dir, "bundle.mjs");
await writeFile(entry, entryChunk(bundle).code);
const mod = await import(pathToFileURL(entry).href);
const { createElement: h, act, createRoot, useGrokBotUi, Details, SettingsDialog, NewBotDialog, Sidebar, useApp } = mod;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const sampleBot = {
  slug: "grok",
  name: "Grok",
  label: "Primary assistant",
  shape: "ball",
  color: "black",
  primary: true,
  pinned: true,
  hidden: false,
  workspaceRoot: "/tmp/grok",
  projectId: "proj-1",
  mainThreadId: "thread-1",
  notifications: true,
};

const sampleSettings = {
  userName: "Alex",
  theme: "dark" as const,
  palette: "grokbot" as const,
  accent: "bot" as const,
  autoReview: true,
  timezone: "UTC",
  sections: [],
  rules: { alwaysAsk: [], allowWithoutAsking: [] },
};

beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.uiStyle = "default";
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  useApp.setState({
    bots: { grok: sampleBot },
    historicalBots: {},
    rooms: {},
    projects: {},
    threads: {},
    threadData: {},
    previews: {},
    tasks: [],
    routineAlerts: [],
    providers: [],
    providersLoaded: true,
    selected: "grok",
    selectedThreadId: "thread-1",
    detailsOpen: true,
    detailsTab: "details",
    settingsPane: "general",
    dialog: null,
    page: null,
    settings: sampleSettings,
    connection: "open",
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.documentElement.dataset.uiStyle = "default";
  document.body.innerHTML = "";
});

after(async () => {
  for (const ch of channels) {
    ch.port1.close();
    ch.port2.close();
  }
  await rm(dir, { recursive: true, force: true });
});

test("useGrokBotUi reacts live to html[data-ui-style] changes", async () => {
  function Probe() {
    return h("div", { "data-testid": "probe" }, useGrokBotUi() ? "grokbot" : "default");
  }
  await act(async () => root.render(h(Probe)));
  assert.equal(host.querySelector('[data-testid="probe"]')?.textContent, "default");

  await act(async () => {
    document.documentElement.dataset.uiStyle = "grokbot";
    window.dispatchEvent(new window.Event("threebot:theme-prefs-changed"));
  });
  assert.equal(host.querySelector('[data-testid="probe"]')?.textContent, "grokbot");
});

test("Details renders Grok Bot Activity/Library/Manage panel in grokbot UI mode", async () => {
  document.documentElement.dataset.uiStyle = "grokbot";
  await act(async () => root.render(h(Details, { bot: sampleBot, threadId: "thread-1" })));

  const tabs = [...host.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(tabs, ["Activity", "Library"]);
  assert.ok(host.textContent?.includes("Routines"));
  assert.ok(host.textContent?.includes("Suggested"));
  assert.ok(host.textContent?.includes("Bot's computer"));
  assert.ok(host.textContent?.includes("Voice chat"));

  // Switch to Library tab and verify Grok Bot live search box appears.
  const libraryTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent?.trim() === "Library")!;
  await act(async () => libraryTab.click());
  assert.ok(host.querySelector('input[aria-label="Search library"]'));

  // Open Manage view via top-left gear button and confirm Threebot tabs are preserved.
  const manageBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Manage Grok"]')!;
  await act(async () => manageBtn.click());
  assert.ok(host.textContent?.includes("Manage Grok"));
  const manageTabs = [...host.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(manageTabs, ["General", "Instructions", "Memory"]);
});

test("SettingsDialog renders frameless 6-tab Grok Bot layout with expandable More", async () => {
  document.documentElement.dataset.uiStyle = "grokbot";
  await act(async () => root.render(h(SettingsDialog)));

  const navButtons = [...document.querySelectorAll(".settings-nav button")].map((b) => b.textContent?.trim());
  assert.deepEqual(navButtons, ["General", "Account", "Usage", "Bot", "Permissions", "Vault", "More"]);
  assert.ok(document.body.textContent?.includes("Theme"));
  assert.ok(document.body.textContent?.includes("Accent"));
  assert.ok(document.body.textContent?.includes("Customize…"));

  // Clicking More reveals Threebot's extended settings panes including Appearance.
  const moreBtn = [...document.querySelectorAll<HTMLButtonElement>(".settings-nav button")].find((b) => b.textContent?.trim() === "More")!;
  await act(async () => moreBtn.click());
  const expanded = [...document.querySelectorAll(".settings-nav button")].map((b) => b.textContent?.trim());
  assert.ok(expanded.includes("Appearance"));
  assert.ok(expanded.includes("Models"));
  assert.ok(expanded.includes("Labs"));
});

test("NewBotDialog renders Grok Bot inline 13-shape and 12-color picker", async () => {
  document.documentElement.dataset.uiStyle = "grokbot";
  await act(async () => root.render(h(NewBotDialog)));

  assert.ok(document.body.textContent?.includes("Create new Bot"));
  assert.equal(document.querySelectorAll(".grok-shape-tile").length, 13);
  assert.equal(document.querySelectorAll(".grok-color-dot").length, 12);
  assert.ok(document.querySelector('input[placeholder="Name your Bot"]'));
});

test("Sidebar in Grok Bot mode hides Threebot roster chrome and opens new-bot on +", async () => {
  document.documentElement.dataset.uiStyle = "grokbot";
  await act(async () => root.render(h(Sidebar)));

  assert.equal(host.textContent?.includes("Bot Map"), false);
  assert.equal(host.textContent?.includes("No rooms yet"), false);
  assert.equal(host.querySelector('[aria-label="Collapse sidebar"]'), null);

  const newBtn = host.querySelector<HTMLButtonElement>(".new-bot-button")!;
  await act(async () => newBtn.click());
  assert.equal(useApp.getState().dialog, "new-bot");
});
