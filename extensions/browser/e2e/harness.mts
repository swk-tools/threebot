// A real Chromium with the built extension, the real gateway bridge behind a local HTTP server, and test sites.
// Chromium is driven over its debugging port with no automation library: focus emulation would hide hidden tabs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBrowserBridge } from "../../../server/browser-bridge.mts";
import { BROWSER_WS_PATH, type BrowserAction, type BrowserCommand, type BrowserResult } from "../../../shared/browser-protocol.mts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "../../..");
const { WebSocketServer } = createRequire(path.join(ROOT, "server", "package.json"))("ws");
export const BOT = { slug: "ada", instance: "i-1", name: "Ada" };
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(read: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(50);
  }
}

export type Pages = Record<string, (origins: { a: string; b: string; gateway: string }) => string>;

async function serve(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port };
}

async function cdpSocket(url: string) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
  let id = 0;
  const waiting = new Map<number, (message: any) => void>();
  ws.addEventListener("message", (event) => { const message = JSON.parse(String(event.data)); waiting.get(message.id)?.(message); });
  return {
    send(method: string, params: object = {}): Promise<any> {
      return new Promise((resolve, reject) => {
        const mine = ++id;
        const timer = setTimeout(() => reject(new Error(`${method} got no answer`)), 20_000);
        waiting.set(mine, (message) => { clearTimeout(timer); waiting.delete(mine); message.error ? reject(new Error(message.error.message)) : resolve(message.result); });
        ws.send(JSON.stringify({ id: mine, method, params }));
      });
    },
    async evaluate<T = any>(expression: string): Promise<T> {
      const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "evaluation failed");
      return result.value;
    },
    close: () => ws.close(),
  };
}
type Socket = Awaited<ReturnType<typeof cdpSocket>>;

export async function launch(pages: Pages, { flags = [] as string[], extensions = [] as string[] } = {}) {
  const chrome = process.env.CHROME;
  assert.ok(chrome && existsSync(chrome), "Set CHROME to a Chromium or Chrome for Testing binary.");
  const dir = mkdtempSync(path.join(tmpdir(), "threebot-extension-e2e-"));
  const build = path.join(dir, "extension");
  const built = spawnSync(process.execPath, [path.join(ROOT, "scripts", "build-extension.mts"), "--entry", path.join(HERE, "sw.mts"), "--out", build], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);

  const origins = { a: "", b: "", gateway: "" };
  const site: http.RequestListener = (request, response) => {
    const path_ = new URL(request.url!, "http://x").pathname;
    const page = Object.hasOwn(pages, path_) ? pages[path_] : undefined;
    response.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    response.end(page ? `<!doctype html><meta charset=utf-8><body style="margin:8px">${page(origins)}` : "");
  };
  // Two sites of the browser's: 127.0.0.1 and localhost are different sites, so frames between them are out of process.
  const a = await serve(site), b = await serve(site), gateway = await serve((_, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<body style="margin:0;background:#f00;color:#f00"><h1>Threebot settings</h1><button style="position:absolute;left:0;top:0;width:300px;height:100px" onclick="document.title='ALLOWED'" autofocus>Allow Bot</button>`);
  });
  Object.assign(origins, { a: `http://127.0.0.1:${a.port}`, b: `http://localhost:${b.port}`, gateway: `http://127.0.0.1:${gateway.port}` });

  const audit: Array<{ action: string; status?: string; details?: unknown }> = [];
  const bridge = createBrowserBridge({
    file: path.join(dir, "browser-devices.json"),
    labOn: async () => true,
    self: () => ({ selfHosts: new Set<string>(), localNames: new Set<string>(), localPorts: new Set([gateway.port]) }),
    recordAudit: (entry) => audit.push(entry as (typeof audit)[number]),
  });
  const wss = new WebSocketServer({ noServer: true });
  gateway.server.on("upgrade", (request, socket, head) => {
    if (request.url !== BROWSER_WS_PATH) return socket.destroy();
    wss.handleUpgrade(request, socket, head, (ws: any) => bridge.accept(ws, { origin: request.headers.origin!, host: request.headers.host! }));
  });

  const profile = path.join(dir, "profile");
  const loaded = [build, ...extensions].join(",");
  const browser = spawn(chrome, [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
    "--no-sandbox", "--window-size=1100,800", `--disable-extensions-except=${loaded}`, `--load-extension=${loaded}`, ...flags, "about:blank"], { stdio: "ignore" });
  const port = await until(() => { try { return readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch { return ""; } }, "the debugging port", 20_000);
  const targets = async (): Promise<Array<{ id: string; type: string; url: string; webSocketDebuggerUrl: string }>> => (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as never;
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const root = await cdpSocket(version.webSocketDebuggerUrl);

  let worker: Socket | null = null;
  const workerTarget = async () => (await targets()).find((target) => target.type === "service_worker" && target.url.endsWith("/sw.js"));
  async function sw<T = any>(expression: string): Promise<T> {
    if (!worker) {
      // A worker on its way out is still listed for a moment and refuses the socket.
      worker = await until(async () => {
        const target = await workerTarget();
        return target && cdpSocket(target.webSocketDebuggerUrl).catch(() => null);
      }, "the service worker", 45_000);
      await until(() => worker!.evaluate<boolean>("!!globalThis.e2e"), "the extension to start");
    }
    return worker.evaluate<T>(expression);
  }

  /** Runs script in a page, as the oracle of what happened to it. */
  async function inPage<T = any>(match: string, expression: string): Promise<T> {
    const target = await until(async () => (await targets()).find((entry) => (entry.type === "page" || entry.type === "iframe") && entry.url.includes(match)), `a page matching ${match}`);
    const socket = await cdpSocket(target.webSocketDebuggerUrl);
    try { return await socket.evaluate<T>(expression); }
    finally { socket.close(); }
  }

  async function pair() {
    const { code } = bridge.createPairingCode();
    const result = await sw<{ ok: boolean }>(`e2e.app.link.pair(${JSON.stringify(origins.gateway)}, ${JSON.stringify(code)})`);
    assert.deepEqual(result, { ok: true });
    await until(() => sw<boolean>("e2e.app.link.online()"), "the extension to connect");
    const device = bridge.overview().devices[0]!;
    await bridge.setBotAllowed(device.id, BOT, true);
  }

  const run = (command: BrowserCommand) => bridge.run(BOT, command);
  async function ok(command: BrowserCommand): Promise<Extract<BrowserResult, { ok: true }>> {
    const result = await run(command);
    assert.ok(result.ok, `${command.op}: ${JSON.stringify(!result.ok && result.error)}`);
    return result;
  }
  async function open(url: string) {
    return (await ok({ op: "open", url })).lease;
  }
  async function snapshot(lease: string, tab?: number): Promise<string> {
    return String(((await ok({ op: "snapshot", lease, ...(tab === undefined ? {} : { tab }) })).data as { text: string }).text);
  }
  /** The ref of the first snapshot line that matches. */
  function ref(text: string, match: RegExp): string {
    const line = text.split("\n").find((entry) => match.test(entry));
    const found = line && /\[ref=(e\d+)\]/.exec(line)?.[1];
    assert.ok(found, `no ref matching ${match} in:\n${text}`);
    return found;
  }
  const act = (lease: string, action: BrowserAction, tab?: number) => run({ op: "act", lease, action, ...(tab === undefined ? {} : { tab }) });
  const code = (result: BrowserResult) => result.ok ? "ok" : result.error.code;

  return {
    origins, bridge, audit, sw, inPage, targets, root, pair, run, ok, open, snapshot, ref, act, code,
    /** Stops the service worker, as Chrome does with an idle one. */
    async killWorker() {
      const target = await workerTarget();
      worker?.close();
      worker = null;
      await root.send("Target.closeTarget", { targetId: target!.id });
    },
    async close() {
      worker?.close();
      const gone = new Promise((resolve) => browser.once("exit", resolve));
      // Asked to close, Chromium waits for its own processes, so the profile can be removed.
      await root.send("Browser.close").catch(() => {});
      root.close();
      await Promise.race([gone, sleep(5000)]);
      browser.kill();
      bridge.close();
      wss.close();
      for (const { server } of [a, b, gateway]) { server.closeAllConnections(); server.close(); }
      // Chromium may still be writing its profile for a moment after it exits.
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temp folder */ }
    },
  };
}
export type Harness = Awaited<ReturnType<typeof launch>>;
export const intruder = path.join(HERE, "intruder");
