// The service worker's side of the panel: who is looking, what they see and where a question shows. The side panel
// when one is open; a small window with the same page while none is. It decides nothing: requests go to the caller.
import type { AskedQuestion, PairError, PanelMessage, PanelRequest, PanelState } from "./types.mts";

export type PanelHostDeps = {
  state(): Promise<PanelState>;
  handle(request: PanelRequest): Promise<void>;
  pair(address: string, code: string): Promise<{ ok: true } | { ok: false; error: PairError }>;
  redeemEmbedToken?(token: string): Promise<{ ok: boolean; error?: string }>;
  shareTab?(request: Extract<PanelRequest, { type: "shareTab" }>): Promise<{ ok: boolean; leaseId?: string; origin?: string; error?: string }>;
  question(): AskedQuestion | null;
  /** The person closed the window that was asking. */
  dismiss(id: string): void;
};

const PUSH_DELAY_MS = 50;
/** The window that only asks. A panel is any other connection. */
export const POPUP_HASH = "#popup";

export function createPanelHost(deps: PanelHostDeps) {
  const ports = new Map<chrome.runtime.Port, { popup: boolean }>();
  let popup: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const post = (port: chrome.runtime.Port, message: PanelMessage) => {
    try { port.postMessage(message); } catch { ports.delete(port); }
  };

  /** One at a time, so an older read never lands on top of a newer one. */
  function push() {
    queue = queue.then(async () => {
      const state = await deps.state();
      const text = state.question ? "!" : state.groups.length ? String(state.groups.length) : "";
      await chrome.action.setBadgeText({ text });
      for (const port of ports.keys()) post(port, { type: "state", state });
    }).catch((error) => console.warn("panel update failed", (error as Error).message));
  }

  function changed() {
    clearTimeout(timer);
    timer = setTimeout(push, PUSH_DELAY_MS);
  }

  /** Opens or closes the question window to match what there is to ask and who is looking. */
  let placing: Promise<void> = Promise.resolve();
  function place() {
    placing = placing.then(async () => {
      const wanted = !!deps.question() && ![...ports.values()].some((port) => !port.popup);
      if (wanted && popup === null) {
        const url = chrome.runtime.getURL(`panel.html${POPUP_HASH}`);
        popup = (await chrome.windows.create({ url, type: "popup", width: 400, height: 480, focused: true })).id ?? null;
      } else if (!wanted && popup !== null) {
        const closing = popup;
        popup = null;
        await chrome.windows.remove(closing).catch(() => {});
      }
    }).catch((error) => console.warn("question window failed", (error as Error).message));
  }

  chrome.windows.onRemoved.addListener((windowId) => {
    if (windowId !== popup) return;
    popup = null;
    // Closed by the person, not by us: that is a no.
    const question = deps.question();
    if (question && ![...ports.values()].some((port) => !port.popup)) deps.dismiss(question.id);
  });

  chrome.runtime.onConnect.addListener((port) => {
    const page = chrome.runtime.getURL("panel.html");
    // Answers to questions come through here: only this extension's own panel may send them.
    if (port.name !== "panel" || port.sender?.id !== chrome.runtime.id || !port.sender.url?.startsWith(page)) return port.disconnect();
    ports.set(port, { popup: port.sender.url.endsWith(POPUP_HASH) });
    port.onDisconnect.addListener(() => {
      ports.delete(port);
      place();
    });
    port.onMessage.addListener((message) => {
      const request = message as PanelRequest;
      if (request.type === "pair") {
        void deps.pair(String(request.address), String(request.code)).then((result) => {
          if (ports.has(port)) post(port, { type: "pairResult", result });
          changed();
        });
        return;
      }
      if (request.type === "redeemEmbedToken" && deps.redeemEmbedToken) {
        void deps.redeemEmbedToken(String(request.token)).then((result) => {
          if (ports.has(port)) post(port, { type: "embedTokenResult", result });
          changed();
        });
        return;
      }
      if (request.type === "shareTab" && deps.shareTab) {
        void deps.shareTab(request).then((result) => {
          if (ports.has(port)) post(port, { type: "shareResult", id: request.id, ...result });
          changed();
        });
        return;
      }
      void deps.handle(request).catch((error) => console.warn("panel request failed", (error as Error).message)).then(changed);
    });
    place();
    push();
  });

  return {
    changed,
    /** Where `questions` shows: whatever is looking, at once. */
    surface(_question: AskedQuestion | null) {
      place();
      push();
    },
  };
}
