// The driver against a scripted debugger: what a real browser can't be made to do on cue.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fromWirePolicy } from "../../../shared/browser-protocol.mts";
import type { RawDomNode, RawFrameTree } from "../src/page-model.mts";
import { createTabDriver } from "../src/tab-driver.mts";
import type { Run } from "../src/types.mts";
import { fakeChrome, tick } from "./fake-chrome.mts";

const SITE = "https://site.example/", BLOCKED = "https://bank.example/";
const policy = fromWirePolicy({ blockedHosts: ["bank.example"], selfHosts: [], localNames: [], localPorts: [] });
const run: Run = { guard() {}, policy: () => policy, ask: async () => {} };

const node = (backendNodeId: number, nodeName: string, attributes: string[] = [], extra: Partial<RawDomNode> = {}): RawDomNode => ({ backendNodeId, nodeName, attributes, ...extra });

/** One tab with a button (10) and an input (11), and optionally a frame (12) in the same renderer. */
function setup(t: TestContext, { inputType = "text", frameUrl = "" } = {}, chrome = fakeChrome()) {
  const calls: Array<{ method: string; params: any }> = [];
  const page = { loaderId: "L1", frameLoaderId: "F1", inputType, frameUrl, on: {} as Record<string, () => void> };
  const tree = (): RawFrameTree => ({
    frame: { id: "top", loaderId: page.loaderId, url: SITE },
    childFrames: page.frameUrl ? [{ frame: { id: "child", loaderId: page.frameLoaderId, url: page.frameUrl, parentId: "top" } }] : [],
  });
  const root = () => node(1, "#document", [], {
    children: [node(10, "BUTTON"), node(11, "INPUT", ["type", page.inputType]), ...(page.frameUrl ? [node(12, "IFRAME", [], { frameId: "child" })] : [])],
  });
  const ax = () => [
    { nodeId: "1", role: { value: "RootWebArea" }, backendDOMNodeId: 1, childIds: ["2", "3"] },
    { nodeId: "2", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 10 },
    { nodeId: "3", role: { value: "textbox" }, name: { value: "Field" }, value: { value: "hunter2secret" }, backendDOMNodeId: 11 },
  ];
  const emit = (method: string, params: object) => chrome.events.debuggerEvent.emit({ tabId: tab.id }, method, params);
  const replies: Record<string, (params: any) => unknown> = {
    "Page.getFrameTree": () => ({ frameTree: tree() }),
    "DOM.getDocument": () => ({ root: root() }),
    "Accessibility.getFullAXTree": () => ({ nodes: ax() }),
    "Accessibility.getPartialAXTree": () => ({ nodes: [{ name: { value: "Go" } }] }),
    "DOM.getContentQuads": () => ({ quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }),
    "DOM.getNodeForLocation": () => ({ backendNodeId: 10, frameId: "top" }),
    "DOM.getBoxModel": () => ({ model: { border: [0, 0, 1, 0, 1, 1, 0, 1] } }),
    "Page.getLayoutMetrics": () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 } }),
    "Page.startScreencast": () => { setTimeout(() => emit("Page.screencastVisibilityChanged", { visible: true })); return {}; },
  };
  chrome.api.debugger.sendCommand = async (_: unknown, method: string, params?: object) => {
    calls.push({ method, params });
    const reply = replies[method]?.(params) ?? {};
    page.on[method]?.();
    return reply as object;
  };
  const tab = chrome.tabs.values().next().value ?? chrome.add(1, SITE);
  const driver = createTabDriver({ onCancel: () => {} });
  t.after(() => driver.release(tab.id));
  const input = () => calls.filter((call) => call.method.startsWith("Input."));
  const snapshot = async () => (await driver.snapshot(tab.id, run)).text;
  const ref = (text: string, role: string) => new RegExp(`${role}[^\\n]*\\[ref=(e\\d+)\\]`).exec(text)![1]!;
  return { chrome, page, calls, input, driver, tab, emit, snapshot, ref };
}

test("a ref from before the document changed is stale, even if the node id is still there", async (t) => {
  const ctx = setup(t);
  const ref = ctx.ref(await ctx.snapshot(), "button");
  ctx.page.loaderId = "L2";
  await assert.rejects(ctx.driver.act(ctx.tab.id, { type: "click", ref }, run), { code: "stale_ref" });
  assert.deepEqual(ctx.input(), []);
});

test("a frame that navigates while being read is read again, and twice fails closed (ARGUS-25)", async (t) => {
  const ctx = setup(t, { frameUrl: `${SITE}leaf` });
  let reads = 0;
  ctx.page.on["Accessibility.getFullAXTree"] = () => { if (reads++ === 0) ctx.page.frameLoaderId = "F2"; };
  assert.match(await ctx.snapshot(), /button "Go"/);
  assert.equal(ctx.calls.filter((call) => call.method === "DOM.getDocument").length, 2);
  ctx.page.on["Accessibility.getFullAXTree"] = () => { ctx.page.frameLoaderId = `F${++reads + 10}`; };
  await assert.rejects(ctx.snapshot(), { code: "browser_error" });
});

test("a picture taken while a frame navigated is not used (ARGUS-25)", async (t) => {
  const ctx = setup(t, { frameUrl: `${SITE}leaf` });
  let shots = 0;
  ctx.page.on["Page.captureScreenshot"] = () => { ctx.page.frameLoaderId = `F${++shots + 1}`; };
  await assert.rejects(ctx.driver.screenshot(ctx.tab.id, run), { code: "browser_error" });
  assert.equal(shots, 2);
});

test("the pointer moves once and is checked right before pressing (ARGUS-26)", async (t) => {
  const ctx = setup(t);
  const ref = ctx.ref(await ctx.snapshot(), "button");
  await ctx.driver.act(ctx.tab.id, { type: "click", ref }, run);
  assert.deepEqual(ctx.input().map((call) => call.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  const pressed = ctx.calls.findIndex((call) => call.params?.type === "mousePressed");
  assert.equal(ctx.calls[pressed - 1]!.method, "DOM.getNodeForLocation");
});

test("with a blocked frame in the page, nothing is clicked, typed or pressed (ARGUS-26)", async (t) => {
  const ctx = setup(t, { frameUrl: BLOCKED });
  const ref = ctx.ref(await ctx.snapshot(), "button");
  await assert.rejects(ctx.driver.act(ctx.tab.id, { type: "click", ref }, run), { code: "url_blocked" });
  await assert.rejects(ctx.driver.act(ctx.tab.id, { type: "type", ref, text: "hi", clear: true }, run), { code: "url_blocked" });
  await assert.rejects(ctx.driver.act(ctx.tab.id, { type: "press", key: "Tab" }, run), { code: "url_blocked" });
  assert.deepEqual(ctx.input(), []);
});

test("a frame that appears on hover aborts the click before pressing (ARGUS-26)", async (t) => {
  const ctx = setup(t);
  const ref = ctx.ref(await ctx.snapshot(), "button");
  ctx.page.on["Input.dispatchMouseEvent"] = () => { ctx.page.frameUrl = BLOCKED; };
  await assert.rejects(ctx.driver.act(ctx.tab.id, { type: "click", ref }, run), { code: "stale_ref" });
  assert.deepEqual(ctx.input().map((call) => call.params.type), ["mouseMoved"]);
});

test("a shown password stays protected after the worker restarts (ARGUS-28)", async (t) => {
  const first = setup(t, { inputType: "password" });
  assert.doesNotMatch(await first.snapshot(), /hunter2/);
  const again = setup(t, {}, first.chrome);
  assert.doesNotMatch(await again.snapshot(), /hunter2/);
  assert.doesNotMatch(JSON.stringify(first.chrome.stored.session), /hunter2/);
  again.driver.forget(again.tab.id);
  await tick();
  assert.deepEqual(Object.keys(first.chrome.stored.session), []);
});

test("a dialog of a page the Bot may not use is cancelled", async (t) => {
  const ctx = setup(t);
  const leave = async (url: string) => {
    ctx.calls.length = 0;
    ctx.chrome.api.tabs.update = async () => { ctx.emit("Page.javascriptDialogOpening", { type: "beforeunload", url, message: "" }); return ctx.tab; };
    await ctx.driver.act(ctx.tab.id, { type: "navigate", url: `${SITE}next` }, run);
    return ctx.calls.find((call) => call.method === "Page.handleJavaScriptDialog")!.params.accept;
  };
  assert.equal(await leave(SITE), true);
  assert.equal(await leave(BLOCKED), false);
});
