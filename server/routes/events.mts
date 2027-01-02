// Unified SSE stream for gateway state changes (bots, rooms, machines).
import type { IncomingMessage, ServerResponse } from "node:http";

export type GatewayEventName = "bots" | "rooms" | "machines" | "mcp" | "setup" | "feedback" | "drafts" | "failover" | "routine-handoffs" | "browser";

export function createEventStream({ heartbeatMs = 25_000 }: { heartbeatMs?: number } = {}) {
  const streams = new Set<ServerResponse>();
  const closers = new Map<ServerResponse, () => void>();
  // Track which paired browser authenticated each SSE stream so revoking a device
  // (or turning Labs off) closes only the affected streams.
  const deviceOf = new Map<ServerResponse, string>();

  function handle(req: IncomingMessage, res: ServerResponse, deviceId?: string) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.write("retry: 3000\n\n");
    streams.add(res);
    if (deviceId) deviceOf.set(res, deviceId);
    const beat = setInterval(() => {
      try { res.write(": keep-alive\n\n"); } catch { /* stream closing */ }
    }, heartbeatMs);
    beat.unref?.();
    const close = () => {
      clearInterval(beat);
      streams.delete(res);
      closers.delete(res);
      deviceOf.delete(res);
    };
    req.on("close", close);
    res.on("error", close);
    closers.set(res, () => {
      close();
      try { res.end(); } catch { /* already ended */ }
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  }

  function emit(event: GatewayEventName, data: unknown = {}) {
    if (!streams.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of streams) {
      try { res.write(payload); } catch { /* stream closing */ }
    }
  }

  function closeAll() {
    for (const close of [...closers.values()]) close();
  }

  /** Close only the streams authenticated with this device credential. */
  function closeForDevice(deviceId: string) {
    for (const [res, id] of [...deviceOf.entries()]) {
      if (id === deviceId) closers.get(res)?.();
    }
  }

  /** Close every stream authenticated with any paired-browser device credential (e.g. Labs disabled). */
  function closeAllDevices() {
    for (const res of [...deviceOf.keys()]) {
      closers.get(res)?.();
    }
  }

  return {
    handle,
    emit,
    closeAll,
    closeForDevice,
    closeAllDevices,
    clientCount: () => streams.size,
  };
}

export type EventStream = ReturnType<typeof createEventStream>;
