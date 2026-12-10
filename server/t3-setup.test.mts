import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findT3, isLoopbackT3Url, pickReadyModel, setupT3 } from "./t3-setup.mts";
import { createSetupRoutes } from "./routes/setup.mts";

test("findT3 checks PATH, ~/.t3/bin, and ~/.local/bin on Unix and Windows", () => {
  const unixFiles = new Set(["/home/u/.local/bin/t3"]);
  assert.equal(
    findT3({ platform: "linux", env: { PATH: "/usr/bin" }, home: "/home/u", exists: (f) => unixFiles.has(f) }),
    "/home/u/.local/bin/t3",
  );

  const winFiles = new Set(["C:\\Users\\u\\.local\\bin\\t3.cmd"]);
  assert.equal(
    findT3({ platform: "win32", env: { PATH: "C:\\Windows\\System32" }, home: "C:\\Users\\u", exists: (f) => winFiles.has(f) }),
    "C:\\Users\\u\\.local\\bin\\t3.cmd",
  );

  const bothWin = new Set(["C:\\Users\\u\\.t3\\bin\\t3.cmd", "C:\\Users\\u\\.local\\bin\\t3.cmd"]);
  assert.equal(
    findT3({ platform: "win32", env: { PATH: "" }, home: "C:\\Users\\u", exists: (f) => bothWin.has(f) }),
    "C:\\Users\\u\\.t3\\bin\\t3.cmd",
  );
});

test("isLoopbackT3Url accepts loopback hosts and rejects remote hosts", () => {
  assert.equal(isLoopbackT3Url("http://127.0.0.1:3773"), true);
  assert.equal(isLoopbackT3Url("http://localhost:3773"), true);
  assert.equal(isLoopbackT3Url("http://[::1]:3773"), true);
  assert.equal(isLoopbackT3Url("https://t3.example.com"), false);
  assert.equal(isLoopbackT3Url("not-a-url"), false);
});

test("pickReadyModel prefers Opus 5.5, then Sol, then first ready provider default model", () => {
  assert.equal(pickReadyModel([]), null);
  assert.equal(
    pickReadyModel([{ instanceId: "codex", enabled: false, status: "disabled", models: [{ slug: "gpt-6.1-sol" }] }]),
    null,
  );
  assert.deepEqual(
    pickReadyModel([
      { instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol" }] },
      { instanceId: "claudeAgent", enabled: true, status: "ready", models: [{ slug: "claude-opus-5-5" }] },
    ]),
    { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] },
  );
  assert.deepEqual(
    pickReadyModel([
      { instanceId: "antigravity", enabled: true, status: "ready", models: [{ slug: "gemini-4-neon" }, { slug: "gemini-4-hydrogen", isDefault: true }] },
    ]),
    { instanceId: "antigravity", model: "gemini-4-hydrogen" },
  );
});

test("setupT3 installs headless t3, starts its service, and writes a 0600 token file", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-t3-setup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "t3-token");

  let installed = false;
  let started = false;
  const commands: string[] = [];
  const steps: string[] = [];

  const result = await setupT3({
    t3Url: "http://127.0.0.1:3773",
    tokenFile,
    onProgress: (step) => steps.push(step),
    deps: {
      platform: "linux",
      env: { PATH: "/usr/bin" },
      home: "/home/u",
      exists: (file) => installed && file === "/home/u/.local/bin/t3",
      fetchImpl: (async (url: string | URL | Request) => {
        const href = String(url);
        if (href.includes("install.sh")) return new Response("#!/bin/sh\necho ok\n", { status: 200 });
        if (href.endsWith("/.well-known/t3/environment")) {
          if (!started) throw new Error("ECONNREFUSED");
          return Response.json({ environmentId: "env-1", label: "Local", serverVersion: "0.1.16" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
      runImpl: async (command, args) => {
        commands.push(`${command} ${args.join(" ")}`);
        if (command === "sh") {
          installed = true;
          return "Installed T3 Code";
        }
        if (args[0] === "service" && args[1] === "install") {
          started = true;
          return "Installed service";
        }
        if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
          return "t3-test-token-123\n";
        }
        throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
      },
      sleep: async () => {},
    },
  });

  assert.equal(result.installed, true);
  assert.equal(result.started, true);
  assert.equal(result.version, "0.1.16");
  assert.equal(result.token, "t3-test-token-123");
  assert.equal((await readFile(tokenFile, "utf8")).trim(), "t3-test-token-123");
  assert.deepEqual(steps, ["checking", "installing", "starting", "token", "ready"]);
  assert.equal(commands.length, 3);
});

test("setup routes enforce loopback-only writes and activate the local token when complete", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-setup-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let token = "";
  const emitted: Array<{ needsT3: boolean; state: string }> = [];

  const sendResponse = () => {
    let status = 0;
    let body: unknown;
    const send = (_res: ServerResponse, code: number, payload: unknown, _headers?: OutgoingHttpHeaders) => {
      status = code;
      body = payload;
    };
    return { send, result: () => ({ status, body }) };
  };

  let localReq = false;
  const responder = sendResponse();
  const routes = createSetupRoutes({
    t3Url: "http://127.0.0.1:3773",
    tokenFile: path.join(dir, "t3-token"),
    hasLocalToken: () => Boolean(token),
    remoteOnly: false,
    secondaryProfile: false,
    isLocalRequest: () => localReq,
    activateToken: (next) => { token = next; },
    emitEvent: (data) => emitted.push({ needsT3: data.needsT3, state: data.task.state }),
    send: responder.send,
    platform: "linux",
    deps: {
      env: { PATH: "/usr/bin" },
      home: "/home/u",
      exists: (file) => file === "/home/u/.local/bin/t3",
      fetchImpl: (async () => Response.json({ environmentId: "env-1", label: "Local", serverVersion: "0.1.16" })) as typeof fetch,
      runImpl: async () => "activated-token\n",
      sleep: async () => {},
    },
  });

  // Remote caller cannot trigger local T3 installation/token issuance.
  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  assert.equal(responder.result().status, 403);

  // Local caller starts setup and activates token asynchronously.
  localReq = true;
  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  assert.equal(responder.result().status, 202);
  await routes.wait();
  assert.equal(token, "activated-token");
  assert.equal(emitted.at(-1)?.needsT3, false);
  assert.equal(emitted.at(-1)?.state, "done");

  await routes.handle({ method: "GET" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup"));
  const finalStatus = responder.result().body as { needsT3: boolean; t3Installed: boolean; t3Reachable: boolean };
  assert.equal(finalStatus.needsT3, false);
  assert.equal(finalStatus.t3Installed, true);
  assert.equal(finalStatus.t3Reachable, true);
});
