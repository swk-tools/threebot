import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import zhCnCatalog from "../../shared/i18n/locales/zh-CN.mts";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

type ProfileDirectory = {
  current: string;
  managedT3Available?: boolean;
  entries: Array<{
    id: string;
    name: string;
    url: string;
    port?: number;
    color?: string;
    avatar?: string;
    archived?: boolean;
    t3Url?: string;
    t3SecretsDir?: string;
    managedT3?: boolean;
    managedT3Port?: number;
  }>;
};

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({
  url: "http://127.0.0.1:3780/",
  width: 1024,
  height: 844,
  settings: { device: { prefersReducedMotion: "reduce" } },
}));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node",
  "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "localStorage", "sessionStorage",
  "location", "history", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
  return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList;
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "profiles-test-entry",
    resolveId: (id) => id.endsWith("virtual:profiles-tests") ? "\0profiles-tests" : undefined,
    load: (id) => id === "\0profiles-tests" ? `
      export { createElement, act, useState } from "react";
      export { createRoot } from "react-dom/client";
      export { ProfileSwitcher } from ${JSON.stringify(`${src}components/ProfileSwitcher.tsx`)};
      export { ProfileManager } from ${JSON.stringify(`${src}components/ProfileManager.tsx`)};
      export { RemoteAccessPane } from ${JSON.stringify(`${src}components/RemoteAccessPane.tsx`)};
      export { MobileDialog } from ${JSON.stringify(`${src}components/MobileDialog.tsx`)};
      export { I18nProvider, useLocale } from ${JSON.stringify(`${src}i18n/index.tsx`)};
      export { api } from ${JSON.stringify(`${src}lib/api.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store/context.ts`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:profiles-tests", write: false },
});

const testDir = await mkdtemp(join(tmpdir(), "bot-profiles-web-"));
const testEntry = join(testDir, "components.mjs");
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, useState, createRoot, ProfileSwitcher, ProfileManager, RemoteAccessPane, MobileDialog, I18nProvider, useLocale, useApp } =
  await import(pathToFileURL(testEntry).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(testDir, { recursive: true, force: true });
});

type FetchCall = { url: string; method: string; body?: unknown };
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
let calls: FetchCall[];
let handler: (url: string, init: RequestInit) => Promise<Response>;

const flush = () => act(async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
});
const render = async (element: unknown) => {
  await act(async () => { root.render(element); });
  await flush();
};
const click = async (el: Element | null | undefined) => {
  assert.ok(el instanceof HTMLElement, "clickable element exists");
  await act(async () => { el.click(); });
  await flush();
};
const setInput = async (el: HTMLInputElement | null | undefined, value: string) => {
  assert.ok(el, "input element exists");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
};
const findButton = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll("button")].find((el) => el.textContent?.trim() === text);
const inputByLabel = (labelText: string, scope: ParentNode = document): HTMLInputElement | undefined => {
  const label = [...scope.querySelectorAll("label")].find((el) => el.textContent?.trim().startsWith(labelText));
  return label?.querySelector("input") ?? undefined;
};

const baseDirectory: ProfileDirectory = {
  current: "personal",
  entries: [
    { id: "personal", name: "Personal", url: "http://127.0.0.1:3780" },
    { id: "work", name: "Work", url: "http://work.threebot.localhost:3781", color: "blue", avatar: "work" },
    { id: "old", name: "Old", url: "http://old.threebot.localhost:3782", archived: true },
  ],
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "http://127.0.0.1:3780/");
  calls = [];
  handler = async () => Response.json({});
  globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const rawUrl = String(url);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url: rawUrl, method, body });
    return handler(rawUrl, init);
  }) as typeof fetch;
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.replaceChildren();
});

test("ProfileSwitcher renders nothing when /api/profiles returns null", async () => {
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(null);
    throw new Error(`Unexpected ${url}`);
  };
  await render(h(ProfileSwitcher));
  assert.equal(host.textContent, "");
  assert.equal(document.querySelector('[aria-haspopup="menu"]'), null);
});

test("ProfileSwitcher appears when Settings → Beta → User profiles is switched on, and goes when it's off", async () => {
  let enabled = false;
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(enabled ? baseDirectory : null);
    throw new Error(`Unexpected ${url}`);
  };
  const setBeta = (profiles: boolean) => act(async () => { useApp.setState({ settings: { beta: { projects: false, profiles } } }); });
  await setBeta(false);
  await render(h(ProfileSwitcher));
  assert.equal(document.querySelector('[aria-haspopup="menu"]'), null);
  enabled = true;
  await setBeta(true);
  await flush();
  assert.ok(document.querySelector('[aria-haspopup="menu"]'), "switcher shows once the beta is on");
  enabled = false;
  await setBeta(false);
  await flush();
  assert.equal(document.querySelector('[aria-haspopup="menu"]'), null, "switcher goes when the beta is off");
  await act(async () => { useApp.setState({ settings: null }); });
});

test("ProfileSwitcher menu filters archived profiles, marks Current, and opens ProfileManager inline", async () => {
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(baseDirectory);
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    throw new Error(`Unexpected ${url}`);
  };
  await render(h(ProfileSwitcher));
  const trigger = document.querySelector('[aria-label^="Switch profile"]');
  await click(trigger);

  const items = [...document.querySelectorAll('[role="menuitem"]')];
  const labels = items.map((el) => el.textContent ?? "");
  assert.ok(labels.some((t) => t.includes("Personal") && t.includes("Current")));
  assert.ok(labels.some((t) => t.includes("Work")));
  assert.equal(labels.some((t) => t.includes("Old")), false);

  const personalItem = items.find((el) => el.textContent?.includes("Personal")) as HTMLButtonElement;
  assert.equal(personalItem.disabled, true);

  await click(items.find((el) => el.textContent?.includes("Manage profiles")));
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /Manage profiles/);
});

test("ProfileSwitcher honors ?profiles=manage and ?profiles=add and strips the query param", async () => {
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(baseDirectory);
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    throw new Error(`Unexpected ${url}`);
  };

  history.replaceState(null, "", "/?profiles=manage&keep=1");
  await render(h(ProfileSwitcher));
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Manage profiles/);
  assert.equal(new URL(location.href).searchParams.get("profiles"), null);
  assert.equal(new URL(location.href).searchParams.get("keep"), "1");

  await act(async () => { root.unmount(); });
  root = createRoot(host);
  history.replaceState(null, "", "/?profiles=add");
  await render(h(ProfileSwitcher));
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Add profile/);
  assert.equal(new URL(location.href).searchParams.get("profiles"), null);
});

test("ProfileSwitcher honors Show on startup once per session and skips on ?profiles=switch", async () => {
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(baseDirectory);
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    throw new Error(`Unexpected ${url}`);
  };

  localStorage.setItem("threebot.profile-picker-on-startup", "true");
  await render(h(ProfileSwitcher));
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Choose a profile/);
  assert.equal(sessionStorage.getItem("threebot.profile-picker-on-startup"), "true");

  // Second mount in the same browser session does not reopen the startup picker.
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await render(h(ProfileSwitcher));
  assert.equal(document.querySelector('[role="dialog"]'), null);

  // Explicit ?profiles=switch suppresses the startup picker even in a fresh session.
  sessionStorage.clear();
  history.replaceState(null, "", "/?profiles=switch");
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await render(h(ProfileSwitcher));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(new URL(location.href).searchParams.get("profiles"), null);
});

test("ProfileManager renders connection states, Open T3 Code links, and Renew token actions", async () => {
  const dir = {
    current: "personal",
    entries: [
      { id: "personal", name: "Personal", url: "http://127.0.0.1:3780" },
      { id: "work", name: "Work", url: "http://work.threebot.localhost:3781" },
      { id: "lab", name: "Lab", url: "http://lab.threebot.localhost:3782" },
      { id: "moved", name: "Moved", url: "http://moved.threebot.localhost:3783" },
      { id: "old", name: "Old", url: "http://old.threebot.localhost:3784", archived: true },
    ],
  };
  handler = async (url) => {
    if (url === "/api/profile-connections") {
      return Response.json({
        connections: {
          personal: { url: "http://127.0.0.1:3773", label: "Main", version: "0.1.9", status: "token-required", gateway: "available" },
          work: { url: "http://127.0.0.1:4773", label: "Work", status: "connected", gateway: "available",
            unreadyProviders: [{ id: "antigravity", name: "Antigravity", status: "needs-sign-in", message: "Sign in with Google to use Antigravity" }] },
          lab: { url: "http://127.0.0.1:5773", status: "offline", gateway: "available" },
          moved: { url: "http://127.0.0.1:6773", status: "different-environment", gateway: "available" },
          old: { url: "http://127.0.0.1:7773", status: "archived", gateway: "archived" },
        },
      });
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("manage");
    const [directory, setDirectory] = useState(dir);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
  assert.match(dialogText, /Token rejected/);
  assert.match(dialogText, /Connected/);
  assert.match(dialogText, /Offline/);
  assert.match(dialogText, /Environment changed/);
  assert.match(dialogText, /Archived/);
  assert.match(dialogText, /Providers needing sign-in: Antigravity \(needs-sign-in\) — Sign in with Google to use Antigravity/);

  // Open T3 Code only appears for personal (token-required) and work (connected), not offline/different-environment/archived.
  const t3Links = [...document.querySelectorAll("a")].filter((a) => a.textContent?.includes("Open T3 Code"));
  assert.deepEqual(t3Links.map((a) => a.getAttribute("href")), ["http://127.0.0.1:3773", "http://127.0.0.1:4773"]);

  // Renew token button does not appear for personal even when personal has token-required.
  assert.equal(findButton("Renew token"), undefined);

  // Now check Renew token appears for non-personal profile with token-required.
  handler = async (url) => {
    if (url === "/api/profile-connections") {
      return Response.json({
        connections: {
          personal: { url: "http://127.0.0.1:3773", status: "connected", gateway: "available" },
          work: { url: "http://127.0.0.1:4773", status: "token-required", gateway: "available" },
        },
      });
    }
    throw new Error(`Unexpected ${url}`);
  };
  await click(findButton("Check connections"));
  assert.ok(findButton("Renew token"));
});

test("ProfileManager Add profile always asks for the profile's own T3 Code environment", async () => {
  handler = async (url) => {
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    throw new Error(`Unexpected ${url}`);
  };
  await render(h(ProfileManager, { pane: "add", setPane: () => {}, directory: baseDirectory, setDirectory: () => {}, startup: false, setStartup: () => {} }));
  assert.equal(inputByLabel("T3 Code URL")?.required, true);
  assert.equal(inputByLabel("T3 Code access token")?.required, true);
  assert.equal(document.querySelector("select"), null, "no option to reuse the default T3 Code connection");
});

test("ProfileManager Add profile submits optional t3SecretsDir and surfaces server errors", async () => {
  let failAdd = true;
  const createdDirectory = {
    current: "personal",
    entries: [
      ...baseDirectory.entries,
      { id: "research", name: "Research", url: "http://research.threebot.localhost:3783", color: "purple", avatar: "code" },
    ],
  };
  handler = async (url, init) => {
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    if (url === "/api/profiles" && init.method === "POST") {
      if (failAdd) return Response.json({ error: "Choose a different T3 Code environment" }, { status: 400 });
      return Response.json({ ...createdDirectory, created: "research" }, { status: 201 });
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("add");
    const [directory, setDirectory] = useState(baseDirectory);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  await setInput(inputByLabel("Profile name"), "Research");
  await click(document.querySelector('input[name="profile-color"][aria-label="purple"]'));
  await click(document.querySelector('input[name="profile-avatar"][aria-label="Code"]'));
  await setInput(inputByLabel("T3 Code URL"), "http://127.0.0.1:4773");
  await setInput(inputByLabel("T3 Code access token"), "tok-123");
  await setInput(inputByLabel("T3 secrets directory (optional)"), "/home/test/.t3-extra/userdata/secrets/files");

  await click(findButton("Add profile"));
  assert.equal(document.querySelector('[role="alert"]')?.textContent, "Choose a different T3 Code environment");

  failAdd = false;
  await click(findButton("Add profile"));

  const postCalls = calls.filter((c) => c.url === "/api/profiles" && c.method === "POST");
  assert.equal(postCalls.length, 2);
  assert.deepEqual(postCalls[1].body, {
    name: "Research",
    color: "purple",
    avatar: "code",
    managedT3: false,
    t3Url: "http://127.0.0.1:4773",
    token: "tok-123",
    t3SecretsDir: "/home/test/.t3-extra/userdata/secrets/files",
  });
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Manage profiles/);
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Research/);
});

test("ProfileManager Add profile with managedT3Available shows managed radio and submits managedT3", async () => {
  const managedDirectory: ProfileDirectory = { ...baseDirectory, managedT3Available: true };
  const createdDirectory: ProfileDirectory = {
    current: "personal",
    managedT3Available: true,
    entries: [
      ...baseDirectory.entries,
      { id: "research", name: "Research", url: "http://research.threebot.localhost:3783", managedT3: true, managedT3Port: 4774 },
    ],
  };
  handler = async (url, init) => {
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    if (url === "/api/profiles" && init.method === "POST") {
      return Response.json({ ...createdDirectory, created: "research" }, { status: 201 });
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("add");
    const [directory, setDirectory] = useState(managedDirectory);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  const dialog = document.querySelector('[role="dialog"]');
  const dialogText = dialog?.textContent ?? "";
  assert.match(dialogText, /Managed local T3 Code \(automatic\)/);
  assert.match(dialogText, /Threebot provisions and runs an isolated T3 Code environment/);
  assert.match(dialogText, /Connect an existing T3 Code environment/);
  assert.doesNotMatch(dialogText, /Managed local T3 Code needs the `t3` command/);

  const managedRadio = document.querySelector<HTMLInputElement>('input[name="profile-t3-mode"][value="managed"]');
  const existingRadio = document.querySelector<HTMLInputElement>('input[name="profile-t3-mode"][value="existing"]');
  assert.ok(managedRadio, "managed radio shown");
  assert.ok(existingRadio, "existing radio shown");
  assert.equal(managedRadio.checked, true, "managed is the default when available");
  assert.equal(existingRadio.checked, false);
  // Managed mode hides the manual T3 connection fields.
  assert.equal(inputByLabel("T3 Code URL"), undefined);
  assert.equal(inputByLabel("T3 Code access token"), undefined);

  await setInput(inputByLabel("Profile name"), "Research");
  await click(findButton("Add profile"));

  const postCalls = calls.filter((c) => c.url === "/api/profiles" && c.method === "POST");
  assert.equal(postCalls.length, 1);
  assert.deepEqual(postCalls[0].body, {
    name: "Research",
    color: "slate",
    avatar: "initials",
    managedT3: true,
  });
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Manage profiles/);
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Research/);
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Managed T3/);
});

test("ProfileManager Add profile with managedT3Available can switch to existing and requires manual inputs", async () => {
  const managedDirectory: ProfileDirectory = { ...baseDirectory, managedT3Available: true };
  const createdDirectory: ProfileDirectory = {
    current: "personal",
    managedT3Available: true,
    entries: [
      ...baseDirectory.entries,
      { id: "research", name: "Research", url: "http://research.threebot.localhost:3783", color: "purple", avatar: "code" },
    ],
  };
  handler = async (url, init) => {
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    if (url === "/api/profiles" && init.method === "POST") {
      return Response.json({ ...createdDirectory, created: "research" }, { status: 201 });
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("add");
    const [directory, setDirectory] = useState(managedDirectory);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  const existingRadio = document.querySelector<HTMLInputElement>('input[name="profile-t3-mode"][value="existing"]');
  assert.ok(existingRadio, "existing radio shown");
  await click(existingRadio);
  assert.equal(existingRadio.checked, true);
  assert.equal(inputByLabel("T3 Code URL")?.required, true);
  assert.equal(inputByLabel("T3 Code access token")?.required, true);

  await setInput(inputByLabel("Profile name"), "Research");
  await setInput(inputByLabel("T3 Code URL"), "http://127.0.0.1:4773");
  await setInput(inputByLabel("T3 Code access token"), "tok-123");
  await click(findButton("Add profile"));

  const postCalls = calls.filter((c) => c.url === "/api/profiles" && c.method === "POST");
  assert.equal(postCalls.length, 1);
  assert.deepEqual(postCalls[0].body, {
    name: "Research",
    color: "slate",
    avatar: "initials",
    managedT3: false,
    t3Url: "http://127.0.0.1:4773",
    token: "tok-123",
  });
});

test("ProfileManager Add profile without managed T3 shows unavailable note and requires manual inputs", async () => {
  for (const directory of [
    { ...baseDirectory, managedT3Available: false },
    { ...baseDirectory },
  ] as ProfileDirectory[]) {
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    calls = [];
    handler = async (url, init) => {
      if (url === "/api/profile-connections") return Response.json({ connections: {} });
      if (url === "/api/profiles" && init.method === "POST") {
        return Response.json({ current: "personal", entries: baseDirectory.entries }, { status: 201 });
      }
      throw new Error(`Unexpected ${url}`);
    };

    function Harness() {
      const [pane, setPane] = useState("add");
      const [currentDirectory, setDirectory] = useState(directory);
      return pane ? h(ProfileManager, { pane, setPane, directory: currentDirectory, setDirectory, startup: false, setStartup: () => {} }) : null;
    }
    await render(h(Harness));

    const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
    assert.match(dialogText, /Managed local T3 Code needs the `t3` command on this machine/);
    assert.match(dialogText, /Install T3 Code from https:\/\/t3\.codes/);
    assert.equal(document.querySelector('input[name="profile-t3-mode"]'), null, "no mode radios when managed is unavailable");
    assert.equal(inputByLabel("T3 Code URL")?.required, true);
    assert.equal(inputByLabel("T3 Code access token")?.required, true);

    await setInput(inputByLabel("Profile name"), "Research");
    await setInput(inputByLabel("T3 Code URL"), "http://127.0.0.1:4773");
    await setInput(inputByLabel("T3 Code access token"), "tok-123");
    await click(findButton("Add profile"));

    const postCalls = calls.filter((c) => c.url === "/api/profiles" && c.method === "POST");
    assert.equal(postCalls.length, 1);
    assert.deepEqual(postCalls[0].body, {
      name: "Research",
      color: "slate",
      avatar: "initials",
      managedT3: false,
      t3Url: "http://127.0.0.1:4773",
      token: "tok-123",
    });
  }
});

test("ProfileManager Edit, Archive/Restore, and Renew token dispatch expected PATCH payloads", async () => {
  let directoryState = structuredClone(baseDirectory);
  handler = async (url, init) => {
    if (url === "/api/profile-connections") {
      return Response.json({
        connections: {
          personal: { url: "http://127.0.0.1:3773", status: "connected", gateway: "available" },
          work: { url: "http://127.0.0.1:4773", status: "token-required", gateway: "available" },
          old: { url: "http://127.0.0.1:5773", status: "archived", gateway: "archived" },
        },
      });
    }
    if (url === "/api/profiles/work" && init.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      if (patch.name) {
        directoryState = {
          ...directoryState,
          entries: directoryState.entries.map((e) => e.id === "work" ? { ...e, name: patch.name, color: patch.color, avatar: patch.avatar } : e),
        };
      }
      if (typeof patch.archived === "boolean") {
        directoryState = {
          ...directoryState,
          entries: directoryState.entries.map((e) => e.id === "work" ? { ...e, archived: patch.archived } : e),
        };
      }
      return Response.json(directoryState);
    }
    if (url === "/api/profiles/old" && init.method === "PATCH") {
      directoryState = {
        ...directoryState,
        entries: directoryState.entries.map((e) => e.id === "old" ? { ...e, archived: false } : e),
      };
      return Response.json(directoryState);
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("manage");
    const [directory, setDirectory] = useState(directoryState);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  // Edit Work
  await click(document.querySelector('button[aria-label="Edit Work"]'));
  await setInput(inputByLabel("Profile name"), "Work Edited");
  await click(document.querySelector('input[name="profile-color"][aria-label="green"]'));
  await click(findButton("Save"));
  assert.deepEqual(calls.find((c) => c.url === "/api/profiles/work" && c.method === "PATCH")?.body, {
    name: "Work Edited",
    color: "green",
    avatar: "work",
  });
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Work Edited/);

  // Renew token
  await click(findButton("Renew token"));
  await setInput(inputByLabel("New T3 Code access token"), "new-tok-999");
  await click(findButton("Reconnect profile"));
  const patchCalls = calls.filter((c) => c.url === "/api/profiles/work" && c.method === "PATCH");
  assert.deepEqual(patchCalls.at(-1)?.body, { t3Token: "new-tok-999" });

  // Archive Work
  await click(document.querySelector('button[aria-label="Archive Work Edited"]'));
  await click(findButton("Archive profile"));
  assert.deepEqual(calls.filter((c) => c.url === "/api/profiles/work" && c.method === "PATCH").at(-1)?.body, { archived: true });

  // Restore Old
  const oldRow = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Old"));
  await click(findButton("Restore", oldRow));
  assert.deepEqual(calls.find((c) => c.url === "/api/profiles/old" && c.method === "PATCH")?.body, { archived: false });
});

test("RemoteAccessPane with localOnly shows local sign-in only and hides Tailscale and Cloudflare", async () => {
  handler = async (url) => {
    if (url === "/api/access") {
      return Response.json({
        password: { set: false, fromEnv: false },
        tailscale: { installed: true, enabled: false, url: null, users: [], error: null, fromEnv: false },
        tunnel: { enabled: false, url: null, error: null, available: true },
        cloudflareAccess: null,
        landingOnly: false,
        localOnly: true,
      });
    }
    throw new Error(`Unexpected ${url}`);
  };
  await render(h(RemoteAccessPane));
  const text = host.textContent ?? "";
  assert.match(text, /This profile is available on this device/);
  assert.match(text, /Local sign-in/);
  assert.match(text, /Require a password to open this profile/);
  assert.doesNotMatch(text, /Tailscale/);
  assert.doesNotMatch(text, /Cloudflare/);
});

test("MobileDialog with localOnly shows local-only message and hides Tailscale and Cloudflare", async () => {
  handler = async (url) => {
    if (url === "/api/access") {
      return Response.json({
        password: { set: false, fromEnv: false },
        tailscale: { installed: true, enabled: true, url: "https://example.ts.net", users: [], error: null, fromEnv: false },
        tunnel: { enabled: false, url: null, error: null, available: true },
        cloudflareAccess: null,
        landingOnly: false,
        localOnly: true,
      });
    }
    throw new Error(`Unexpected ${url}`);
  };
  await render(h(MobileDialog));
  const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
  assert.match(dialogText, /This profile is only available on this device/);
  assert.match(dialogText, /Personal profile/);
  assert.doesNotMatch(dialogText, /Tailscale/);
  assert.doesNotMatch(dialogText, /Cloudflare/);
});

test("ProfileSwitcher shows online/offline status dots and opens manager in a new tab from secondary profiles", async () => {
  const secondaryDirectory: ProfileDirectory = {
    current: "work",
    entries: [
      { id: "personal", name: "Personal", url: "http://127.0.0.1:3780" },
      { id: "work", name: "Work", url: "http://work.threebot.localhost:3781", color: "blue", avatar: "work" },
      { id: "lab", name: "Lab", url: "http://lab.threebot.localhost:3782" },
    ],
  };
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(secondaryDirectory);
    if (url === "/api/profile-connections") {
      return Response.json({
        connections: {
          personal: { url: "http://127.0.0.1:3773", status: "connected", gateway: "available" },
          work: { url: "http://127.0.0.1:4773", status: "connected", gateway: "available" },
          lab: { url: "http://127.0.0.1:5773", status: "offline", gateway: "unavailable" },
        },
      });
    }
    throw new Error(`Unexpected ${url}`);
  };
  const opened: Array<{ url: unknown; target: unknown; features: unknown }> = [];
  const origOpen = window.open;
  window.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push({ url, target, features });
    return null;
  }) as typeof window.open;

  try {
    await render(h(ProfileSwitcher));
    await click(document.querySelector('[aria-label^="Switch profile"]'));

    const items = [...document.querySelectorAll('[role="menuitem"]')];
    const personalItem = items.find((el) => el.textContent?.includes("Personal"));
    const labItem = items.find((el) => el.textContent?.includes("Lab"));
    assert.equal(personalItem?.querySelector('[data-status]')?.getAttribute("data-status"), "online");
    assert.equal(labItem?.querySelector('[data-status]')?.getAttribute("data-status"), "offline");
    assert.match(labItem?.textContent ?? "", /Offline/);

    await click(items.find((el) => el.textContent?.includes("Manage profiles")));
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, "http://127.0.0.1:3780/?profiles=manage");
    assert.equal(opened[0].target, "_blank");
    assert.equal(opened[0].features, "noopener");
  } finally {
    window.open = origOpen;
  }
});

test("ProfileManager surfaces gatewayError diagnostics, Restart button, connection editing, and permanent Delete", async () => {
  let directoryState: ProfileDirectory = {
    current: "personal",
    entries: [
      { id: "personal", name: "Personal", url: "http://127.0.0.1:3780" },
      { id: "work", name: "Work", url: "http://work.threebot.localhost:3781", port: 3781, t3Url: "http://127.0.0.1:4773", t3SecretsDir: "/tmp/work-secrets" },
      { id: "old", name: "Old", url: "http://old.threebot.localhost:3782", archived: true },
    ],
  };
  handler = async (url, init) => {
    if (url === "/api/profile-connections") {
      return Response.json({
        connections: {
          personal: { url: "http://127.0.0.1:3773", status: "connected", gateway: "available" },
          work: { url: "http://127.0.0.1:4773", status: "offline", gateway: "unavailable", gatewayError: "Port 3781 in use", retryInMs: 5000 },
          old: { url: "http://127.0.0.1:5773", status: "archived", gateway: "archived" },
        },
      });
    }
    if (url === "/api/profiles/work/restart" && init.method === "POST") {
      return Response.json(directoryState);
    }
    if (url === "/api/profiles/work" && init.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      directoryState = {
        ...directoryState,
        entries: directoryState.entries.map((e) => e.id === "work" ? { ...e, ...patch } : e),
      };
      return Response.json(directoryState);
    }
    if (url === "/api/profiles/old" && init.method === "DELETE") {
      directoryState = {
        ...directoryState,
        entries: directoryState.entries.filter((e) => e.id !== "old"),
      };
      return Response.json(directoryState);
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("manage");
    const [directory, setDirectory] = useState(directoryState);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  const workRow = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Work"));
  assert.match(workRow?.textContent ?? "", /Port 3781 in use/);
  assert.match(workRow?.textContent ?? "", /Retrying in 5s/);

  // Restart button
  await click(findButton("Restart", workRow));
  assert.ok(calls.some((c) => c.url === "/api/profiles/work/restart" && c.method === "POST"));

  // Edit connection fields
  await click(document.querySelector('button[aria-label="Edit Work"]'));
  await setInput(inputByLabel("Profile port"), "3791");
  await setInput(inputByLabel("T3 Code URL"), "http://127.0.0.1:4883");
  await setInput(inputByLabel("T3 secrets directory (optional)"), "/tmp/work-secrets-v2");
  await click(findButton("Save"));
  assert.deepEqual(calls.find((c) => c.url === "/api/profiles/work" && c.method === "PATCH")?.body, {
    name: "Work",
    color: "slate",
    avatar: "initials",
    port: 3791,
    t3Url: "http://127.0.0.1:4883",
    t3SecretsDir: "/tmp/work-secrets-v2",
  });

  // Permanent delete for archived Old
  const oldRow = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Old"));
  await click(findButton("Delete", oldRow));
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Permanently delete Old/);
  await click(findButton("Delete permanently"));
  assert.ok(calls.some((c) => c.url === "/api/profiles/old" && c.method === "DELETE"));
  assert.equal(document.querySelector('[role="dialog"]')?.textContent?.includes("Old"), false);
});

test("ProfileManager submits new t3Token alongside style edits without changing t3Url", async () => {
  let directoryState: ProfileDirectory = {
    current: "personal",
    entries: [
      { id: "personal", name: "Personal", url: "http://127.0.0.1:3780" },
      { id: "work", name: "Work", url: "http://work.threebot.localhost:3781", port: 3781, color: "blue", avatar: "work", t3Url: "http://127.0.0.1:4773" },
    ],
  };
  handler = async (url, init) => {
    if (url === "/api/profile-connections") return Response.json({ connections: {} });
    if (url === "/api/profiles/work" && init.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      directoryState = {
        ...directoryState,
        entries: directoryState.entries.map((e) => e.id === "work" ? { ...e, name: patch.name, color: patch.color, avatar: patch.avatar } : e),
      };
      return Response.json(directoryState);
    }
    throw new Error(`Unexpected ${url}`);
  };

  function Harness() {
    const [pane, setPane] = useState("manage");
    const [directory, setDirectory] = useState(directoryState);
    return pane ? h(ProfileManager, { pane, setPane, directory, setDirectory, startup: false, setStartup: () => {} }) : null;
  }
  await render(h(Harness));

  await click(document.querySelector('button[aria-label="Edit Work"]'));
  await setInput(inputByLabel("Profile name"), "Work Reauthed");
  await setInput(inputByLabel("New T3 Code access token (needed to change the URL)"), "  tok-refreshed-42  ");
  await click(findButton("Save"));

  const patchCall = calls.find((c) => c.url === "/api/profiles/work" && c.method === "PATCH");
  assert.deepEqual(patchCall?.body, {
    name: "Work Reauthed",
    color: "blue",
    avatar: "work",
    t3Token: "tok-refreshed-42",
  });
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Manage profiles/);
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /Work Reauthed/);
});

test("ProfileSwitcher and ProfileManager render localized strings when switched to zh-CN", async () => {
  const richDirectory: ProfileDirectory = {
    current: "personal",
    entries: [
      { id: "personal", name: "Personal", url: "http://127.0.0.1:3780" },
      { id: "work", name: "Work", url: "http://work.threebot.localhost:3781", color: "blue", avatar: "work" },
      { id: "lab", name: "Lab", url: "http://lab.threebot.localhost:3782" },
      { id: "moved", name: "Moved", url: "http://moved.threebot.localhost:3783" },
      { id: "old", name: "Old", url: "http://old.threebot.localhost:3784", archived: true },
    ],
  };
  handler = async (url) => {
    if (url === "/api/profiles") return Response.json(richDirectory);
    if (url === "/api/profile-connections") {
      return Response.json({
        connections: {
          personal: { url: "http://127.0.0.1:3773", status: "connected", gateway: "available" },
          work: { url: "http://127.0.0.1:4773", status: "token-required", gateway: "available" },
          lab: { url: "http://127.0.0.1:5773", status: "offline", gateway: "unavailable", retryInMs: 5000 },
          moved: { url: "http://127.0.0.1:6773", status: "different-environment", gateway: "available" },
          old: { url: "http://127.0.0.1:7773", status: "archived", gateway: "archived" },
        },
      });
    }
    throw new Error(`Unexpected ${url}`);
  };

  let switchLocale: ((next: string) => void) | null = null;
  function LocaleHarness() {
    const { setLocale } = useLocale();
    switchLocale = setLocale;
    return h(ProfileSwitcher);
  }

  await render(
    h(
      I18nProvider,
      { initialLocale: "en", loaders: { "zh-CN": async () => zhCnCatalog }, persist: false, syncDocument: false },
      h(LocaleHarness),
    ),
  );

  // Initially renders in English.
  assert.ok(document.querySelector('[aria-label="Switch profile, current profile Personal"]'));

  // Switch dynamically to zh-CN.
  await act(async () => {
    switchLocale?.("zh-CN");
  });
  await flush();

  const trigger = document.querySelector('[aria-label="切换配置文件，当前配置文件 Personal"]');
  assert.ok(trigger, "switcher aria-label is translated to zh-CN");
  assert.equal(trigger.getAttribute("title"), "配置文件 · Personal");

  await click(trigger);
  const items = [...document.querySelectorAll('[role="menuitem"]')];
  const menuText = items.map((el) => el.textContent ?? "").join("\n");
  assert.match(menuText, /当前/);
  assert.match(menuText, /离线/);
  assert.match(menuText, /添加配置文件/);
  assert.match(menuText, /管理配置文件/);
  assert.ok(document.querySelector('[data-status="online"][aria-label="在线"]'));
  assert.ok(document.querySelector('[data-status="attention"][aria-label="需要关注"]'));
  assert.ok(document.querySelector('[data-status="offline"][aria-label="离线"]'));

  // Open Manage profiles modal and verify all localized statuses and actions.
  await click(items.find((el) => el.textContent?.includes("管理配置文件")));
  const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
  assert.match(dialogText, /管理配置文件/);
  assert.match(dialogText, /检查连接/);
  assert.match(dialogText, /当前配置文件/);
  assert.match(dialogText, /打开 T3 Code/);
  assert.match(dialogText, /新标签页/);
  assert.match(dialogText, /重启/);
  assert.match(dialogText, /更新令牌/);
  assert.match(dialogText, /启动时显示/);
  assert.match(dialogText, /添加配置文件/);
  assert.match(dialogText, /已连接/);
  assert.match(dialogText, /令牌被拒绝/);
  assert.match(dialogText, /离线/);
  assert.match(dialogText, /环境已更改/);
  assert.match(dialogText, /已归档/);
  assert.match(dialogText, /Threebot 不可用/);
  assert.match(dialogText, /5 秒后重试/);

  // Edit pane: localized title, back button works, form labels, color & avatar aria-labels.
  await click(document.querySelector('button[aria-label="编辑 Work"]'));
  const editDialog = document.querySelector('[role="dialog"]');
  assert.match(editDialog?.textContent ?? "", /编辑配置文件/);
  assert.match(editDialog?.textContent ?? "", /配置文件名称/);
  assert.match(editDialog?.textContent ?? "", /配置文件颜色/);
  assert.match(editDialog?.textContent ?? "", /配置文件头像/);
  assert.ok(document.querySelector('input[name="profile-color"][aria-label="紫色"]'));
  assert.ok(document.querySelector('input[name="profile-avatar"][aria-label="代码"]'));
  assert.ok(findButton("保存"));
  assert.ok(findButton("取消"));

  // Navigate back to Manage profiles via the Cancel button, then test Delete & Archive confirmations.
  await click(findButton("取消"));
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? "", /管理配置文件/);

  await click(document.querySelector('button[aria-label="归档 Work"]'));
  const archiveText = document.querySelector('[role="dialog"]')?.textContent ?? "";
  assert.match(archiveText, /归档配置文件/);
  assert.match(archiveText, /归档 Work 后/);
  await click(findButton("取消"));

  const oldRow = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Old"));
  await click(findButton("删除", oldRow));
  const deleteText = document.querySelector('[role="dialog"]')?.textContent ?? "";
  assert.match(deleteText, /删除配置文件/);
  assert.match(deleteText, /确定要永久删除 Old 吗？/);
  assert.ok(findButton("永久删除"));
  await click(findButton("取消"));

  // Add pane: localized labels while CLI commands and URL example remain untranslated.
  await click(findButton("添加配置文件"));
  const addDialog = document.querySelector('[role="dialog"]');
  const addText = addDialog?.textContent ?? "";
  assert.match(addText, /T3 Code URL/);
  assert.match(addText, /T3 Code 访问令牌/);
  assert.match(addText, /设置独立的 T3 环境/);
  assert.match(addText, /t3 serve --base-dir "\$HOME\/\.t3-extra" --host 127\.0\.0\.1 --port 4773 --no-browser/);
  assert.match(addText, /t3 auth session issue --base-dir "\$HOME\/\.t3-extra" --ttl 365d --token-only/);
  assert.equal(inputByLabel("T3 Code URL")?.getAttribute("placeholder"), "http://127.0.0.1:4773");
});
