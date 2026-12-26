// The socket to Threebot: pairing, retries and the current address policy. Knows no tabs.
import {
  BROWSER_PROTOCOL, BROWSER_WS_PATH, CLIENT_PING_MS, CLOSE, SOCKET_SILENCE_MS, fromWirePolicy,
  type ClientFrame, type LeaseSnapshot, type ServerFrame, type UrlPolicy,
} from "../../../shared/browser-protocol.mts";
import type { LocalState } from "./types.mts";

export const RETRY_ALARM = "gateway-retry";
type Outgoing = ClientFrame extends infer Frame ? (Frame extends unknown ? Omit<Frame, "v"> : never) : never;
export type CommandFrame = Extract<ServerFrame, { type: "lease.open" | "lease.close" | "cmd" }>;
export type PairResult = { ok: true } | { ok: false; error: "address" | "code" | "unreachable" | "outdated" };

/** The origin to keep, or null: unencrypted only reaches this computer, or whoever is on the network could drive the browser. */
export function gatewayAddress(input: string): string | null {
  const text = input.trim();
  const url = URL.parse(text.includes("://") ? text : `https://${text}`);
  if (!url || url.username || url.password) return null;
  if (url.protocol === "https:") return url.origin;
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost") ? url.origin : null;
}

export type LinkDeps = {
  version: string;
  label: string;
  load(): Promise<LocalState>;
  save(state: LocalState): Promise<void>;
  /** Every lease held, for `hello`. */
  leases(): Promise<LeaseSnapshot[]>;
  onWelcome(kept: string[]): void;
  onCommand(frame: CommandFrame): void;
  /** The socket went: cancel questions and running commands. Leases stay. */
  onDrop(): void;
  /** The pairing is gone: end every lease. */
  onUnpaired(): void;
  socket?: (url: string) => WebSocket;
  pingMs?: number;
  silenceMs?: number;
  random?: () => number;
};

export function createGatewayLink(deps: LinkDeps) {
  const open = deps.socket ?? ((url: string) => new WebSocket(url));
  const pingMs = deps.pingMs ?? CLIENT_PING_MS;
  const silenceMs = deps.silenceMs ?? SOCKET_SILENCE_MS;
  const random = deps.random ?? Math.random;

  let socket: WebSocket | null = null;
  let welcomed = false;
  let policy: UrlPolicy | null = null;
  let ping: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let heardAt = 0;
  let connecting = false;

  function transmit(to: WebSocket, frame: Outgoing) {
    if (to.readyState === 1) to.send(JSON.stringify({ v: BROWSER_PROTOCOL, ...frame }));
  }

  /** Forgets the socket at once; its late events are ignored. */
  function drop() {
    const old = socket;
    if (!old) return;
    socket = null;
    welcomed = false;
    policy = null;
    clearInterval(ping);
    old.close();
    deps.onDrop();
  }

  async function halt(halted: NonNullable<LocalState["halted"]>) {
    clearTimeout(retry);
    await chrome.alarms.clear(RETRY_ALARM);
    const state = await deps.load();
    const forget = halted === "revoked" || halted === "unpaired";
    await deps.save({ ...state, halted, haltedVersion: deps.version, ...(forget ? { pairing: null, bots: [] } : {}) });
    if (forget) deps.onUnpaired();
  }

  function scheduleRetry() {
    clearTimeout(retry);
    // 1 to 30 s, with jitter so several browsers don't return together.
    const delay = Math.min(30_000, 1000 * 2 ** attempts++) * (0.5 + random() / 2);
    retry = setTimeout(() => void ensure(), delay);
  }

  function listen(ws: WebSocket, pairing: { resolve: (result: PairResult) => void; address: string } | null) {
    let paired = false;
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      let frame: ServerFrame;
      try { frame = JSON.parse(String((event as MessageEvent).data)) as ServerFrame; } catch { return; }
      if (frame?.v !== BROWSER_PROTOCOL) return;
      heardAt = Date.now();
      switch (frame.type) {
        case "paired": {
          if (!pairing) return;
          paired = true;
          void (async () => {
            await deps.save({ pairing: { address: pairing.address, deviceId: frame.deviceId, token: frame.token }, halted: null, bots: [] });
            await chrome.alarms.create(RETRY_ALARM, { periodInMinutes: 0.5 });
            const leases = await deps.leases();
            transmit(ws, { type: "hello", deviceId: frame.deviceId, token: frame.token, extensionVersion: deps.version, leases });
            pairing.resolve({ ok: true });
          })();
          return;
        }
        case "welcome":
          welcomed = true;
          attempts = 0;
          clearInterval(ping);
          ping = setInterval(() => {
            if (Date.now() - heardAt >= silenceMs) { drop(); return scheduleRetry(); }
            transmit(ws, { type: "ping" });
          }, pingMs);
          return deps.onWelcome(frame.leases);
        case "policy": policy = fromWirePolicy(frame.policy); return;
        case "lease.open":
        case "lease.close":
        case "cmd": return deps.onCommand(frame);
      }
    });
    ws.addEventListener("error", () => {});
    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      const { code } = event as CloseEvent;
      drop();
      if (pairing && !paired) {
        pairing.resolve({ ok: false, error: code === CLOSE.AUTH_FAILED ? "code" : code === CLOSE.PROTOCOL ? "outdated" : "unreachable" });
        return void ensure();
      }
      if (code === CLOSE.AUTH_FAILED) return void halt("unpaired");
      if (code === CLOSE.REVOKED) return void halt("revoked");
      if (code === CLOSE.PROTOCOL) return void halt("outdated");
      if (code === CLOSE.REPLACED) return void halt("replaced");
      scheduleRetry();
    });
  }

  const socketUrl = (address: string) => `${address.replace(/^http/, "ws")}${BROWSER_WS_PATH}`;

  /** Called on every wake, alarm and start; does nothing while connected, halted or not paired. */
  async function ensure() {
    if (socket || connecting) return;
    connecting = true;
    try {
      let state = await deps.load();
      if (state.halted === "outdated" && state.haltedVersion !== deps.version) await deps.save(state = { ...state, halted: null });
      const { pairing, halted } = state;
      if (!pairing || halted || socket) return;
      await chrome.alarms.create(RETRY_ALARM, { periodInMinutes: 0.5 });
      clearTimeout(retry);
      const ws = socket = open(socketUrl(pairing.address));
      heardAt = Date.now();
      listen(ws, null);
      ws.addEventListener("open", () => {
        void deps.leases().then((leases) => {
          if (socket === ws) transmit(ws, { type: "hello", deviceId: pairing.deviceId, token: pairing.token, extensionVersion: deps.version, leases });
        });
      });
    } finally {
      connecting = false;
    }
  }

  return {
    ensure,
    pair(input: string, code: string): Promise<PairResult> {
      const address = gatewayAddress(input);
      if (!address) return Promise.resolve({ ok: false, error: "address" });
      clearTimeout(retry);
      drop();
      return new Promise((resolve) => {
        const ws = socket = open(socketUrl(address));
        heardAt = Date.now();
        listen(ws, { resolve, address });
        ws.addEventListener("open", () => transmit(ws, { type: "pair", code, label: deps.label }));
      });
    },
    async unpair() {
      drop();
      await halt("unpaired");
    },
    /** Clears `replaced` and connects again. */
    async resume() {
      const state = await deps.load();
      if (state.halted !== "replaced") return;
      await deps.save({ ...state, halted: null });
      await ensure();
    },
    /** Frames before `welcome` would be refused: the `hello` it answers already carries the state. */
    send(frame: Outgoing) {
      if (socket && welcomed) transmit(socket, frame);
    },
    policy: () => policy,
    online: () => welcomed,
    close() {
      clearTimeout(retry);
      drop();
    },
  };
}
export type GatewayLink = ReturnType<typeof createGatewayLink>;
