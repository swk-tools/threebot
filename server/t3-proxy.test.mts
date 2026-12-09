import assert from "node:assert/strict";
import { test } from "node:test";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { Writable } from "node:stream";
import { proxyT3 } from "./t3-proxy.mts";

function fakeReq(method = "GET", headers: Record<string, string> = {}): IncomingMessage {
  return { method, headers } as unknown as IncomingMessage;
}

test("proxyT3 honors downstream backpressure instead of buffering the full upstream body", async (t) => {
  const chunkSize = 64 * 1024;
  const totalChunks = 128; // 8 MiB
  const chunk = Buffer.alloc(chunkSize, 0x61);

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    let sent = 0;
    const push = () => {
      while (sent < totalChunks) {
        sent++;
        if (!res.write(chunk)) {
          res.once("drain", push);
          return;
        }
      }
      res.end();
    };
    push();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });

  let paused = true;
  let releaseWrite: (() => void) | undefined;
  let onFirstChunk!: () => void;
  const firstChunk = new Promise<void>((resolve) => { onFirstChunk = resolve; });
  let receivedBytes = 0;
  let peakQueuedBytes = 0;
  let status = 0;

  const downstream = new Writable({
    highWaterMark: chunkSize,
    write(data: Buffer, _encoding, callback) {
      receivedBytes += data.length;
      peakQueuedBytes = Math.max(peakQueuedBytes, downstream.writableLength);
      if (paused) {
        releaseWrite = () => {
          releaseWrite = undefined;
          callback();
        };
        onFirstChunk();
      } else {
        callback();
      }
    },
  }) as Writable & { writeHead: (code: number, headers?: Record<string, string>) => unknown };
  downstream.writeHead = (code: number) => { status = code; return downstream; };

  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const proxying = proxyT3(fakeReq(), downstream as unknown as ServerResponse, "/asset.bin", { baseUrl, token: "secret" });

  // Wait for first chunk to stall in downstream, then give an unthrottled loop time to pile up.
  await firstChunk;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const queuedWhilePaused = downstream.writableLength;

  // Release backpressure and confirm the complete response still arrives intact.
  paused = false;
  releaseWrite?.();
  await proxying;

  assert.equal(status, 200);
  assert.equal(receivedBytes, chunkSize * totalChunks);
  assert.ok(
    queuedWhilePaused < 1024 * 1024,
    `expected downstream queue to stay bounded under backpressure, got ${queuedWhilePaused} bytes (peak ${peakQueuedBytes})`,
  );
});

test("proxyT3 cancels upstream reading when the downstream response closes early", async (t) => {
  let upstreamClosed = false;
  let upstreamChunks = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.on("close", () => {
      upstreamClosed = true;
      clearInterval(timer);
    });
    res.write(Buffer.alloc(16 * 1024, 0x62));
    upstreamChunks++;
    timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        return;
      }
      upstreamChunks++;
      res.write(Buffer.alloc(16 * 1024, 0x62));
    }, 10);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { clearInterval(timer); upstream.closeAllConnections(); upstream.close(); });

  let gotFirstChunk!: () => void;
  const firstChunk = new Promise<void>((resolve) => { gotFirstChunk = resolve; });
  let seen = 0;

  const downstream = new Writable({
    write(_data, _encoding, callback) {
      seen++;
      if (seen === 1) gotFirstChunk();
      callback();
    },
  }) as Writable & { writeHead: (code: number, headers?: Record<string, string>) => unknown };
  downstream.writeHead = () => downstream;

  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const proxying = proxyT3(fakeReq(), downstream as unknown as ServerResponse, "/stream", { baseUrl, token: "secret" });

  await firstChunk;
  downstream.destroy();

  await Promise.race([
    proxying,
    new Promise((_, reject) => setTimeout(() => reject(new Error("proxyT3 did not stop after downstream closed")), 1000)),
  ]);

  const deadline = Date.now() + 1000;
  while (!upstreamClosed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(upstreamClosed, true, `expected upstream to close after downstream abort (sent ${upstreamChunks} chunks)`);
});
