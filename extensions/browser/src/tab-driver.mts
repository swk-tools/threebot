// The hands: everything done inside a tab. The only user of chrome.debugger (through cdp.mts).
// Each action is checked against the live page, and every frame it reads or touches passes the address policy.
import { MAX_FRAME_BYTES, checkUrl, parseKey, type BrowserAction, type KeyPress, type PageData, type ScreenshotData } from "../../../shared/browser-protocol.mts";
import { createCdp, translate, type Connection, type Dialog } from "./cdp.mts";
import { classifyActivation, classifyKey, type ActionKind, type Target } from "./consequential.mts";
import {
  describeTarget, indexDom, inside, isSensitive, judgeFrames, renderSnapshot, sensitiveNode,
  type AxNode, type Dom, type Frame, type RawFrameTree, type Ref, type Shape,
} from "./page-model.mts";
import { Refusal, type Run } from "./types.mts";

type Point = { x: number; y: number };
type Quad = number[];
type Page = { conn: Connection; root: string; frames: Map<string, Frame>; dom: Map<string | null, Dom> };
/** An element of the page as it is now. */
type Element = { sessionId: string | null; dom: Dom; id: number; frame: Frame };
type TabState = { refs: Map<string, Ref>; memory: Set<string>; typedAt: number; restored?: Promise<void> };
/** What one command has done: once `sent`, a failure can't promise that nothing happened. */
type Command = { sent: boolean; notes: string[]; dialogs: Promise<boolean>[] };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Page text shown to the person: quoted, no control or bidi characters, short. */
const quote = (text: string) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, 80);
const hostOf = (url: string) => URL.parse(url)?.host ?? "";
/** Where a tab's sensitive node keys are kept, so they outlive the worker: identifiers only, never values. */
const memoryKey = (tabId: number) => `memory:${tabId}`;
/** Whether a frame that was judged has since navigated or gone: what was read after judging can't be trusted. */
const moved = (judged: ReadonlyMap<string, Frame>, now: ReadonlyMap<string, Frame>) => [...judged.values()]
  .some((frame) => now.get(frame.id)?.loaderId !== frame.loaderId || now.get(frame.id)?.url !== frame.url);
/** Any blocked frame inside an allowed parent can be slid under the pointer after the last check. */
const sharesProcessWithBlocked = ({ frames }: Page) => [...frames.values()].some((frame) => {
  const parent = frame.parentId ? frames.get(frame.parentId) : undefined;
  return frame.blocked && parent?.blocked === false;
});

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
const NAMED: Record<string, [code: number, key: string, text?: string]> = {
  Enter: [13, "Enter", "\r"], Tab: [9, "Tab"], Escape: [27, "Escape"], Backspace: [8, "Backspace"], Delete: [46, "Delete"], Space: [32, " ", " "],
  ArrowLeft: [37, "ArrowLeft"], ArrowUp: [38, "ArrowUp"], ArrowRight: [39, "ArrowRight"], ArrowDown: [40, "ArrowDown"],
  Home: [36, "Home"], End: [35, "End"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"],
};
const isMac = () => /Mac/i.test(globalThis.navigator?.platform ?? "");
/** Keys that change what a field holds. */
const writes = ({ key, modifiers }: KeyPress) => key === "Space" || key === "Backspace" || key === "Delete"
  || ([...key].length === 1 && !(/^a$/i.test(key) && modifiers.some((name) => name !== "Shift" && name !== "Alt")));

export function createTabDriver({ onCancel }: { onCancel: (tabId: number) => void }) {
  const cdp = createCdp({ onCancel });
  const tabs = new Map<number, TabState>();
  // Refs are never reused, also after the worker restarts: an old one must not name a new element.
  let seq = (Math.floor(Date.now() / 1000) % 1_000_000) * 1000 + Math.floor(Math.random() * 900);

  function state(tabId: number): TabState {
    let found = tabs.get(tabId);
    if (!found) tabs.set(tabId, found = { refs: new Map(), memory: new Set(), typedAt: 0 });
    return found;
  }

  async function remembered(tabId: number): Promise<Set<string>> {
    const tab = state(tabId);
    tab.restored ??= chrome.storage.session.get(memoryKey(tabId)).then((stored) => {
      for (const key of (stored[memoryKey(tabId)] ?? []) as string[]) tab.memory.add(key);
    });
    await tab.restored;
    return tab.memory;
  }

  // ---------- reading the page ----------

  async function framesNow(conn: Connection, run: Run): Promise<Map<string, Frame>> {
    await conn.settled();
    const sessions: Array<{ sessionId: string | null; tree: RawFrameTree; dom: Dom }> = [];
    for (const sessionId of [null, ...conn.sessions.keys()]) {
      try { sessions.push({ sessionId, tree: (await conn.send(sessionId, "Page.getFrameTree")).frameTree, dom: new Map() }); }
      catch (error) { if (sessionId === null) throw error; }
    }
    return judgeFrames(sessions, run.policy());
  }

  async function read(tabId: number, run: Run): Promise<Page> {
    const conn = await cdp.get(tabId);
    await conn.settled();
    const sessions: Array<{ sessionId: string | null; tree: RawFrameTree; dom: Dom }> = [];
    for (const sessionId of [null, ...conn.sessions.keys()]) {
      try {
        const { frameTree } = await conn.send(sessionId, "Page.getFrameTree");
        const { root } = await conn.send(sessionId, "DOM.getDocument", { depth: -1, pierce: true }, 10_000);
        sessions.push({ sessionId, tree: frameTree, dom: indexDom(root, frameTree.frame.id) });
      } catch (error) {
        // A frame that went away while being read stays unknown, and unknown is blocked.
        if (sessionId === null) throw error;
      }
    }
    const frames = judgeFrames(sessions, run.policy());
    const root = sessions[0]!.tree.frame.id;
    if (frames.get(root)!.blocked) throw new Refusal("url_blocked");
    const dom = new Map(sessions.map((session) => [session.sessionId, session.dom]));
    // Remembered before anything can turn a password into plain text.
    const memory = await remembered(tabId);
    const known = memory.size;
    for (const tree of dom.values()) for (const node of tree.values()) if (isSensitive(node)) memory.add(`${node.frameId}:${frames.get(node.frameId)?.loaderId ?? ""}:${node.id}`);
    if (memory.size > known) await chrome.storage.session.set({ [memoryKey(tabId)]: [...memory] });
    return { conn, root, frames, dom };
  }

  const sensitive = (tabId: number, page: Page, element: Element) =>
    !!sensitiveNode(element.dom, element.id, (frameId) => page.frames.get(frameId)?.loaderId ?? "", state(tabId).memory);

  function elementAt(page: Page, sessionId: string | null, id: number): Element {
    const dom = page.dom.get(sessionId);
    const node = dom?.get(id);
    const frame = node && page.frames.get(node.frameId);
    if (!dom || !node || !frame) throw new Refusal("stale_ref");
    if (frame.blocked) throw new Refusal("url_blocked");
    return { sessionId, dom, id, frame };
  }

  function resolve(tabId: number, page: Page, ref: string): Element {
    const found = state(tabId).refs.get(ref);
    const frame = found && page.frames.get(found.frameId);
    if (!found || !frame || frame.loaderId !== found.loaderId) throw new Refusal("stale_ref");
    const element = elementAt(page, frame.sessionId, found.backendNodeId);
    // A line of text stands for the element that holds it.
    const node = element.dom.get(element.id)!;
    return node.name === "#text" && node.parent !== null ? { ...element, id: node.parent } : element;
  }

  async function axName(page: Page, sessionId: string | null, id: number): Promise<string> {
    const { nodes } = await page.conn.send(sessionId, "Accessibility.getPartialAXTree", { backendNodeId: id, fetchRelatives: false }) as { nodes: AxNode[] };
    return String(nodes[0]?.name?.value ?? "").trim();
  }
  async function axValue(page: Page, element: Element): Promise<string> {
    const { nodes } = await page.conn.send(element.sessionId, "Accessibility.getPartialAXTree", { backendNodeId: element.id, fetchRelatives: false }) as { nodes: AxNode[] };
    return String(nodes[0]?.value?.value ?? "");
  }

  // ---------- geometry ----------

  /** How the content of an out-of-process frame sits in its parent's viewport. */
  async function placement(page: Page, sessionId: string) {
    const frame = page.frames.get(page.conn.sessions.get(sessionId)!.frameId);
    const parent = frame?.parentId ? page.frames.get(frame.parentId) : undefined;
    if (!frame || !parent || frame.owner === null) throw new Refusal("stale_ref");
    const { model } = await page.conn.send(parent.sessionId, "DOM.getBoxModel", { backendNodeId: frame.owner });
    const [ax = 0, ay = 0, bx = 0, by = 0, , , dx = 0, dy = 0] = model.border as Quad;
    const ex = { x: (bx - ax) / (model.width || 1), y: (by - ay) / (model.width || 1) };
    const ey = { x: (dx - ax) / (model.height || 1), y: (dy - ay) / (model.height || 1) };
    const origin = { x: model.content[0] as number, y: model.content[1] as number };
    const transformed = Math.abs(ex.x - 1) > 0.01 || Math.abs(ex.y) > 0.01 || Math.abs(ey.y - 1) > 0.01 || Math.abs(ey.x) > 0.01;
    return {
      parentSession: parent.sessionId, owner: frame.owner, transformed,
      toParent: (p: Point): Point => ({ x: origin.x + ex.x * p.x + ey.x * p.y, y: origin.y + ex.y * p.x + ey.y * p.y }),
      toLocal(p: Point): Point {
        const det = ex.x * ey.y - ey.x * ex.y || 1, x = p.x - origin.x, y = p.y - origin.y;
        return { x: (x * ey.y - y * ey.x) / det, y: (y * ex.x - x * ex.y) / det };
      },
    };
  }

  async function toRoot(page: Page, sessionId: string | null, point: Point): Promise<Point> {
    while (sessionId) {
      const at = await placement(page, sessionId);
      point = at.toParent(point);
      sessionId = at.parentSession;
    }
    return point;
  }

  /** The element that would get a pointer event at a point of the top viewport, through frames of any process. */
  async function hitAt(page: Page, point: Point, sessionId: string | null = null): Promise<Element> {
    const { cssVisualViewport: view } = await page.conn.send(sessionId, "Page.getLayoutMetrics");
    const hit = await page.conn.send(sessionId, "DOM.getNodeForLocation", { x: Math.round(point.x + view.pageX), y: Math.round(point.y + view.pageY), includeUserAgentShadowDOM: false })
      .catch((error) => { throw translate(error).code === "extension_iframe_blocked" ? error : new Refusal("obscured"); });
    const node = page.dom.get(sessionId)?.get(hit.backendNodeId);
    if (hit.frameId && page.frames.get(hit.frameId)?.blocked !== false) throw new Refusal("url_blocked");
    if (!node) throw new Refusal("obscured");
    if (node.childFrameId) {
      const child = page.frames.get(node.childFrameId);
      // The click would go through the frame's element into whatever it shows.
      if (!child || child.blocked) throw new Refusal("url_blocked");
      if (child.sessionId !== sessionId && child.sessionId) return hitAt(page, (await placement(page, child.sessionId)).toLocal(point), child.sessionId);
    }
    return elementAt(page, sessionId, node.id);
  }

  async function scrollTo(page: Page, element: Element) {
    const owners: Array<[string | null, number]> = [[element.sessionId, element.id]];
    for (let sessionId = element.sessionId; sessionId;) {
      const at = await placement(page, sessionId);
      owners.unshift([at.parentSession, at.owner]);
      sessionId = at.parentSession;
    }
    for (const [sessionId, id] of owners) await page.conn.send(sessionId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: id });
    // Scrolling an out-of-process frame into view updates Viz's hit-test surface asynchronously on the next frame.
    if (element.sessionId) await sleep(100);
  }

  const isAncestor = (page: Page, hit: Element, target: Element): boolean => {
    if (hit.sessionId === target.sessionId) {
      if (inside(hit.dom, hit.id, target.id)) return true;
      // A label stands for its control.
      let label: number | null = null;
      for (let id: number | null = hit.id; id !== null; id = hit.dom.get(id)?.parent ?? null) if (hit.dom.get(id)?.name === "LABEL") label = id;
      const attrs = target.dom.get(target.id)!.attrs;
      if (label !== null && (inside(hit.dom, target.id, label) || (!!attrs.id && hit.dom.get(label)!.attrs.for === attrs.id && hit.dom.get(label)!.frameId === target.frame.id))) return true;
    }
    // The target may be the frame element itself, or hold the frame that was hit.
    for (let frame: Frame | undefined = hit.frame; frame?.parentId; frame = page.frames.get(frame.parentId)) {
      const parent = page.frames.get(frame.parentId)!;
      if (parent.sessionId === target.sessionId && frame.owner !== null && inside(target.dom, frame.owner, target.id)) return true;
    }
    return false;
  };

  /** Brings an element into view and says where to point and what is there; anything else on top is `obscured`. */
  async function locate(page: Page, target: Element): Promise<{ point: Point; hit: Element }> {
    await scrollTo(page, target);
    const { quads } = await page.conn.send(target.sessionId, "DOM.getContentQuads", { backendNodeId: target.id }) as { quads: Quad[] };
    const quad = quads?.[0];
    if (!quad) throw new Refusal("obscured", "That element has no visible box.");
    const center = { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
    const point = await toRoot(page, target.sessionId, center);
    const hit = await hitAt(page, point);
    if (!isAncestor(page, hit, target)) throw new Refusal("obscured");
    return { point, hit };
  }

  // ---------- what the person is asked about ----------

  const textOf = (dom: Dom, id: number): string => {
    const node = dom.get(id)!;
    if (node.name === "#text") return node.value;
    if (node.name === "SCRIPT" || node.name === "STYLE") return "";
    return node.children.map((child) => textOf(dom, child)).join(" ").replace(/\s+/g, " ").trim().slice(0, 200);
  };

  async function targetOf(page: Page, hit: Element, named: Element): Promise<{ target: Target; shape: Shape; label: string }> {
    const shape = describeTarget(hit.dom, hit.id, hit.frame.url);
    const control = !!shape.control && !shape.editable && hit.dom.get(shape.controlId)!.name !== "SELECT";
    const names: string[] = [];
    for (const [element, id] of [[named, named.id], [hit, hit.id], [hit, shape.controlId]] as const) names.push(await axName(page, element.sessionId, id));
    // A clickable element without a role gets no accessible name from what it says.
    if (control && !["INPUT", "TEXTAREA"].includes(hit.dom.get(shape.controlId)!.name)) names.push(textOf(hit.dom, shape.controlId));
    const submitNames: string[] = [];
    for (const id of shape.form?.submitIds ?? []) submitNames.push(await axName(page, hit.sessionId, id) || textOf(hit.dom, id) || hit.dom.get(id)!.attrs.value || "");
    const form = shape.form ? { method: shape.form.method, payment: shape.form.payment, submitNames } : null;
    return { target: { ...shape, control, names, form }, shape, label: quote(names.find((name) => name.trim()) ?? submitNames[0] ?? "") };
  }

  /** The element with the keyboard focus, or null when nothing has it. Focus in a frame the Bot may not use is refused. */
  async function focused(page: Page): Promise<Element | null> {
    // A frame in another process doesn't show in its parent's tree, so the frames below are searched too. Blocked
    // ones included: a key sent to the page would land there.
    const search = async (frame: Frame): Promise<Element | null> => {
      const { nodes } = await page.conn.send(frame.sessionId, "Accessibility.getFullAXTree", { frameId: frame.id }, 10_000) as { nodes: AxNode[] };
      const found = nodes.filter((node) => node.backendDOMNodeId !== undefined && node.role?.value !== "RootWebArea"
        && node.properties?.some((entry) => entry.name === "focused" && entry.value.value === true)).at(-1);
      if (found) {
        const node = page.dom.get(frame.sessionId)?.get(found.backendDOMNodeId!);
        if (!node) throw new Refusal("stale_ref");
        if (!node.childFrameId) return elementAt(page, frame.sessionId, node.id);
        const child = page.frames.get(node.childFrameId);
        if (!child) throw new Refusal("url_blocked");
        const deeper = await search(child);
        if (child.blocked) throw new Refusal("url_blocked");
        return deeper;
      }
      for (const child of page.frames.values()) {
        if (child.parentId !== frame.id) continue;
        const deeper = await search(child);
        if (deeper) return deeper;
      }
      return null;
    };
    return search(page.frames.get(page.root)!);
  }

  async function focus(page: Page, target: Element) {
    await page.conn.send(target.sessionId, "DOM.focus", { backendNodeId: target.id });
    await confirmFocus(page, target);
  }
  async function confirmFocus(page: Page, target: Element) {
    const now = await focused(page);
    // The page may have moved it: what is typed must not land in another field.
    if (!now || now.sessionId !== target.sessionId || !inside(now.dom, now.id, target.id)) throw new Refusal("obscured", "The focus is not on that element.");
  }

  // ---------- input ----------

  async function mouse(page: Page, command: Command, run: Run, point: Point, target: Element, modifiers = 0) {
    const at = { x: point.x, y: point.y, modifiers };
    await page.conn.send(null, "Input.dispatchMouseEvent", { ...at, type: "mouseMoved" });
    // Hovering may have opened something over it: checked last, with nothing between this and the press.
    if (moved(await framesNow(page.conn, run), page.frames)) throw new Refusal("stale_ref");
    if (!isAncestor(page, await hitAt(page, point), target)) throw new Refusal("obscured");
    run.guard();
    command.sent = true;
    try { await page.conn.send(null, "Input.dispatchMouseEvent", { ...at, type: "mousePressed", button: "left", buttons: 1, clickCount: 1 }); }
    // Always as a pair, so the page is never left with a button held.
    finally { await page.conn.send(null, "Input.dispatchMouseEvent", { ...at, type: "mouseReleased", button: "left", clickCount: 1 }); }
  }

  async function key(page: Page, command: Command, run: Run, sessionId: string | null, press: KeyPress) {
    const modifiers = press.modifiers.map((name) => name === "ControlOrMeta" ? (isMac() ? "Meta" : "Control") : name);
    const bits = modifiers.reduce((all, name) => all | MODIFIER_BITS[name], 0);
    const plain = modifiers.every((name) => name === "Shift");
    const named = NAMED[press.key];
    const char = !named && modifiers.includes("Shift") ? press.key.toUpperCase() : press.key;
    const [vk, value, text] = named ?? [/^[a-z0-9]$/i.test(char) ? char.toUpperCase().charCodeAt(0) : 0, char, char];
    const code = named ? (press.key === "Space" ? "Space" : press.key) : /^[a-z]$/i.test(char) ? `Key${char.toUpperCase()}` : /^\d$/.test(char) ? `Digit${char}` : "";
    const base = { key: value, code, windowsVirtualKeyCode: vk, modifiers: bits };
    const typed = plain ? text : undefined;
    run.guard();
    command.sent = true;
    await page.conn.send(sessionId, "Input.dispatchKeyEvent", {
      ...base, type: typed ? "keyDown" : "rawKeyDown", ...(typed ? { text: typed, unmodifiedText: typed } : {}),
      ...(!plain && /^a$/i.test(press.key) && (bits & 6) ? { commands: ["selectAll"] } : {}),
    });
    await page.conn.send(sessionId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  // ---------- visibility ----------

  /** Input to a tab that isn't on screen is lost, or applied later when it shows: nothing is sent to one. */
  async function assertVisible(tabId: number) {
    let tab = await chrome.tabs.get(tabId);
    if (!tab.active) {
      const all = await chrome.tabs.query({ windowId: tab.windowId });
      // Only where nothing of the person's is in view.
      if (tab.groupId < 0 || all.some((other) => other.groupId !== tab.groupId)) throw new Refusal("tab_hidden");
      tab = await chrome.tabs.update(tabId, { active: true });
    }
    if ((await chrome.windows.get(tab.windowId)).state === "minimized") throw new Refusal("tab_hidden");
    if (!await (await cdp.get(tabId)).visible(500)) throw new Refusal("tab_hidden");
  }

  async function loaded(tabId: number, from?: string) {
    await sleep(150);
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || (tab.status === "complete" && !(from === "about:blank" && tab.url === from))) return;
      await sleep(100);
    }
  }

  async function pageData(tabId: number, run: Run): Promise<PageData> {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    return tab?.url && checkUrl(tab.url, run.policy()).ok ? { url: tab.url, title: tab.title ?? "" } : {};
  }

  // ---------- dialogs ----------

  function answerDialog(command: Command, run: Run, leaving: boolean) {
    return (dialog: Dialog) => {
      const said = JSON.stringify(quote(dialog.message));
      const answer = (async () => {
        // A dialog of a page the Bot may not use is nobody's to accept here.
        if (!checkUrl(dialog.url, run.policy()).ok) return false;
        if (dialog.type === "alert") { command.notes.push(`The page showed an alert: ${said}. It was closed.`); return true; }
        if (dialog.type === "beforeunload") return leaving;
        if (dialog.type === "prompt") { command.notes.push(`The page asked for text: ${said}. It was cancelled.`); return false; }
        // Accepting is acting: the tab may have left the group, or control changed hands, while the person was asked.
        const yes = await run.ask({ type: "dialog", text: quote(dialog.message), host: hostOf(dialog.url) }).then(() => run.guard()).then(() => true, () => false);
        command.notes.push(`The page asked to confirm: ${said}. ${yes ? "The user accepted." : "It was cancelled: the user didn't accept."}`);
        return yes;
      })();
      command.dialogs.push(answer);
      return answer;
    };
  }

  /** Runs one command on a tab, turning any failure after input into `ambiguous_outcome`. */
  async function during<T>(run: Run, command: Command, body: () => Promise<T>): Promise<T> {
    try { return await body(); }
    catch (error) {
      let refusal = translate(error);
      if (command.sent) refusal = new Refusal("ambiguous_outcome", refusal.message);
      // What stopped it may be a change of control that cut the debugger.
      else if (refusal.code === "browser_error") try { run.guard(); } catch (stopped) { refusal = translate(stopped); }
      throw refusal;
    }
  }

  // ---------- actions ----------

  async function navigate(tabId: number, url: string, run: Run, command: Command): Promise<void> {
    run.guard();
    if (!checkUrl(url, run.policy()).ok) throw new Refusal("url_blocked");
    // Attached if it can be, to answer a "leave this page?" dialog; navigating works without it.
    const conn = await cdp.get(tabId).catch(() => null);
    if (conn) conn.onDialog = answerDialog(command, run, true);
    try {
      const from = (await chrome.tabs.get(tabId)).url;
      run.guard();
      command.sent = true;
      await chrome.tabs.update(tabId, { url });
      await loaded(tabId, from);
    } finally {
      if (conn) conn.onDialog = null;
    }
  }

  /** Reads, checks and locates again after the person said yes: the page had all that time to change. */
  async function consented(run: Run, look: () => Promise<{ kind: ActionKind | null; label: string; host: string; same: string; act: () => Promise<void> }>) {
    const first = await look();
    if (!first.kind) return first.act();
    await run.ask({ type: "action", kind: first.kind, label: first.label, host: first.host });
    const again = await look();
    if (again.same !== first.same) throw new Refusal("stale_ref", "The page changed while the user was asked.");
    return again.act();
  }

  async function perform(tabId: number, action: BrowserAction, run: Run, command: Command): Promise<void> {
    if (action.type === "navigate") return navigate(tabId, action.url, run, command);
    const prepare = async () => {
      run.guard();
      await assertVisible(tabId);
      const page = await read(tabId, run);
      // The actions that send pointer or keyboard input.
      if ((action.type === "click" || action.type === "type" || action.type === "press" || action.type === "select") && sharesProcessWithBlocked(page)) throw new Refusal("url_blocked");
      page.conn.onDialog = answerDialog(command, run, false);
      return page;
    };
    const identity = (element: Element, target: Target) => JSON.stringify([element.id, element.frame.loaderId, target.names, target.form]);

    switch (action.type) {
      case "click":
        return consented(run, async () => {
          const page = await prepare();
          const element = resolve(tabId, page, action.ref);
          const { point, hit } = await locate(page, element);
          const { target, label } = await targetOf(page, hit, element);
          return {
            kind: classifyActivation(target), label, host: hostOf(element.frame.url), same: identity(element, target),
            act: () => mouse(page, command, run, point, element),
          };
        });
      case "hover": {
        const page = await prepare();
        const { point } = await locate(page, resolve(tabId, page, action.ref));
        run.guard();
        await page.conn.send(null, "Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
        return;
      }
      case "type": {
        const page = await prepare();
        const element = resolve(tabId, page, action.ref);
        if (sensitive(tabId, page, element)) throw new Refusal("sensitive_field");
        await locate(page, element);
        run.guard();
        await focus(page, element);
        if (action.clear) {
          await key(page, command, run, element.sessionId, { key: "a", modifiers: ["ControlOrMeta"] });
          if (!action.text) await key(page, command, run, element.sessionId, { key: "Delete", modifiers: [] });
        }
        if (!action.text) return;
        await confirmFocus(page, element);
        run.guard();
        command.sent = true;
        await page.conn.send(element.sessionId, "Input.insertText", { text: action.text });
        return;
      }
      case "press": {
        const press = parseKey(action.key);
        if (!press) throw new Refusal("invalid_arguments", "That key isn't available.");
        return consented(run, async () => {
          const page = await prepare();
          if (action.ref) {
            const element = resolve(tabId, page, action.ref);
            await locate(page, element);
            await focus(page, element);
          }
          const element = await focused(page);
          if (element && writes(press) && sensitive(tabId, page, element)) throw new Refusal("sensitive_field");
          const found = element ? await targetOf(page, element, element) : null;
          return {
            kind: classifyKey(press.key, press.modifiers, found?.target ?? null), label: found?.label || quote(action.key),
            host: hostOf(element?.frame.url ?? page.frames.get(page.root)!.url),
            same: element && found ? identity(element, found.target) : "",
            act: () => key(page, command, run, element?.sessionId ?? null, press),
          };
        });
      }
      case "scroll": {
        const page = await prepare();
        let point: Point;
        if (action.ref) ({ point } = await locate(page, resolve(tabId, page, action.ref)));
        else {
          const { cssVisualViewport: view } = await page.conn.send(null, "Page.getLayoutMetrics");
          point = { x: view.clientWidth / 2, y: view.clientHeight / 2 };
          await hitAt(page, point);
        }
        run.guard();
        command.sent = true;
        await page.conn.send(null, "Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x, y: point.y, deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 0 });
        await sleep(300);
        return;
      }
      case "select": return select(tabId, await prepare(), action, run, command);
    }
  }

  async function select(tabId: number, page: Page, action: Extract<BrowserAction, { type: "select" }>, run: Run, command: Command) {
    const element = resolve(tabId, page, action.ref);
    const node = element.dom.get(element.id)!;
    if (node.name !== "SELECT") throw new Refusal("invalid_arguments", "That element isn't a native list.");
    if (sensitive(tabId, page, element)) throw new Refusal("sensitive_field");
    const options: Array<{ id: number; value: string; label: string; disabled: boolean }> = [];
    const collect = (id: number, off: boolean) => {
      const entry = element.dom.get(id)!;
      const disabled = off || "disabled" in entry.attrs;
      if (entry.name !== "OPTION") return entry.children.forEach((child) => collect(child, disabled));
      // Its own text only: Chrome repeats it in a shadow tree of its own.
      const text = entry.children.map((child) => element.dom.get(child)!).filter((child) => child.name === "#text").map((child) => child.value).join("").replace(/\s+/g, " ").trim();
      options.push({ id, value: entry.attrs.value ?? text, label: entry.attrs.label || text, disabled });
    };
    node.children.forEach((child) => collect(child, "disabled" in node.attrs));
    const multiple = "multiple" in node.attrs;
    const wanted = action.values.map((value) => options.find((option) => !option.disabled && (option.value === value || option.label === value)));
    if (!wanted.length || wanted.some((option) => !option) || (!multiple && wanted.length > 1)) throw new Refusal("invalid_arguments", "No such option in that list.");

    if (multiple || Number(node.attrs.size) > 1) {
      for (const [index, option] of wanted.entries()) {
        const item = { ...element, id: option!.id };
        const { point } = await locate(page, item);
        await mouse(page, command, run, point, item, index ? (isMac() ? 4 : 2) : 0);
      }
      for (const option of options) {
        const { nodes } = await page.conn.send(element.sessionId, "Accessibility.getPartialAXTree", { backendNodeId: option.id, fetchRelatives: false }) as { nodes: AxNode[] };
        const selected = !!nodes[0]?.properties?.some((entry) => entry.name === "selected" && entry.value.value === true);
        if (selected !== wanted.includes(option)) throw new Refusal("browser_error", "The list didn't take the selection.");
      }
      return;
    }

    const target = wanted[0]!;
    await locate(page, element);
    run.guard();
    await focus(page, element);
    if (await axValue(page, element) === target.label) return;
    // The list's type-ahead forgets what was typed after a second.
    const tab = state(tabId);
    await sleep(Math.max(0, tab.typedAt + 1100 - Date.now()));
    for (const char of target.label) {
      run.guard();
      command.sent = true;
      await page.conn.send(element.sessionId, "Input.dispatchKeyEvent", { type: "char", text: char });
    }
    tab.typedAt = Date.now();
    let now = await axValue(page, element);
    // On macOS arrows open the system's popup instead of changing the value.
    if (now !== target.label && !isMac()) {
      const enabled = options.filter((option) => !option.disabled);
      const from = enabled.findIndex((option) => option.label === now), to = enabled.indexOf(target);
      for (let i = from; from >= 0 && i !== to; i += i < to ? 1 : -1) await key(page, command, run, element.sessionId, { key: i < to ? "ArrowDown" : "ArrowUp", modifiers: [] });
      now = await axValue(page, element);
    }
    if (now !== target.label) throw new Refusal("browser_error", "The list didn't take that option.");
  }

  // ---------- screenshot ----------

  type Box = { x: number; y: number; width: number; height: number };
  async function boxOf(page: Page, sessionId: string | null, id: number): Promise<Box | null> {
    let quad: Quad;
    try { quad = (await page.conn.send(sessionId, "DOM.getBoxModel", { backendNodeId: id })).model.border; }
    catch (error) {
      // Not rendered, so not in the picture. Anything else fails the screenshot.
      if (translate(error).code === "stale_ref") return null;
      throw error;
    }
    const points: Point[] = [];
    for (let i = 0; i < 8; i += 2) points.push(await toRoot(page, sessionId, { x: quad[i]!, y: quad[i + 1]! }));
    const xs = points.map((point) => point.x), ys = points.map((point) => point.y);
    return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  }

  /** What must be painted over: sensitive fields and whole frames the Bot may not see. */
  async function covered(tabId: number, run: Run): Promise<{ page: Page; boxes: Box[] }> {
    const page = await read(tabId, run);
    const boxes: Box[] = [];
    const add = async (sessionId: string | null, id: number) => {
      // A transformed frame can't be mapped field by field with confidence: paint all of it.
      for (let at = sessionId; at;) {
        const place = await placement(page, at);
        if (place.transformed) return add(place.parentSession, place.owner);
        at = place.parentSession;
      }
      const box = await boxOf(page, sessionId, id);
      if (box) boxes.push(box);
    };
    // A blocked frame with no element to paint over: no picture can be called safe.
    for (const frame of page.frames.values()) {
      if (frame.blocked && frame.owner === null && page.frames.get(frame.parentId ?? "")?.blocked === false) throw new Refusal("browser_error", "Part of the page can't be hidden.");
    }
    for (const [sessionId, dom] of page.dom) {
      for (const node of dom.values()) {
        const frame = page.frames.get(node.frameId);
        if (!frame || frame.blocked) continue;
        const blocked = !!node.childFrameId && page.frames.get(node.childFrameId)?.blocked !== false;
        const element = { sessionId, dom, id: node.id, frame };
        if (blocked || (node.name !== "#text" && sensitive(tabId, page, element))) await add(sessionId, node.id);
      }
    }
    return { page, boxes };
  }

  async function encode(canvas: OffscreenCanvas, quality: number): Promise<string> {
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  async function capture(tabId: number, run: Run): Promise<ScreenshotData> {
    run.guard();
    await assertVisible(tabId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await covered(tabId, run);
      const metrics = await before.page.conn.send(null, "Page.getLayoutMetrics");
      run.guard();
      const { data } = await before.page.conn.send(null, "Page.captureScreenshot", { format: "png" }, 8000);
      const after = await covered(tabId, run);
      // Something moved or navigated while the picture was taken: it and the boxes can't be trusted.
      if (moved(before.page.frames, after.page.frames) || moved(after.page.frames, before.page.frames)
        || JSON.stringify(before.boxes) !== JSON.stringify(after.boxes)) continue;
      // Decoded by hand: the content security policy doesn't let the worker fetch a data: address.
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: "image/png" }));
      const pixels = metrics.contentSize.width / metrics.cssContentSize.width;
      const paint = (width: number) => {
        const scale = Math.min(1, width / bitmap.width);
        const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
        const context = canvas.getContext("2d")!;
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        context.fillStyle = "#000";
        for (const box of before.boxes) context.fillRect(Math.floor(box.x * pixels * scale) - 2, Math.floor(box.y * pixels * scale) - 2, Math.ceil(box.width * pixels * scale) + 4, Math.ceil(box.height * pixels * scale) + 4);
        return canvas;
      };
      // Room is left in the frame for the rest of the result.
      const limit = MAX_FRAME_BYTES * 3 / 4;
      let base64 = await encode(paint(1280), 0.75);
      if (base64.length > limit) base64 = await encode(paint(1280), 0.5);
      if (base64.length > limit) base64 = await encode(paint(640), 0.5);
      return { mimeType: "image/jpeg", base64 };
    }
    throw new Refusal("browser_error", "The page keeps moving; no safe picture could be taken.");
  }

  return {
    async snapshot(tabId: number, run: Run): Promise<PageData & { text: string }> {
      return during(run, { sent: false, notes: [], dialogs: [] }, async () => {
        // A frame may navigate between being judged and being read, so the frames are asked for again afterwards.
        for (let attempt = 0; attempt < 2; attempt++) {
          run.guard();
          const page = await read(tabId, run);
          const ax = new Map<string, AxNode[]>();
          for (const frame of page.frames.values()) {
            if (frame.blocked) continue;
            const found = await page.conn.send(frame.sessionId, "Accessibility.getFullAXTree", { frameId: frame.id }, 10_000)
              .catch((error) => { if (frame.id === page.root) throw error; return null; });
            if (found) ax.set(frame.id, found.nodes);
          }
          if (moved(page.frames, await framesNow(page.conn, run))) continue;
          run.guard();
          const tab = state(tabId);
          const { text, refs } = renderSnapshot({ root: page.root, frames: page.frames, ax, dom: page.dom, memory: tab.memory, nextRef: () => `e${++seq}` });
          tab.refs = refs;
          return { ...await pageData(tabId, run), text };
        }
        throw new Refusal("browser_error", "The page keeps navigating; it couldn't be read.");
      });
    },
    async act(tabId: number, action: BrowserAction, run: Run): Promise<PageData> {
      const command: Command = { sent: false, notes: [], dialogs: [] };
      return during(run, command, async () => {
        const conn = await cdp.get(tabId).catch((error) => { if (action.type === "navigate") return null; throw error; });
        try {
          await perform(tabId, action, run, command);
          if (action.type !== "navigate") await loaded(tabId);
          for (let done = 0; done < command.dialogs.length; done++) await command.dialogs[done];
        } finally {
          if (conn) conn.onDialog = null;
        }
        const data = await pageData(tabId, run);
        return command.notes.length ? { ...data, text: command.notes.join("\n") } : data;
      });
    },
    screenshot: (tabId: number, run: Run) => during(run, { sent: false, notes: [], dialogs: [] }, () => capture(tabId, run)),
    /** Lets go of the debugger. What was sensitive stays remembered for the tab. */
    async release(tabId: number) {
      const tab = tabs.get(tabId);
      if (tab) tab.refs = new Map();
      await cdp.release(tabId);
    },
    forget(tabId: number) {
      tabs.delete(tabId);
      void chrome.storage.session.remove(memoryKey(tabId));
      void cdp.release(tabId);
    },
  };
}
export type TabDriver = ReturnType<typeof createTabDriver>;
