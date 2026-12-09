import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { createSharedT3Client, T3Client, T3TimeoutError } from "./t3rpc.mts";
import { createT3Adapter } from "./t3-adapter.mts";

test("a call on a closed socket fails instead of waiting forever", async () => {
  const client = new T3Client({ baseUrl: "http://127.0.0.1:1", token: "t" });
  const sent: string[] = [];
  // A closed WebSocket drops what is sent without throwing, as Node's does.
  client.ws = { readyState: WebSocket.CLOSED, send: (data: string) => { sent.push(data); } } as unknown as WebSocket;
  await assert.rejects(client.call("orchestration.getThreadProjection", { threadId: "T" }), /socket not open/u);
  assert.deepEqual(sent, []);
  assert.equal(client.pending.size, 0);
});

test("adapter call and dispatch deadlines remove pending entries on the underlying client", async () => {
  const client = new T3Client({ baseUrl: "http://127.0.0.1:1", token: "t" });
  client.ws = { readyState: WebSocket.OPEN, send: () => {} } as unknown as WebSocket;
  const adapter = createT3Adapter({ connect: async () => client, descriptor: async () => null });

  for (let i = 0; i < 6; i++) {
    await assert.rejects(
      adapter.call("orchestration.getThreadProjection", { threadId: `T-${i}` }, 25),
      T3TimeoutError,
    );
  }
  assert.equal(client.pending.size, 0);

  await assert.rejects(
    adapter.dispatch({ type: "thread.stop", threadId: "T" }, 25),
    T3TimeoutError,
  );
  assert.equal(client.pending.size, 0);
});

test("per-call timeout overrides client default for longer calls", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/auth/websocket-ticket/rpc" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "ok" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  const timers: ReturnType<typeof setTimeout>[] = [];
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg._tag !== "Request") return;
      if (msg.tag === "slow.ok") {
        timers.push(setTimeout(() => {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: { ok: true } } }));
        }, 60));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    wss.close();
    server.closeAllConnections();
    server.close();
  });

  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  client.timeoutMs = 25;

  const result = await client.call("slow.ok", {}, 500);
  assert.deepEqual(result, { ok: true });
  assert.equal(client.pending.size, 0);
});

test("createSharedT3Client shares one in-flight connection, closes failed clients, and reconnects after close", async () => {
  let created = 0;
  let closedCount = 0;
  let shouldFail = false;

  const makeStub = () => {
    created++;
    const listeners: Array<() => void> = [];
    const ws = {
      readyState: WebSocket.CONNECTING as number,
      addEventListener: (event: string, fn: () => void) => {
        if (event === "close") listeners.push(fn);
      },
    };
    const stub = {
      ws,
      async connect() {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (shouldFail) throw new Error("connect failed");
        ws.readyState = WebSocket.OPEN;
      },
      close() {
        closedCount++;
        ws.readyState = WebSocket.CLOSED;
      },
      emitClose() {
        ws.readyState = WebSocket.CLOSED;
        for (const fn of listeners.splice(0)) fn();
      },
    };
    return stub;
  };

  const stubs: ReturnType<typeof makeStub>[] = [];
  const connect = createSharedT3Client(() => {
    const stub = makeStub();
    stubs.push(stub);
    return stub as unknown as T3Client;
  });

  // Eight concurrent callers share a single client instance.
  const clients = await Promise.all(Array.from({ length: 8 }, () => connect()));
  assert.equal(created, 1);
  for (const c of clients) assert.equal(c, stubs[0]);

  // After socket close, a failed reconnect closes the failed client and clears in-flight state.
  stubs[0].emitClose();
  shouldFail = true;
  await Promise.all(Array.from({ length: 3 }, () => assert.rejects(connect(), /connect failed/u)));
  assert.equal(created, 2);
  assert.equal(closedCount, 1);

  // Subsequent callers recover cleanly with one new shared client.
  shouldFail = false;
  const recovered = await Promise.all(Array.from({ length: 4 }, () => connect()));
  assert.equal(created, 3);
  for (const c of recovered) assert.equal(c, stubs[2]);
});
