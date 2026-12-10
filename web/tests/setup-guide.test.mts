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
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "location", "history", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as unknown as Record<string, unknown>)[key] });
}
globalThis.matchMedia = window.matchMedia.bind(window);
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const directory = await mkdtemp(join(tmpdir(), "bot-setup-guide-"));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  ssr: { noExternal: true },
  plugins: [{
    name: "setup-guide-test",
    resolveId: (id) => (id.endsWith("virtual:setup-guide") ? "\0setup-guide" : undefined),
    load: (id) => (id === "\0setup-guide"
      ? `export { createElement as h, act } from 'react';
         export { createRoot } from 'react-dom/client';
         export { default as App } from ${JSON.stringify(`${src}App.tsx`)};
         export { useApp, applyServerConfig } from ${JSON.stringify(`${src}store.ts`)};
         export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
         export { buildProviderGuides } from ${JSON.stringify(`${src}lib/providerSetup.ts`)};`
      : undefined),
  }],
  build: {
    ssr: "virtual:setup-guide",
    write: false,
    rollupOptions: { output: { entryFileNames: "entry.mjs", codeSplitting: false } },
  },
});
for (const output of bundle.output) {
  const file = join(directory, output.fileName);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, output.type === "chunk" ? output.code : output.source);
}

class FakeEventSource {
  url: string;
  listeners = new Map<string, Array<(event?: unknown) => void>>();
  onerror: (() => void) | null = null;
  constructor(url: string) { this.url = url; }
  addEventListener(type: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  close() {}
}
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

const settings = { userName: "", theme: "dark", palette: "amoled", accent: "bot", timezone: "UTC", sections: [], autoReview: true, chatPermissions: true, rules: { alwaysAsk: [], allowWithoutAsking: [] }, defaultModel: null, beta: { projects: false } };

let serial = 0;
let app: any;
let root: any;
let host: HTMLElement;
let fetchHandler: (url: string, init?: RequestInit) => Promise<Response>;
let connects = 0;
let providerConfig: { providers: any[] } = { providers: [] };

beforeEach(async () => {
  localStorage.clear();
  connects = 0;
  providerConfig = { providers: [] };
  app = await import(`${pathToFileURL(join(directory, "entry.mjs")).href}?test=${++serial}`);
  app.t3.onState = () => () => {};
  app.t3.onReconnect = () => () => {};
  app.t3.connect = () => { connects++; };
  app.t3.checkAlive = () => {};
  app.t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => true });
  app.t3.call = async (tag: string) => {
    if (tag === "server.getConfig") return providerConfig;
    if (tag === "server.refreshProviders") return { ok: true };
    return {};
  };
  fetchHandler = async (url: string) => {
    if (url === "/api/session") return Response.json({ authenticated: true, passwordRequired: false, accessLogin: false });
    if (url === "/api/config") return Response.json({ botsRoot: "/tmp/bots", executorUrl: null, needsT3Setup: true });
    if (url === "/api/settings") return Response.json(settings);
    if (url === "/api/bots" || url === "/api/bot-identities") return Response.json({ bots: [] });
    if (url === "/api/rooms") return Response.json({ rooms: [] });
    if (url === "/api/vault") return Response.json([]);
    if (url === "/api/machines" || url === "/api/machines?fresh=1") return Response.json({ machines: [], linksSupported: false });
    if (url === "/api/routine-alerts") return Response.json({ records: {} });
    if (url === "/api/setup") {
      return Response.json({
        needsT3: true,
        remoteOnly: false,
        localAllowed: true,
        t3Url: "http://127.0.0.1:3773",
        t3Installed: false,
        t3Reachable: false,
        t3Version: null,
        platform: "win32",
        task: { state: "idle", step: null, message: null, error: null },
      });
    }
    return Response.json({});
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => fetchHandler(String(input), init)) as typeof fetch;
  host = document.createElement("div");
  document.body.append(host);
  root = app.createRoot(host);
});

afterEach(async () => {
  await app.act(async () => root.unmount());
  host.remove();
});

after(async () => {
  for (const ch of channels) {
    ch.port1.close();
    ch.port2.close();
  }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

test("buildProviderGuides ranks ready providers first and adapts install commands to OS", () => {
  const providers = [
    { instanceId: "opencode", driver: "opencode", displayName: "OpenCode", enabled: false, status: "disabled", models: [] },
    { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "unavailable", message: "CLI not found", models: [] },
    { instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, status: "ready", auth: { label: "ChatGPT Pro" }, models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] },
  ];
  const win = app.buildProviderGuides(providers, "win32");
  assert.deepEqual(win.slice(0, 3).map((g: any) => [g.id, g.state]), [
    ["codex", "ready"],
    ["claudeAgent", "needs-setup"],
    ["antigravity", "needs-setup"],
  ]);
  const claudeWin = win.find((g: any) => g.driver === "claudeAgent");
  assert.match(claudeWin.steps[0].command, /install\.ps1/);

  const mac = app.buildProviderGuides(providers, "darwin");
  const claudeMac = mac.find((g: any) => g.driver === "claudeAgent");
  assert.match(claudeMac.steps[0].command, /install\.sh/);

  assert.equal(mac.find((g: any) => g.driver === "codex").steps[1].command, "codex login");
});

test("buildProviderGuides gives terminal-only sign-in steps on a headless server", () => {
  const guides = app.buildProviderGuides([], "linux", { headless: true });
  const codex = guides.find((g: any) => g.driver === "codex");
  assert.equal(codex.steps[1].command, "codex login --device-auth");
  assert.match(codex.steps[1].note, /codex login --with-api-key/);
  const claude = guides.find((g: any) => g.driver === "claudeAgent");
  assert.equal(claude.steps[1].command, "claude auth login");
  assert.match(claude.steps[1].note, /sign-in link/);
  assert.match(guides.find((g: any) => g.driver === "antigravity").steps[0].note, /without a desktop/);
});

test("boots into T3 Code setup when needsT3Setup is true and advances after POST /api/setup/t3", async () => {
  let setupPosts = 0;
  const base = fetchHandler;
  fetchHandler = async (url, init) => {
    if (url === "/api/setup/t3" && init?.method === "POST") {
      setupPosts++;
      return Response.json({
        needsT3: false,
        remoteOnly: false,
        localAllowed: true,
        t3Url: "http://127.0.0.1:3773",
        t3Installed: true,
        t3Reachable: true,
        t3Version: "0.1.16",
        platform: "win32",
        task: { state: "done", step: "ready", message: "Connected to T3 Code.", error: null },
      });
    }
    return base(url, init);
  };

  await app.act(async () => {
    root.render(app.h(app.App));
    await flush();
  });

  assert.equal(connects, 0, "should not connect T3 WebSocket while T3 setup is pending");
  assert.match(document.body.textContent ?? "", /Set up Threebot/);
  assert.match(document.body.textContent ?? "", /Install & start T3 Code/);

  const installBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Install & start T3 Code"));
  assert.ok(installBtn);
  await app.act(async () => {
    installBtn.click();
    await flush();
  });

  assert.equal(setupPosts, 1);
  assert.equal(app.useApp.getState().needsT3Setup, false);
  assert.equal(connects, 1, "should connect T3 WebSocket immediately after setup completes");
});

test("guides provider setup when T3 has no ready providers and unlocks first Bot once a provider is ready", async () => {
  providerConfig = {
    providers: [
      { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "unavailable", auth: { status: "unauthenticated" }, message: "Sign in to Claude Code", models: [] },
    ],
  };
  const base = fetchHandler;
  fetchHandler = async (url, init) => {
    if (url === "/api/config") return Response.json({ botsRoot: "/tmp/bots", executorUrl: null, needsT3Setup: false });
    if (url === "/api/setup") {
      return Response.json({
        needsT3: false,
        remoteOnly: false,
        localAllowed: true,
        t3Url: "http://127.0.0.1:3773",
        t3Installed: true,
        t3Reachable: true,
        t3Version: "0.1.16",
        platform: "linux",
        task: { state: "idle", step: null, message: null, error: null },
      });
    }
    return base(url, init);
  };

  await app.act(async () => {
    root.render(app.h(app.App));
    await flush();
    app.applyServerConfig(providerConfig);
    await flush();
  });

  assert.match(document.body.textContent ?? "", /connect an AI provider/i);
  assert.match(document.body.textContent ?? "", /claude auth login/);

  // User signs into Claude and clicks Check providers.
  providerConfig = {
    providers: [
      { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready", auth: { status: "authenticated", label: "Claude Pro" }, models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", isDefault: true }] },
    ],
  };
  const checkBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Check providers"));
  assert.ok(checkBtn);
  await app.act(async () => {
    checkBtn.click();
    await flush();
  });

  assert.equal(app.useApp.getState().providers.length, 1);
  assert.match(document.body.textContent ?? "", /Meet your first Bot/);
});
