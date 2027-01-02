// The panel as built, in a simulated page: a stand-in for the service worker sends states and collects requests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import type { PanelMessage, PanelState } from "../src/types.mts";
import { tick, until } from "./fake-chrome.mts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "threebot-extension-panel-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const built = spawnSync(process.execPath, [path.join(root, "scripts", "build-extension.mts"), "--out", dir], { encoding: "utf8" });
assert.equal(built.status, 0, built.stderr);

const { Window } = await import(pathToFileURL(createRequire(path.join(root, "web", "package.json")).resolve("happy-dom")).href);
// React schedules through MessageChannel; an open port would keep the test running for ever.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof globalThis.MessageChannel;
after(() => channels.forEach((channel) => channel.port1.close()));
const window = new Window({ url: "https://panel.test/panel.html" });
window.document.body.innerHTML = '<div id="root"></div>';
for (const key of ["window", "document", "navigator", "location", "HTMLElement", "HTMLInputElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
after(() => window.happyDOM.abort());

const messages = JSON.parse(readFileSync(path.join(dir, "_locales", "en", "messages.json"), "utf8")) as Record<string, { message: string }>;
const requests: any[] = [];
let deliver: ((message: PanelMessage) => void) | null = null;
let disconnectPort: (() => void) | null = null;
let activeTab = { id: 9, windowId: 1, url: "https://mine.example/page", title: "Mine" };
(globalThis as any).chrome = {
  i18n: {
    getUILanguage: () => "en",
    getMessage: (name: string, values: string[] = []) => messages[name]!.message.replace(/\$(\d)/g, (_, at: string) => values[Number(at) - 1] ?? ""),
  },
  runtime: {
    connect: () => ({
      postMessage: (request: unknown) => void requests.push(request),
      disconnect() {},
      onMessage: { addListener: (listener: (message: PanelMessage) => void) => { deliver = listener; } },
      onDisconnect: { addListener: (listener: () => void) => { disconnectPort = listener; } },
    }),
  },
  tabs: {
    query: async () => [activeTab],
    onActivated: { addListener() {}, removeListener() {} },
  },
};
await import(pathToFileURL(path.join(dir, "panel.js")).href);

const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((entry) => entry.textContent === label) as HTMLButtonElement;
const state = async (patch: Partial<PanelState>) => {
  deliver!({ type: "state", state: { connection: "online", address: "https://bots.example", question: null, groups: [], bots: [], ...patch } });
  await tick(20);
};
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
}
const escape = (element: Element) => element.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);

test("unpaired: only the address and the code, which is tidied up; errors say what to do", async () => {
  // The panel listens once its first effects have run.
  await until(() => deliver);
  assert.ok(text().includes("Connecting"));
  await state({ connection: "unpaired", address: null });
  assert.ok(!text().includes("Working now"));
  const [address] = [...document.querySelectorAll("input")] as HTMLInputElement[];
  assert.ok(document.activeElement === address, "focus starts on the address");
  type(address!, "https://bots.example");
  button("Manual setup with code (advanced)").click();
  await tick(20);
  const code = [...document.querySelectorAll("input")][1] as HTMLInputElement;
  type(code!, "abcde fghj2");
  await tick(20);
  assert.equal(code!.value, "ABCDE-FGHJ2");
  button("Pair").click();
  await tick(20);
  assert.deepEqual(requests.at(-1), { type: "pair", address: "https://bots.example", code: "ABCDE-FGHJ2" });
  assert.ok(button("Connecting…").disabled);
  deliver!({ type: "pairResult", result: { ok: false, error: "code" } });
  await tick(20);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /code is wrong/);
  assert.equal(code!.getAttribute("aria-invalid"), "true");
  escape(code!);
  await tick(20);
  assert.equal(document.querySelector('[role="alert"]'), null);
});

test("each connection state is said, and only `replaced` offers to take over", async () => {
  for (const [connection, words] of [["online", "Connected"], ["connecting", "Connecting"], ["offline", "Trying again"], ["outdated", "don't match"], ["replaced", "Another window"]] as const) {
    await state({ connection });
    assert.ok(text().includes(words), connection);
    assert.equal(!!button("Use it here"), connection === "replaced", connection);
  }
  button("Use it here").click();
  assert.deepEqual(requests.at(-1), { type: "resume" });
  await state({ connection: "revoked", address: null });
  assert.ok(text().includes("removed in Threebot"));
  assert.ok(button("Connect with Threebot"));
});

const group = (patch: Partial<PanelState["groups"][number]> = {}): PanelState["groups"][number] => ({
  leaseId: "l1", bot: "Ada", control: "bot", tabs: [{ tabId: 1, title: "Docs", host: "site.example" }], extraTabs: 0, problem: null, ...patch,
});

test("a group offers take over, stop and adding the tab in view, naming its site", async () => {
  await state({ groups: [group()] });
  assert.ok(text().includes("Ada has control") && text().includes("Docs · site.example"));
  assert.ok(text().includes("Ada will be able to read and use mine.example with your sign-in."));
  for (const [label, request] of [
    ["Take over", { type: "takeOver", leaseId: "l1" }], ["Stop", { type: "stop", leaseId: "l1" }],
    ["Add this tab to Ada's group", { type: "addTab", leaseId: "l1", tabId: 9, expectedOrigin: "https://mine.example" }],
  ] as const) {
    button(label).click();
    assert.deepEqual(requests.at(-1), request, label);
  }
  activeTab = { id: 10, windowId: 1, url: "chrome://settings", title: "Settings" };
  await state({ groups: [group({ control: "human", problem: "tab_hidden", extraTabs: 2 })] });
  await until(() => !button("Add this tab to Ada's group"));
  assert.ok(text().includes("You have control") && text().includes("first 20 tabs") && text().includes("covered or minimized"));
  button("Hand back").click();
  assert.deepEqual(requests.at(-1), { type: "handBack", leaseId: "l1" });
  button("Show window").click();
  assert.deepEqual(requests.at(-1), { type: "show", leaseId: "l1" });
});

test("a question starts on “Don't allow”, holds “Allow” back and takes Escape as no", async () => {
  const bot = { slug: "ada", instance: "i", name: "Ada\u202e" };
  const ask = (id: string) => state({ question: { id, type: "action", kind: "pay", label: "Pay\u0007 now", host: "shop.example", bot, leaseId: "l1", expiresAt: Date.now() + 45_000 } });
  requests.length = 0;
  await ask("q1");
  const dialog = document.querySelector('[role="alertdialog"]')!;
  assert.equal(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent, "Ada wants to pay or buy on shop.example");
  assert.ok(text().includes("The page says: “Pay  now”") || text().includes("The page says: “Pay now”"));
  assert.ok(text().includes("45 s left"));
  assert.ok(document.activeElement === button("Don't allow"), "focus starts on the no");
  assert.ok(button("Allow once").disabled);
  button("Allow once").click();
  assert.deepEqual(requests, []);
  await until(() => !button("Allow once").disabled);
  button("Allow once").click();
  assert.deepEqual(requests.at(-1), { type: "answer", id: "q1", yes: true });
  await ask("q2");
  assert.ok(button("Allow once").disabled, "held back again for the next question");
  escape(button("Don't allow"));
  assert.deepEqual(requests.at(-1), { type: "answer", id: "q2", yes: false });
});

test("the Bots allowed here can be removed", async () => {
  await state({ bots: [{ slug: "ada", instance: "i", name: "Ada" }] });
  button("Remove Ada").click();
  assert.deepEqual(requests.at(-1), { type: "forgetBot", slug: "ada", instance: "i" });
});

test("while the worker port is reconnecting, controls are disabled and status says connecting", async () => {
  await state({ groups: [group()] });
  assert.equal(button("Stop").disabled, false);
  disconnectPort!();
  await tick(20);
  assert.ok(text().includes("Connecting"));
  assert.equal(button("Stop").disabled, true);
  assert.equal(button("Take over").disabled, true);
  // Once fresh state arrives from the reconnected worker, controls re-enable.
  await state({ groups: [group()] });
  assert.equal(button("Stop").disabled, false);
});

test("embedded mode renders live Threebot iframe with quiet top strip and collapsible drawer", async () => {
  await state({
    connection: "online",
    address: "https://bots.example",
    groups: [group()],
    embed: { address: "https://bots.example", origin: "https://bots.example", paired: true, pendingCode: null },
  });
  const iframe = document.querySelector("iframe.embed-frame") as HTMLIFrameElement | null;
  assert.ok(iframe, "renders embedded Threebot iframe");
  assert.equal(iframe!.getAttribute("src"), "https://bots.example/?embed=sidepanel");
  assert.equal(document.querySelector(".drawer"), null, "drawer starts collapsed");
  const toggle = document.querySelector("button.tb-strip-toggle") as HTMLButtonElement | null;
  assert.ok(toggle);
  assert.equal(toggle!.getAttribute("aria-expanded"), "false");
  // Quick Take over / Stop controls are right in the thin strip when a group is active.
  assert.ok(button("Take over"));
  assert.ok(button("Stop"));
  toggle!.click();
  await tick(20);
  assert.equal(toggle!.getAttribute("aria-expanded"), "true");
  assert.ok(document.querySelector(".drawer"), "clicking strip opens inline drawer");
});
