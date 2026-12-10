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
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({ url: "http://updates.test", width: 800, height: 600 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "update-channel-test-entry",
    resolveId: (id) => id.endsWith("virtual:update-channel-test") ? "\0update-channel-test" : undefined,
    load: (id) => id === "\0update-channel-test" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export {
        NightlyBadge,
        UpdateChannelPicker,
        channelForVersion,
        isNightlyBuild,
        normalizeUpdateChannel,
        updateChannelDescription,
      } from ${JSON.stringify(`${src}components/UpdateChannelPicker.tsx`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:update-channel-test", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "bot-update-channel-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);
const {
  h,
  act,
  createRoot,
  NightlyBadge,
  UpdateChannelPicker,
  channelForVersion,
  isNightlyBuild,
  normalizeUpdateChannel,
  updateChannelDescription,
} = await import(pathToFileURL(entryFile).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const render = async (element: unknown) => act(async () => root.render(element));
const radio = (channel: "stable" | "nightly") => host.querySelector<HTMLButtonElement>(`button[role="radio"][data-channel="${channel}"]`);

test("channel helpers normalize legacy preview and detect nightly builds", () => {
  assert.equal(normalizeUpdateChannel("stable"), "stable");
  assert.equal(normalizeUpdateChannel("nightly"), "nightly");
  assert.equal(normalizeUpdateChannel("preview"), "nightly");
  assert.equal(normalizeUpdateChannel(" PREVIEW "), "nightly");
  assert.equal(normalizeUpdateChannel(undefined), "stable");
  assert.equal(normalizeUpdateChannel("other", "nightly"), "nightly");

  assert.equal(isNightlyBuild("0.1.40"), false);
  assert.equal(isNightlyBuild("v0.1.40"), false);
  assert.equal(isNightlyBuild("0.1.41-nightly.20261210.12"), true);
  assert.equal(isNightlyBuild("v0.2.0-preview.1"), true);
  assert.equal(isNightlyBuild(null), false);
  assert.equal(channelForVersion("0.1.40"), "stable");
  assert.equal(channelForVersion("0.1.41-nightly.20261210.12"), "nightly");
});

test("NightlyBadge renders only when on a nightly build or nightly/preview channel", async () => {
  await render(h(NightlyBadge, { version: "0.1.40", channel: "stable" }));
  assert.equal(host.querySelector("[data-nightly-badge]"), null);

  await render(h(NightlyBadge, { version: "0.1.40", channel: "nightly" }));
  assert.equal(host.querySelector("[data-nightly-badge]")?.textContent, "Nightly");

  await render(h(NightlyBadge, { version: "0.1.40", channel: "preview" }));
  assert.equal(host.querySelector("[data-nightly-badge]")?.textContent, "Nightly");

  await render(h(NightlyBadge, { version: "0.1.41-nightly.20261210.7", channel: "stable" }));
  assert.equal(host.querySelector("[data-nightly-badge]")?.textContent, "Nightly");
});

test("UpdateChannelPicker switches between Stable and Nightly via click and keyboard", async () => {
  const changes: string[] = [];
  await render(h(UpdateChannelPicker, { value: "stable", currentVersion: "0.1.40", onChange: (c: string) => changes.push(c) }));

  const group = host.querySelector('[role="radiogroup"]');
  assert.ok(group);
  assert.equal(group.getAttribute("aria-label"), "Release channel");
  assert.equal(host.querySelector("[data-nightly-badge]"), null, "no Nightly badge on stable channel and stable build");

  const stableBtn = radio("stable")!;
  const nightlyBtn = radio("nightly")!;
  assert.equal(stableBtn.getAttribute("aria-checked"), "true");
  assert.equal(stableBtn.tabIndex, 0);
  assert.equal(nightlyBtn.getAttribute("aria-checked"), "false");
  assert.equal(nightlyBtn.tabIndex, -1);

  // Clicking the already-selected channel is a no-op.
  await act(async () => stableBtn.click());
  assert.deepEqual(changes, []);

  // Clicking Nightly triggers onChange("nightly").
  await act(async () => nightlyBtn.click());
  assert.deepEqual(changes, ["nightly"]);

  // Keyboard ArrowRight switches from Stable to Nightly and moves focus.
  await act(async () => {
    stableBtn.focus();
    stableBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  });
  assert.deepEqual(changes, ["nightly", "nightly"]);
  assert.equal(document.activeElement, nightlyBtn);
});

test("UpdateChannelPicker maps legacy preview, shows Nightly badge, and explains channel switching and rollback", async () => {
  const changes: string[] = [];
  await render(h(UpdateChannelPicker, { value: "preview", currentVersion: "0.1.40", onChange: (c: string) => changes.push(c) }));
  assert.equal(radio("nightly")!.getAttribute("aria-checked"), "true");
  assert.equal(host.querySelector("[data-nightly-badge]")?.textContent, "Nightly");

  const descId = host.querySelector('[role="radiogroup"]')!.getAttribute("aria-describedby")!;
  assert.match(document.getElementById(descId)!.textContent!, /threebot rollback/i);
  assert.match(document.getElementById(descId)!.textContent!, /switch back to Stable/i);

  // Switching back to Stable while running a nightly build shows both the badge and switch-back guidance.
  await render(h(UpdateChannelPicker, { value: "stable", currentVersion: "0.1.41-nightly.20261210.7", onChange: (c: string) => changes.push(c) }));
  assert.equal(radio("stable")!.getAttribute("aria-checked"), "true");
  assert.equal(host.querySelector("[data-nightly-badge]")?.textContent, "Nightly");
  const backDesc = updateChannelDescription("stable", "0.1.41-nightly.20261210.7");
  assert.match(backDesc, /running a nightly build/i);
  assert.match(backDesc, /threebot rollback/i);

  // Disabled and busy states prevent channel changes.
  await render(h(UpdateChannelPicker, { value: "nightly", currentVersion: "0.1.41-nightly.20261210.7", busy: true, onChange: (c: string) => changes.push(c) }));
  assert.equal(radio("stable")!.disabled, true);
  assert.equal(radio("nightly")!.disabled, true);
  assert.equal(host.querySelector('[role="radiogroup"]')!.getAttribute("aria-busy"), "true");
  await act(async () => radio("stable")!.click());
  assert.deepEqual(changes, []);
});
