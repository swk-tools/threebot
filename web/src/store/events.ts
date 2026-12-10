// Unified gateway SSE client (/api/events) with automatic reconnect.
let source: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let backoffMs = 1_000;
let hadConnection = false;
let connect: (() => void) | null = null;

export type GatewayEventHandlers = {
  onBots: () => void;
  onRooms: () => void;
  onMachines: () => void;
  onMcp: () => void;
  onSetup?: (data: { needsT3?: boolean }) => void;
  onReconnect: () => void;
};

export function startGatewayEvents(handlers: GatewayEventHandlers) {
  if (source || connect || typeof EventSource === "undefined") return;

  const open = () => {
    if (source || typeof EventSource === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const es = new EventSource("/api/events");
    source = es;

    es.addEventListener("hello", () => {
      backoffMs = 1_000;
      if (hadConnection) handlers.onReconnect();
      hadConnection = true;
    });
    es.addEventListener("bots", () => handlers.onBots());
    es.addEventListener("rooms", () => handlers.onRooms());
    es.addEventListener("machines", () => handlers.onMachines());
    es.addEventListener("mcp", () => handlers.onMcp());
    es.addEventListener("setup", (event) => {
      let data: { needsT3?: boolean } = {};
      try { data = JSON.parse((event as MessageEvent).data ?? "{}"); } catch {}
      handlers.onSetup?.(data);
    });
    es.onerror = () => {
      if (source !== es) return;
      es.close();
      source = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const delay = backoffMs;
      backoffMs = Math.min(30_000, backoffMs * 2);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        open();
      }, delay);
    };
  };

  connect = open;
  open();
}

/** Back online: a retry that fired while offline gave up, so reopen the stream now if it is closed. */
export function resumeGatewayEvents() {
  if (!connect || source) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  backoffMs = 1_000;
  connect();
}

export function stopGatewayEvents() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (source) {
    source.close();
    source = null;
  }
  connect = null;
  hadConnection = false;
  backoffMs = 1_000;
}
