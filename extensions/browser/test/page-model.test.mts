import assert from "node:assert/strict";
import { test } from "node:test";
import { describeTarget, indexDom, isSensitive, judgeFrames, renderSnapshot, sensitiveNode, type AxNode, type RawDomNode, type RawFrameTree } from "../src/page-model.mts";

let ids = 0;
const el = (nodeName: string, attributes: Record<string, string> = {}, children: RawDomNode[] = [], extra: Partial<RawDomNode> = {}): RawDomNode =>
  ({ backendNodeId: ++ids, nodeName, attributes: Object.entries(attributes).flat(), children, ...extra });
const ax = (nodeId: string, role: string, name: string, backendDOMNodeId: number, childIds: string[] = [], value?: string): AxNode =>
  ({ nodeId, role: { value: role }, name: { value: name }, backendDOMNodeId, childIds, ...(value === undefined ? {} : { value: { value } }) });
const frame = (id: string, url: string, childFrames: RawFrameTree[] = []): RawFrameTree => ({ frame: { id, loaderId: `L${id}`, url }, childFrames });
const policy = { blockedHosts: ["bank.example"], selfHosts: new Set(["127.0.0.1:9000"]), localNames: new Set<string>(), localPorts: new Set<number>() };

test("a sensitive field's value appears nowhere, and stays protected after a \"show\" button", () => {
  const input = el("INPUT", { autocomplete: "cc-number", value: "4111111111111111" });
  const label = el("LABEL", {}, [input]);
  const root = el("#document", {}, [label]);
  const dom = indexDom(root, "f");
  const tree = [
    ax("1", "RootWebArea", "", root.backendNodeId, ["2"]),
    // The name computed from content repeats the field's value, as Chrome does for a wrapping label.
    ax("2", "LabelText", "Card 4111111111111111", label.backendNodeId, ["3"]),
    ax("3", "textbox", "Card", input.backendNodeId, ["4"], "4111111111111111"),
    ax("4", "StaticText", "4111111111111111", 9999),
  ];
  const memory = new Set<string>();
  const frames = judgeFrames([{ sessionId: null, tree: frame("f", "https://shop.example/"), dom }], policy);
  let seq = 0;
  const render = () => renderSnapshot({ root: "f", frames, ax: new Map([["f", tree]]), dom: new Map([[null, dom]]), memory, nextRef: () => `e${++seq}` }).text;
  const text = render();
  assert.doesNotMatch(text, /4111/);
  assert.match(text, /textbox "Card" \[ref=e2\] \[protected\]/);
  assert.doesNotMatch(text, /StaticText/, "its children are not walked");

  const password = el("INPUT", { type: "password" });
  const page = indexDom(el("#document", {}, [password]), "f");
  assert.ok(sensitiveNode(page, password.backendNodeId, () => "L", memory));
  page.get(password.backendNodeId)!.attrs.type = "text";
  assert.ok(sensitiveNode(page, password.backendNodeId, () => "L", memory), "remembered in this document");
  assert.ok(!sensitiveNode(page, password.backendNodeId, () => "L2", memory), "a new document starts again");
});

test("a node the DOM read didn't have is left out, so another document can't be read (ARGUS-25)", () => {
  const button = el("BUTTON");
  const root = el("#document", {}, [button]);
  const dom = indexDom(root, "f");
  const frames = judgeFrames([{ sessionId: null, tree: frame("f", "https://shop.example/"), dom }], policy);
  const tree = [
    ax("1", "RootWebArea", "", root.backendNodeId, ["2", "3"]),
    ax("2", "heading", "Somewhere else", 8888, ["4"]),
    ax("3", "button", "Mine", button.backendNodeId),
    ax("4", "textbox", "Password", 8889, [], "hunter2"),
  ];
  const render = (nodes: AxNode[]) => renderSnapshot({ root: "f", frames, ax: new Map([["f", nodes]]), dom: new Map([[null, dom]]), memory: new Set(), nextRef: () => "e1" }).text;
  assert.equal(render(tree), '- button "Mine" [ref=e1]');
  assert.equal(render([ax("1", "RootWebArea", "", 7777, ["3"]), tree[2]!]), "", "nothing of a tree whose document isn't the one read");
});

test("frames on Threebot or a blocked site are blocked with everything inside them", () => {
  const owners = ["self", "nested", "srcdoc", "dot", "ok", "blank", "gone"].map((id) => el("IFRAME", {}, [], { frameId: id }));
  const dom = indexDom(el("#document", {}, owners), "top");
  const frames = judgeFrames([{ sessionId: null, dom, tree: frame("top", "https://site.example/", [
    frame("self", "http://127.0.0.1:9000/settings", [frame("nested", "https://fine.example/"), frame("srcdoc", "about:srcdoc")]),
    frame("dot", "https://www.bank.example./login"),
    frame("ok", "https://fine.example/"),
    frame("blank", "about:blank"),
  ]) }], policy);
  const blocked = Object.fromEntries([...frames.values()].map((entry) => [entry.id, entry.blocked]));
  assert.deepEqual(blocked, { top: false, self: true, nested: true, srcdoc: true, dot: true, ok: false, blank: false });
  assert.equal(frames.get("gone"), undefined, "a frame nobody described is treated as blocked by the driver");
  assert.equal(judgeFrames([{ sessionId: null, dom, tree: frame("top", "about:blank") }], policy).get("top")!.blocked, true);
  // An out-of-process frame whose parent session wasn't read stays blocked instead of being treated as top-level.
  const orphan = judgeFrames([
    { sessionId: null, dom: indexDom(el("#document"), "top"), tree: frame("top", "https://site.example/") },
    { sessionId: "s-orphan", dom: indexDom(el("#document"), "child"), tree: frame("child", "https://fine.example/") },
  ], policy);
  assert.equal(orphan.get("child")!.blocked, true);
  // Sensitive field names cover passcode, passphrase, snake_case and camelCase pin, without matching unrelated words.
  for (const name of ["passcode", "passphrase", "pin_code", "userPin", "pinCode"]) {
    const input = el("INPUT", { type: "text", name });
    assert.equal(isSensitive(indexDom(el("#document", {}, [input]), "f").get(input.backendNodeId)!), true, name);
  }
  for (const name of ["shipping", "opinion", "spinner"]) {
    const input = el("INPUT", { type: "text", name });
    assert.equal(isSensitive(indexDom(el("#document", {}, [input]), "f").get(input.backendNodeId)!), false, name);
  }
});

test("what a click is for: the nearest control, its form and whether it is a real link", () => {
  const text = el("#text");
  const pay = el("BUTTON", {}, [el("SPAN", {}, [text])]);
  const card = el("INPUT", { autocomplete: "cc-exp" });
  const form = el("FORM", { method: "POST" }, [card, pay]);
  const fake = el("A", { href: "#" });
  const real = el("A", { href: "/notes" });
  const check = el("INPUT", { type: "checkbox", id: "c" });
  const label = el("LABEL", { for: "c" });
  const dom = indexDom(el("#document", {}, [form, fake, real, check, label]), "f");
  const shape = describeTarget(dom, text.backendNodeId, "https://site.example/");
  assert.deepEqual([shape.controlId, shape.submits, shape.form?.method, shape.form?.payment], [pay.backendNodeId, true, "post", true]);
  assert.equal(describeTarget(dom, fake.backendNodeId, "https://site.example/").link, false);
  assert.equal(describeTarget(dom, real.backendNodeId, "https://site.example/").link, true);
  assert.equal(describeTarget(dom, label.backendNodeId, "https://site.example/").controlId, check.backendNodeId);
});
