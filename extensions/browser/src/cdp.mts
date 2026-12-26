// The debugger connection to a tab, over a closed list of CDP methods: no Runtime, nothing that runs script or reads
// cookies or storage. Private to tab-driver.
import { Refusal } from "./types.mts";

export const CDP_METHODS = [
  "Accessibility.getFullAXTree", "Accessibility.getPartialAXTree",
  "DOM.focus", "DOM.getBoxModel", "DOM.getContentQuads", "DOM.getDocument",
  "DOM.getNodeForLocation", "DOM.scrollIntoViewIfNeeded",
  "Input.dispatchKeyEvent", "Input.dispatchMouseEvent", "Input.insertText",
  "Page.captureScreenshot", "Page.enable", "Page.getFrameTree", "Page.getLayoutMetrics", "Page.handleJavaScriptDialog",
  "Page.screencastFrameAck", "Page.startScreencast", "Page.stopScreencast",
  "Target.setAutoAttach",
] as const;
export type CdpMethod = (typeof CDP_METHODS)[number];
const ALLOWED: ReadonlySet<string> = new Set(CDP_METHODS);

export type Dialog = { type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; url: string };
export type Connection = {
  tabId: number;
  /** Sessions of the out-of-process iframes, by session id, with the frame each one is. */
  sessions: Map<string, { frameId: string; parent: string | null }>;
  send<T = any>(sessionId: string | null, method: CdpMethod, params?: object, ms?: number): Promise<T>;
  /** Once every iframe session found so far is set up. */
  settled(): Promise<void>;
  /** Resolves with whether the tab is on screen, or false when Chrome doesn't say in time. */
  visible(ms: number): Promise<boolean>;
  /** Answers the page's dialogs; null cancels them. */
  onDialog: ((dialog: Dialog) => Promise<boolean>) | null;
};

export function translate(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  const message = String((error as Error)?.message ?? error);
  if (message.includes("chrome-extension:// URL of different extension")) return new Refusal("extension_iframe_blocked");
  if (/No node with given id|Could not find node|does not belong to the document|No node found|Node is not an Element|does not have a layout object|Could not compute (box model|content quads)/i.test(message)) return new Refusal("stale_ref");
  return new Refusal("browser_error", message.slice(0, 300));
}

export function createCdp({ onCancel, idleMs = 5 * 60_000 }: {
  /** The person dismissed Chrome's debugging bar. */
  onCancel: (tabId: number) => void;
  idleMs?: number;
}) {
  type Internal = Connection & { dialogs: number; pending: Set<Promise<unknown>>; seen: ((visible: boolean) => void) | null; idle: ReturnType<typeof setTimeout> | undefined; busy: number };
  const tabs = new Map<number, Promise<Internal>>();
  const live = new Map<number, Internal>();

  async function raw(tab: Internal, sessionId: string | null, method: CdpMethod, params: object, ms: number): Promise<any> {
    if (!ALLOWED.has(method)) throw new Refusal("browser_error", `${method} is not allowed.`);
    const target = sessionId ? { tabId: tab.tabId, sessionId } : { tabId: tab.tabId };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      // Input that opened a dialog stays pending until the dialog is answered.
      const arm = () => { timer = setTimeout(() => tab.dialogs ? arm() : reject(new Refusal("browser_error", `${method} timed out.`)), ms); };
      arm();
    });
    try { return await Promise.race([chrome.debugger.sendCommand(target, method, params), timeout]); }
    catch (error) { throw translate(error); }
    finally { clearTimeout(timer); }
  }

  async function setUp(tab: Internal, sessionId: string | null) {
    await raw(tab, sessionId, "Page.enable", {}, 5000);
    await raw(tab, sessionId, "Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, 5000);
  }

  async function connect(tabId: number): Promise<Internal> {
    try { await chrome.debugger.attach({ tabId }, "1.3"); }
    catch (error) {
      // A service worker that restarted may find its own attachment still there.
      if (!String((error as Error).message).includes("Another debugger is already attached")) throw translate(error);
      await chrome.debugger.detach({ tabId }).catch(() => {});
      await chrome.debugger.attach({ tabId }, "1.3").catch((again) => { throw translate(again); });
    }
    const tab: Internal = {
      tabId, sessions: new Map(), dialogs: 0, pending: new Set(), seen: null, idle: undefined, busy: 0, onDialog: null,
      send(sessionId, method, params = {}, ms = 5000) {
        tab.busy++;
        clearTimeout(tab.idle);
        return raw(tab, sessionId, method, params, ms).finally(() => {
          if (--tab.busy === 0 && live.get(tabId) === tab) tab.idle = setTimeout(() => void release(tabId), idleMs);
        });
      },
      async settled() {
        while (tab.pending.size) await Promise.all(tab.pending);
      },
      async visible(ms) {
        const seen = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), ms);
          tab.seen = (visible) => { clearTimeout(timer); resolve(visible); };
        });
        await tab.send(null, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 });
        try { return await seen; }
        finally { tab.seen = null; await tab.send(null, "Page.stopScreencast").catch(() => {}); }
      },
    };
    live.set(tabId, tab);
    try { await setUp(tab, null); }
    catch (error) { await release(tabId); throw error; }
    return tab;
  }

  function get(tabId: number): Promise<Connection> {
    let tab = tabs.get(tabId);
    if (!tab) {
      tabs.set(tabId, tab = connect(tabId));
      tab.catch(() => tabs.delete(tabId));
    }
    return tab;
  }

  function forget(tabId: number) {
    clearTimeout(live.get(tabId)?.idle);
    live.delete(tabId);
    tabs.delete(tabId);
  }

  async function release(tabId: number) {
    if (!tabs.has(tabId) && !live.has(tabId)) return;
    forget(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  chrome.debugger.onEvent.addListener((source, method, params: any) => {
    const tab = live.get(source.tabId!);
    if (!tab) return;
    const sessionId = source.sessionId ?? null;
    if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") {
      tab.sessions.set(params.sessionId, { frameId: params.targetInfo.targetId, parent: sessionId });
      const setting = setUp(tab, params.sessionId).catch(() => {});
      tab.pending.add(setting);
      void setting.finally(() => tab.pending.delete(setting));
    } else if (method === "Target.detachedFromTarget") tab.sessions.delete(params.sessionId);
    else if (method === "Page.screencastVisibilityChanged") tab.seen?.(params.visible);
    else if (method === "Page.screencastFrame") void raw(tab, sessionId, "Page.screencastFrameAck", { sessionId: params.sessionId }, 5000).catch(() => {});
    else if (method === "Page.javascriptDialogOpening") {
      tab.dialogs++;
      const dialog: Dialog = { type: params.type, message: String(params.message ?? ""), url: String(params.url ?? "") };
      void Promise.resolve(tab.onDialog?.(dialog) ?? false).catch(() => false)
        .then((accept) => raw(tab, sessionId, "Page.handleJavaScriptDialog", { accept }, 5000)).catch(() => {})
        .finally(() => { tab.dialogs--; });
    }
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined) return;
    forget(source.tabId);
    // `target_closed` also comes when another extension's iframe cuts the debugger off a tab that is still there.
    if (reason === "canceled_by_user") onCancel(source.tabId);
  });

  return { get, release };
}
export type Cdp = ReturnType<typeof createCdp>;
