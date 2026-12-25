import assert from "node:assert/strict";
import { test } from "node:test";
import { startGatewayEvents } from "../src/store/events.ts";

test("a first connection that only came after a failed one catches up like any reconnect", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sources: FakeEventSource[] = [];
  class FakeEventSource {
    listeners = new Map<string, () => void>();
    onerror: (() => void) | null = null;
    constructor() { sources.push(this); }
    addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
    close() {}
  }
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  let caughtUp = 0;
  const ignore = () => {};
  startGatewayEvents({ onBots: ignore, onRooms: ignore, onMachines: ignore, onMcp: ignore, onReconnect: () => { caughtUp++; } });

  // The app opened from its saved copy while the gateway was down: that copy is all it has.
  sources[0].onerror!();
  t.mock.timers.tick(1_000);
  sources[1].listeners.get("hello")!();
  assert.equal(caughtUp, 1);
});
