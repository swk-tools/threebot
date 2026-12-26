// Pure: turns the DOM and accessibility trees of a page's frames into what a Bot reads, and says what is sensitive,
// which frames the Bot may not use and what an element is for.
import { checkUrl, type UrlPolicy } from "../../../shared/browser-protocol.mts";
import type { Target } from "./consequential.mts";

export const MAX_TEXT_CHARS = 40_000;

export type RawDomNode = {
  backendNodeId: number; nodeName: string; nodeType?: number; nodeValue?: string; attributes?: string[]; frameId?: string;
  children?: RawDomNode[]; shadowRoots?: RawDomNode[]; pseudoElements?: RawDomNode[]; contentDocument?: RawDomNode;
};
export type DomNode = {
  id: number; name: string; value: string; attrs: Record<string, string>; parent: number | null; children: number[];
  /** The frame this node is in. */
  frameId: string;
  /** For a frame owner element, the frame it shows. */
  childFrameId: string | null;
};
export type Dom = Map<number, DomNode>;

const FRAME_OWNERS = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED"]);

/** One renderer's tree, from `DOM.getDocument({depth: -1, pierce: true})`, shadow roots and same-process frames included. */
export function indexDom(root: RawDomNode, frameId: string): Dom {
  const dom: Dom = new Map();
  const walk = (raw: RawDomNode, parent: number | null, frame: string) => {
    const attrs: Record<string, string> = {};
    for (let i = 0; i + 1 < (raw.attributes?.length ?? 0); i += 2) attrs[raw.attributes![i]!] = raw.attributes![i + 1]!;
    const owner = FRAME_OWNERS.has(raw.nodeName) && !!raw.frameId;
    const node: DomNode = { id: raw.backendNodeId, name: raw.nodeName, value: raw.nodeValue ?? "", attrs, parent, children: [], frameId: frame, childFrameId: owner ? raw.frameId! : null };
    dom.set(node.id, node);
    for (const child of [...raw.children ?? [], ...raw.shadowRoots ?? [], ...raw.pseudoElements ?? []]) { node.children.push(child.backendNodeId); walk(child, node.id, frame); }
    if (raw.contentDocument) { node.children.push(raw.contentDocument.backendNodeId); walk(raw.contentDocument, node.id, raw.frameId ?? frame); }
  };
  walk(root, null, frameId);
  return dom;
}

export function* ancestors(dom: Dom, id: number): Generator<DomNode> {
  for (let node = dom.get(id); node; node = node.parent === null ? undefined : dom.get(node.parent)) yield node;
}
export const inside = (dom: Dom, id: number, ancestor: number): boolean => {
  for (const node of ancestors(dom, id)) if (node.id === ancestor) return true;
  return false;
};

// ---------- sensitive fields ----------

const SENSITIVE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|current-password|new-password|one-time-code)(\s|$)/i;
const SENSITIVE_NAME = /passw|passwd|passcode|passphrase|pwd|secret|token|cvv|cvc|card.?num|iban|\bssn\b|otp|(?:^|[\s_-])pin(?:$|[\s_-])/i;
const SENSITIVE_CAMEL_PIN = /(?:^|[a-z])Pin(?:$|[\sA-Z0-9_-])|(?:^|\s)pin[A-Z0-9]/;
const isEditableHost = (node: DomNode) => "contenteditable" in node.attrs && node.attrs.contenteditable !== "false";

export function isSensitive(node: DomNode): boolean {
  if (node.name !== "INPUT" && node.name !== "TEXTAREA" && node.name !== "SELECT" && !isEditableHost(node)) return false;
  const { type = "", autocomplete = "", name = "", id = "" } = node.attrs;
  const field = `${name} ${id}`;
  return type.toLowerCase() === "password" || SENSITIVE_AUTOCOMPLETE.test(autocomplete) || SENSITIVE_NAME.test(field) || SENSITIVE_CAMEL_PIN.test(field);
}

/**
 * Whether a node is in a sensitive field, now or ever in this document: a "show" button turns a password into text,
 * and it stays protected. `memory` is the tab's, kept between commands.
 */
export function sensitiveNode(dom: Dom, id: number, loaderId: (frameId: string) => string, memory: Set<string>): DomNode | null {
  for (const node of ancestors(dom, id)) {
    const key = `${node.frameId}:${loaderId(node.frameId)}:${node.id}`;
    if (memory.has(key) || isSensitive(node)) {
      memory.add(key);
      return node;
    }
  }
  return null;
}

// ---------- frames ----------

export type RawFrameTree = { frame: { id: string; loaderId: string; url: string; urlFragment?: string; parentId?: string }; childFrames?: RawFrameTree[] };
export type Frame = {
  id: string; loaderId: string; url: string; sessionId: string | null; parentId: string | null;
  /** The element that shows it, in its parent's renderer. */
  owner: number | null;
  blocked: boolean;
};

/**
 * Every frame with its verdict. A frame on Threebot or a blocked site is blocked with all it contains; one with no
 * address of its own (about:blank, srcdoc, blob:, data:) takes its parent's verdict.
 */
export function judgeFrames(sessions: ReadonlyArray<{ sessionId: string | null; tree: RawFrameTree; dom: Dom }>, policy: UrlPolicy): Map<string, Frame> {
  const frames = new Map<string, Frame>();
  for (const { sessionId, tree } of sessions) {
    const walk = ({ frame, childFrames }: RawFrameTree, parentId: string | null) => {
      frames.set(frame.id, { id: frame.id, loaderId: frame.loaderId, url: frame.url + (frame.urlFragment ?? ""), sessionId, parentId: parentId ?? frame.parentId ?? null, owner: null, blocked: true });
      for (const child of childFrames ?? []) walk(child, frame.id);
    };
    walk(tree, null);
  }
  for (const { dom } of sessions) {
    for (const node of dom.values()) {
      const frame = node.childFrameId ? frames.get(node.childFrameId) : undefined;
      if (!frame) continue;
      frame.owner = node.id;
      // The frame tree already says, except for the root of an out-of-process frame.
      frame.parentId ??= node.frameId;
    }
  }
  const rootId = sessions.find((session) => session.sessionId === null)?.tree.frame.id ?? null;
  const judged = new Set<string>();
  const judge = (frame: Frame): boolean => {
    if (judged.has(frame.id)) return frame.blocked;
    judged.add(frame.id);
    // An out-of-process frame whose parent session wasn't read can't be vouched for as top-level.
    if (frame.sessionId !== null && frame.parentId === null && frame.id !== rootId) return frame.blocked;
    const parent = frame.parentId ? frames.get(frame.parentId) : undefined;
    const inherits = !!frame.parentId && (frame.url === "" || /^(about:|blob:|data:)/i.test(frame.url));
    // A child whose parent is unknown can't be vouched for.
    if (frame.parentId && !parent) return frame.blocked;
    return frame.blocked = (parent ? judge(parent) : false) || (!inherits && !checkUrl(frame.url, policy).ok);
  };
  for (const frame of frames.values()) judge(frame);
  return frames;
}

// ---------- snapshot ----------

export type AxValue = { value?: unknown };
export type AxNode = {
  nodeId: string; ignored?: boolean; role?: AxValue; name?: AxValue; value?: AxValue; childIds?: string[]; backendDOMNodeId?: number;
  properties?: Array<{ name: string; value: AxValue }>;
};
export type Ref = { frameId: string; loaderId: string; backendNodeId: number; role: string; name: string };

const KEEP_UNNAMED = new Set(["textbox", "searchbox", "combobox", "checkbox", "radio", "button", "Iframe", "listbox", "slider", "spinbutton", "link", "switch"]);
const STATES = ["disabled", "checked", "expanded", "selected", "focused"] as const;
// Names and values come from the page: no line breaks or bidi marks that could forge lines of the snapshot.
const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, max);

export function renderSnapshot(input: {
  root: string;
  frames: ReadonlyMap<string, Frame>;
  /** Accessibility tree of each frame that isn't blocked. */
  ax: ReadonlyMap<string, AxNode[]>;
  /** DOM of each session. */
  dom: ReadonlyMap<string | null, Dom>;
  memory: Set<string>;
  nextRef: () => string;
}): { text: string; refs: Map<string, Ref> } {
  const { frames, memory } = input;
  const refs = new Map<string, Ref>();
  const lines: string[] = [];
  const secrets = new Set<string>();
  const done = new Set<string>();
  const loaderId = (frameId: string) => frames.get(frameId)?.loaderId ?? "";

  function emitFrame(frameId: string, depth: number) {
    if (done.has(frameId)) return;
    done.add(frameId);
    const frame = frames.get(frameId);
    const nodes = input.ax.get(frameId);
    if (!frame || !nodes) return;
    const dom = input.dom.get(frame.sessionId)!;
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const secretsUnder = (node: AxNode) => {
      for (const value of [node.value?.value, node.name?.value]) if (typeof value === "string" && value.trim().length >= 3) secrets.add(clean(value, 2000));
      for (const id of node.childIds ?? []) { const child = byId.get(id); if (child) secretsUnder(child); }
    };
    const visit = (node: AxNode, at: number) => {
      const role = clean(node.role?.value, 40);
      const name = clean(node.name?.value, 160);
      const element = node.backendDOMNodeId === undefined ? undefined : dom.get(node.backendDOMNodeId);
      const field = element ? sensitiveNode(dom, element.id, loaderId, memory) : null;
      const child = element?.childFrameId;
      let next = at;
      if (!node.ignored && element && role !== "InlineTextBox" && role !== "RootWebArea" && (name || KEEP_UNNAMED.has(role) || field || child)) {
        const states = STATES.filter((state) => node.properties?.some((entry) => entry.name === state && entry.value.value !== false && entry.value.value !== "false"));
        if (child && frames.get(child)?.blocked !== false) {
          lines.push(`${"  ".repeat(at)}- iframe [blocked]`);
          return;
        }
        const ref = input.nextRef();
        refs.set(ref, { frameId, loaderId: frame.loaderId, backendNodeId: element.id, role, name });
        const value = node.value?.value;
        const tail = field ? " [protected]" : value !== undefined && value !== "" ? `: ${clean(value, 500)}` : "";
        lines.push(`${"  ".repeat(at)}- ${role}${name ? ` "${name}"` : ""} [ref=${ref}]${states.map((state) => ` [${state}]`).join("")}${tail}`);
        next = at + 1;
      }
      // A sensitive field's text children repeat its value: never go down.
      if (field) return secretsUnder({ ...node, name: element === field ? {} : node.name });
      if (element?.attrs.value !== undefined && isSensitive(element)) secrets.add(element.attrs.value);
      if (child) {
        if (frames.get(child)?.blocked === false) emitFrame(child, next);
        return;
      }
      for (const id of node.childIds ?? []) { const found = byId.get(id); if (found) visit(found, next); }
    };
    // The tree is read after the DOM: nodes the DOM didn't have may be another document's, so they are left out, and
    // a tree of another document altogether is left whole.
    const top = nodes[0];
    if (top && (top.backendDOMNodeId === undefined || dom.has(top.backendDOMNodeId))) visit(top, depth);
  }
  emitFrame(input.root, 0);

  for (const dom of input.dom.values()) {
    for (const node of dom.values()) if (node.attrs.value && sensitiveNode(dom, node.id, loaderId, memory)) secrets.add(node.attrs.value);
  }
  let text = lines.join("\n");
  // Names computed from content (a label, a cell) can repeat the value of a field inside them.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) if (secret.length >= 3) text = text.split(secret).join("[protected]");
  if (text.length > MAX_TEXT_CHARS) {
    const note = "\n[cut: the page is longer]";
    text = text.slice(0, MAX_TEXT_CHARS - note.length) + note;
  }
  return { text, refs };
}

// ---------- what an element is for ----------

const CONTROL_ROLES = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "checkbox", "radio", "switch", "option"]);
const TEXT_INPUTS = new Set(["", "text", "search", "email", "url", "tel", "password", "number", "date", "datetime-local", "month", "time", "week"]);
const inputType = (node: DomNode) => (node.attrs.type ?? "").toLowerCase();

function isControl(node: DomNode): boolean {
  return ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"].includes(node.name) || (node.name === "A" && "href" in node.attrs)
    || CONTROL_ROLES.has(node.attrs.role ?? "") || "onclick" in node.attrs || isEditableHost(node);
}
const isSubmitter = (node: DomNode) => node.name === "BUTTON" ? !["button", "reset"].includes(inputType(node))
  : node.name === "INPUT" && ["submit", "image"].includes(inputType(node));

/** Everything about a target except its accessible names, which only the live accessibility tree has. */
export type Shape = Omit<Target, "names" | "form"> & {
  /** The nearest control, or the node itself. */
  control: boolean; controlId: number;
  form: { method: "get" | "post"; payment: boolean; submitIds: number[] } | null;
};

export function describeTarget(dom: Dom, id: number, frameUrl: string): Shape {
  const chain = [...ancestors(dom, id)].filter((node) => node.frameId === dom.get(id)!.frameId);
  let control = chain.find(isControl);
  const label = chain.find((node) => node.name === "LABEL");
  // A click on a label is a click on its control.
  if (!control && label) {
    control = label.attrs.for ? [...dom.values()].find((node) => node.frameId === label.frameId && node.attrs.id === label.attrs.for)
      : [...dom.values()].find((node) => isControl(node) && inside(dom, node.id, label.id));
  }
  const node = control ?? dom.get(id)!;
  const textInput = node.name === "INPUT" && TEXT_INPUTS.has(inputType(node));
  const editable = textInput || node.name === "TEXTAREA" || chain.some(isEditableHost);
  const multiline = node.name === "TEXTAREA" || chain.some(isEditableHost);
  const search = (node.name === "INPUT" && inputType(node) === "search")
    || chain.some((entry) => entry.name === "SEARCH" || ["search", "searchbox", "combobox"].includes(entry.attrs.role ?? ""));
  const href = node.name === "A" ? node.attrs.href : undefined;
  const link = !!href && !href.startsWith("#") && /^https?:$/.test(URL.parse(href, frameUrl)?.protocol ?? "");

  const owner = node.attrs.form
    ? [...dom.values()].find((entry) => entry.name === "FORM" && entry.frameId === node.frameId && entry.attrs.id === node.attrs.form)
    : [...ancestors(dom, node.id)].find((entry) => entry.name === "FORM" && entry.frameId === node.frameId);
  let form: Shape["form"] = null;
  const submits = !!owner && (isSubmitter(node) || textInput);
  if (owner) {
    const fields = [...dom.values()].filter((entry) => entry.frameId === owner.frameId
      && (entry.attrs.form ? entry.attrs.form === owner.attrs.id : inside(dom, entry.id, owner.id)));
    const method = (isSubmitter(node) && node.attrs.formmethod) || owner.attrs.method || "get";
    form = {
      method: method.toLowerCase() === "post" ? "post" : "get",
      payment: fields.some((entry) => /(^|\s)cc-/i.test(entry.attrs.autocomplete ?? "") || /card.?num|cvv|cvc/i.test(`${entry.attrs.name ?? ""} ${entry.attrs.id ?? ""}`)),
      submitIds: fields.filter(isSubmitter).slice(0, 5).map((entry) => entry.id),
    };
  }
  return { control: !!control, controlId: node.id, link, editable, multiline, search, submits, form };
}
