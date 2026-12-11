import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createManagedT3Supervisor,
  findT3Binary,
  pickManagedT3Port,
  provisionManagedT3,
  spawnCommand,
} from "./profile-t3-manager.mts";

async function writeFakeT3Script(dir: string, {
  environmentId = "managed-test-env",
  token = "managed-token-123",
  failAuth = false,
  neverReady = false,
  readyDelayMs = 0,
}: { environmentId?: string; token?: string; failAuth?: boolean; neverReady?: boolean; readyDelayMs?: number } = {}) {
  const scriptPath = path.join(dir, "fake-t3.mjs");
  const source = `#!/usr/bin/env node
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function flag(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}
if (args.includes("--data-dir") || args.includes("--url")) {
  console.error("unexpected legacy flag:", args.join(" "));
  process.exit(2);
}

if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const host = flag("--host") || "127.0.0.1";
  const baseDir = flag("--base-dir");
  if (!baseDir || !args.includes("--no-browser")) {
    console.error("serve requires --base-dir and --no-browser:", args.join(" "));
    process.exit(2);
  }
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(path.join(baseDir, "started"), String(process.pid));

  const server = http.createServer((req, res) => {
    if (${JSON.stringify(neverReady)} && req.url === "/.well-known/t3/environment") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not ready" }));
      return;
    }
    // Let a test restart land inside waitForT3Environment: answer ready only after a delay.
    // The second (post-restart) child must also become ready, so count starts via the pid file.
    if (${JSON.stringify(readyDelayMs)} > 0 && req.url === "/.well-known/t3/environment") {
      appendFileSync(path.join(baseDir, "starts.log"), String(process.pid) + "\\n");
      setTimeout(() => {
        if (server.listening) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: ${JSON.stringify(environmentId)}, label: "Fake Managed T3", serverVersion: "1.0.0-test" }));
        }
      }, ${JSON.stringify(readyDelayMs)});
      return;
    }
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: ${JSON.stringify(environmentId)}, label: "Fake Managed T3", serverVersion: "1.0.0-test" }));
      return;
    }
    if (req.url === "/api/auth/session") {
      const auth = req.headers.authorization;
      const ok = auth === "Bearer " + ${JSON.stringify(token)};
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify({ authenticated: ok }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(port, host);
  const shutdown = () => { server.close(() => process.exit(0)); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  if (${JSON.stringify(failAuth)}) {
    console.error("auth session issue failed (simulated)");
    process.exit(1);
  }
  const baseDir = flag("--base-dir");
  const ttl = flag("--ttl");
  if (!baseDir || !existsSync(baseDir) || !ttl || !args.includes("--token-only")) {
    console.error("auth session issue requires --base-dir, --ttl, and --token-only:", args.join(" "));
    process.exit(1);
  }
  console.log(${JSON.stringify(token)});
} else {
  console.error("unknown command:", args.join(" "));
  process.exit(2);
}
`;
  await writeFile(scriptPath, source, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function waitFor(check: () => Promise<boolean> | boolean, message: string) {
  for (let i = 0; i < 60; i++) {
    if (await Promise.resolve(check()).catch(() => false)) return;
    await delay(100);
  }
  throw new Error(message);
}

test("findT3Binary honors THREEBOT_T3_BIN and PATH", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-find-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeBin = path.join(root, "t3");
  await writeFile(fakeBin, "#!/bin/sh\n", "utf8");

  assert.equal(findT3Binary({ THREEBOT_T3_BIN: fakeBin, PATH: "" }), fakeBin);
  assert.equal(findT3Binary({ THREEBOT_T3_BIN: path.join(root, "missing"), PATH: root }), null);
  assert.equal(findT3Binary({ PATH: root }), fakeBin);
  assert.equal(findT3Binary({ PATH: "", HOME: root }), null);
});

test("provisionManagedT3 creates directories, starts t3 serve, and issues a working token", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-managed-1", token: "tok-managed-1" });
  const profileDir = path.join(root, "profiles", "work");
  const provisioned = await provisionManagedT3({ t3Bin: scriptPath, profileDir });

  try {
    assert.equal(provisioned.environmentId, "env-managed-1");
    assert.equal(provisioned.token, "tok-managed-1");
    assert.equal(provisioned.dataDir, path.join(profileDir, "t3-data"));
    assert.equal(provisioned.secretsDir, path.join(profileDir, "t3-data", "userdata", "secrets", "files"));
    assert.equal(provisioned.t3Url, `http://127.0.0.1:${provisioned.port}`);

    const sessionRes = await fetch(`${provisioned.t3Url}/api/auth/session`, {
      headers: { authorization: `Bearer ${provisioned.token}` },
    });
    assert.equal(sessionRes.status, 200);
    assert.deepEqual(await sessionRes.json(), { authenticated: true });
  } finally {
    await provisioned.stop();
  }

  // Port should be released after stop().
  await assert.rejects(fetch(`${provisioned.t3Url}/.well-known/t3/environment`));
});

test("createManagedT3Supervisor starts, restarts, and stops managed t3 serve", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-sup-1", token: "tok-sup-1" });
  const profileDir = path.join(root, "profiles", "sup");
  const port = await pickManagedT3Port();

  let readyCount = 0;
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "sup",
    profileDir,
    port,
    onReady: () => { readyCount += 1; },
  });

  t.after(() => supervisor.stop());

  supervisor.start();
  await waitFor(() => supervisor.status().running, "Managed T3 supervisor did not become running");
  assert.equal(supervisor.status().lastError, null);
  assert.equal(readyCount, 1);

  const pid1 = await readFile(path.join(profileDir, "t3-data", "started"), "utf8");
  supervisor.restart();
  await waitFor(async () => {
    const pid2 = await readFile(path.join(profileDir, "t3-data", "started"), "utf8").catch(() => "");
    return pid2 !== "" && pid2 !== pid1 && supervisor.status().running;
  }, "Managed T3 supervisor did not restart with a new PID");
  assert.equal(readyCount, 2);

  await supervisor.stop();
  assert.equal(supervisor.status().running, false);
});

test("pickManagedT3Port skips reserved and occupied ports", async (t) => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  const occupied = (blocker.address() as { port: number }).port;

  const picked = await pickManagedT3Port(new Set([occupied, 4774, 4775]));
  assert.notEqual(picked, occupied);
  assert.ok(![4774, 4775].includes(picked), `expected a port outside the reserved set, got ${picked}`);
});

test("provisionManagedT3 rolls back t3-data when token issuance fails", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-fail-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Ready to serve, but `auth session issue` exits non-zero.
  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-fail", token: "tok-fail", failAuth: true });
  const profileDir = path.join(root, "profiles", "broken");
  await assert.rejects(provisionManagedT3({ t3Bin: scriptPath, profileDir }), /auth.*session|failed/i);
  assert.equal(existsSync(path.join(profileDir, "t3-data")), false, "partially initialized t3-data was left behind");
});

test("provisionManagedT3 rolls back t3-data when the child never becomes ready", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-slow", token: "tok-slow", neverReady: true });
  const profileDir = path.join(root, "profiles", "slow");
  await assert.rejects(
    provisionManagedT3({ t3Bin: scriptPath, profileDir, readyTimeoutMs: 1_500 }),
    /did not become ready/,
  );
  assert.equal(existsSync(path.join(profileDir, "t3-data")), false, "partially initialized t3-data was left behind");
});

test("createManagedT3Supervisor terminate() stops the child synchronously", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-terminate-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-term", token: "tok-term" });
  const profileDir = path.join(root, "profiles", "term");
  const port = await pickManagedT3Port();
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "term",
    profileDir,
    port,
  });
  t.after(() => supervisor.stop());

  supervisor.start();
  await waitFor(() => supervisor.status().running, "Managed T3 supervisor did not become running");
  supervisor.terminate();
  assert.equal(supervisor.status().running, false);
  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, { signal: AbortSignal.timeout(500) });
      return !res.ok;
    } catch {
      return true;
    }
  }, "Managed T3 child survived terminate()");
});

test("createManagedT3Supervisor restart() during startup leaves exactly one ready child", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-restart-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Ready answers are delayed so the restart lands inside waitForT3Environment.
  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-race", token: "tok-race", readyDelayMs: 800 });
  const profileDir = path.join(root, "profiles", "race");
  const port = await pickManagedT3Port();

  let readyCount = 0;
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "race",
    profileDir,
    port,
    onReady: () => { readyCount += 1; },
  });
  t.after(() => supervisor.stop());

  supervisor.start();
  // Both the initial start and this restart run while `starting` is true.
  await delay(150);
  supervisor.restart();
  await delay(150);
  supervisor.restart();

  await waitFor(() => supervisor.status().running, "Supervisor did not become running after restart during startup");
  // Give a stray second child (or the old catch's kill/retry) time to show up.
  await delay(500);

  const starts = (await readFile(path.join(profileDir, "t3-data", "starts.log"), "utf8").catch(() => ""))
    .trim().split("\n").filter(Boolean);
  assert.equal(supervisor.status().running, true);
  assert.equal(supervisor.status().lastError, null);
  assert.equal(readyCount, 1, `expected one ready signal, got ${readyCount}`);
  // The initial child plus exactly one replacement: a second concurrent `t3 serve`
  // on the same port (or a stray kill of the newer child) would add more starts
  // or leave a dead final child.
  assert.equal(starts.length, 2, `expected exactly 2 child starts (initial + one restart), got ${starts.length}: ${starts.join(",")}`);
  const survivorPid = starts[starts.length - 1];
  assert.ok(survivorPid);
  // Only one child remains, and it answers on the managed port.
  const res = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2000) });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { environmentId?: string }).environmentId, "env-race");
  await supervisor.stop();
});

test("spawnCommand wraps Windows .cmd/.bat shims via cmd.exe with quoted arguments", () => {
  const cmd = spawnCommand("C:\\Users\\Test User\\bin\\t3.cmd", ["serve", "--base-dir", "C:\\My Data\\t3-data"], "win32");
  assert.match(cmd.command, /cmd\.exe$/i);
  assert.equal(cmd.windowsVerbatimArguments, true);
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(cmd.args[3], '""C:\\Users\\Test User\\bin\\t3.cmd" "serve" "--base-dir" "C:\\My Data\\t3-data""');
});
