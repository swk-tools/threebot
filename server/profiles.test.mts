import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { withinAny } from "./adopted-bots.mts";
import {
  addProfile,
  editProfile,
  profileConnections,
  profileDirectory,
  readProfiles,
  removeProfile,
  startProfileGateways,
} from "./profiles.mts";

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));

async function reservePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await closed;
}

function http(url: string, method = "GET", body?: object, headers: Record<string, string> = {}, timeoutMs = 10_000) {
  const target = new URL(url);
  return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
    // A connection of its own each time: a kept-alive one may belong to a gateway that has since been replaced.
    const req = request({ hostname: "127.0.0.1", port: target.port, path: target.pathname, method, agent: false,
      headers: { host: target.host, ...(body ? { "content-type": "application/json" } : {}), ...headers } }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(data), cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    // Endpoints like /api/profile-connections and DELETE /api/profiles/:id wait up to 2s on upstream/child
    // shutdown; keep enough headroom for slower Windows CI runners running server tests in parallel.
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Gateway request timed out")));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function waitFor(check: () => Promise<boolean>, message: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await delay(100);
  }
  throw new Error(message);
}

test("profile CLI and managed gateways isolate settings, bots, rooms, Vault, T3 connections, and login", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Personal's token is its own, so any request carrying it to another environment is a leak.
  const PERSONAL_TOKEN = "fixture-personal";
  const seenByOthers: string[] = [];
  const watch = (request: { authorization?: string }) => { if (request.authorization) seenByOthers.push(request.authorization); };
  const t3Personal = await startFakeT3(root, 0, { environmentId: "test-personal", tokens: [PERSONAL_TOKEN] });
  let t3Work = await startFakeT3(root, 0, { environmentId: "test-work", observeRequest: watch });
  let personalOnline = true;
  const t3Lab = await startFakeT3(root, 0, { environmentId: "test-lab", observeRequest: watch });
  // Ports come out in order here; Work can't be Personal's next one, which Tailscale keeps.
  const reserved = await Promise.all([reservePort(), reservePort(), reservePort()]);
  await Promise.all(reserved.map(port => port.close()));
  // Three distinct ports in order: the lowest and highest are at least two apart.
  const [personal, , work] = reserved.sort((a, b) => a.port - b.port);
  const personalUrl = `http://127.0.0.1:${personal.port}`;
  const workUrl = `http://work.threebot.localhost:${work.port}`;
  const tokenPath = path.join(root, "input-token");
  await writeFile(tokenPath, "fixture-only\n");
  const env = {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: root, USERPROFILE: root, THREEBOT_HOME: root, PORT: String(personal.port),
    T3_URL: `http://127.0.0.1:${t3Personal.port}`, T3_TOKEN: PERSONAL_TOKEN,
    THREEBOT_TELEMETRY_URL: "http://127.0.0.1:9/v1/ping",
  };
  let gateway: ChildProcess | undefined;
  let logs = "";
  async function command(...args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    const [code] = await once(child, "close");
    return { code, output };
  }
  // How many gateways have started on this URL's port: each prints this line once it listens.
  const starts = (url: string) => logs.split(`bot gateway on http://127.0.0.1:${new URL(url).port} `).length - 1;
  // A restart is done once the new gateway says it listens. A health check alone can reach the old one
  // while it shuts down, and the next request then finds that process gone (read ECONNRESET).
  async function waitForStart(url: string, before: number, message: string) {
    await waitFor(async () => starts(url) > before && (await http(url + "/api/health")).status === 200, message);
  }
  async function start({ profiles = true } = {}) {
    const url = profiles ? workUrl : personalUrl;
    const before = starts(url);
    gateway = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
    gateway.stdout?.on("data", chunk => { logs += String(chunk); });
    gateway.stderr?.on("data", chunk => { logs += String(chunk); });
    await waitForStart(url, before, profiles ? "Work failed to start" : "Personal failed to start");
  }

  try {
    const add = (url: string) => command("profile", "add", "work", "--name", "Work", "--port", String(work.port), "--t3-url", url, "--t3-token-file", tokenPath);
    const sameEnvironment = await add(env.T3_URL);
    assert.equal(sameEnvironment.code, 1);
    assert.match(sameEnvironment.output, /different T3 Code environment/);
    // Personal's Tailscale listener defaults to the next port, so a profile can't take it.
    const tailnetPort = await command("profile", "add", "work", "--name", "Work", "--port", String(personal.port + 1), "--t3-url", `http://127.0.0.1:${t3Work.port}`, "--t3-token-file", tokenPath);
    assert.equal(tailnetPort.code, 1);
    assert.match(tailnetPort.output, /unused profile port/);
    const added = await add(`http://127.0.0.1:${t3Work.port}`);
    assert.equal(added.code, 0, added.output);
    assert.equal(readProfiles(root, personal.port)[0]?.environmentId, "test-work");
    const manifest = await readFile(path.join(root, "profiles.json"), "utf8");
    assert.ok(!manifest.includes("fixture-only"));
    const listed = await command("profile", "list", "--json");
    const entries = JSON.parse(listed.output);
    assert.deepEqual(entries.map((p: { name: string }) => p.name), ["Personal", "Work"]);

    // Settings → Labs → User profiles starts off: the default profile ignores profiles.json entirely.
    await start({ profiles: false });
    assert.equal((await http(personalUrl + "/api/settings")).body.beta.profiles, false);
    assert.equal((await http(personalUrl + "/api/profiles")).body, null);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { name: "Lab" }, { origin: personalUrl })).status, 404);
    assert.equal((await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home" }, { origin: personalUrl })).status, 404);
    assert.equal((await http(personalUrl + "/api/profile-connections")).status, 404);
    await delay(1000);
    assert.equal(await http(workUrl + "/api/health").catch(() => null), null, "Work started with the beta switch off");
    assert.equal(existsSync(path.join(root, "personal-profile.json")), false);
    assert.equal(existsSync(path.join(root, "profiles", "work", "bots")), false);

    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitForStart(workUrl, 0, "Work didn't start when the beta switch went on");
    const personalProfiles = (await http(personalUrl + "/api/profiles")).body;
    assert.equal(personalProfiles.current, "personal");
    assert.deepEqual(personalProfiles.entries.map((p: { id: string; port?: number; t3Url?: string }) => ({ id: p.id, port: p.port, t3Url: p.t3Url })), [
      { id: "personal", port: personal.port, t3Url: undefined },
      { id: "work", port: work.port, t3Url: `http://127.0.0.1:${t3Work.port}` },
    ]);
    assert.deepEqual((await http(workUrl + "/api/profiles")).body, { current: "work", entries });
    assert.equal((await http(personalUrl + "/api/profiles", "GET", undefined, { "x-forwarded-for": "192.0.2.2" })).body, null);
    assert.equal((await http(`http://127.0.0.1:${work.port}/api/profiles`)).status, 403);
    assert.equal((await http(`http://127.0.0.1:${work.port}/mcp/bot`, "POST", {})).status, 401);
    assert.equal((await http(workUrl + "/api/access/tunnel", "POST", { on: true })).status, 403);
    assert.equal((await http(workUrl + "/api/settings", "PUT", { userName: "Unexpected" }, { origin: personalUrl })).status, 403);
    assert.equal((await http(personalUrl + "/t3/.well-known/t3/environment")).body.environmentId, "test-personal");
    assert.equal((await http(workUrl + "/t3/.well-known/t3/environment")).body.environmentId, "test-work");
    // There is no shared mode: a profile without its own T3 Code environment is refused.
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { name: "Research" }, { origin: personalUrl })).status, 400);
    assert.equal(readProfiles(root, personal.port).length, 1);

    const labSecretsDir = path.join(root, "lab-secrets");
    const labSettings = { name: "Lab", color: "purple", avatar: "code", t3Url: `http://127.0.0.1:${t3Lab.port}`, token: "fixture-only", t3SecretsDir: labSecretsDir };
    assert.equal((await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: workUrl })).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: "http://localhost:9999" })).status, 403);
    assert.equal((await http(workUrl + "/api/profiles", "POST", labSettings)).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3SecretsDir: "relative/secrets" })).status, 400);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3Url: env.T3_URL })).status, 400);
    // Personal's T3 Code leaves secret-card values in ~/.t3/userdata/secrets/files (HOME is root here).
    const personalSecrets = path.join(root, ".t3", "userdata", "secrets", "files");
    // The same folder through a symlink is the same folder.
    await mkdir(personalSecrets, { recursive: true });
    const linkedSecrets = path.join(root, "linked-secrets");
    await symlink(personalSecrets, linkedSecrets, process.platform === "win32" ? "junction" : "dir");
    for (const t3SecretsDir of [personalSecrets, path.join(personalSecrets, "nested"), path.join(root, ".t3"), linkedSecrets, path.join(linkedSecrets, "nested")]) {
      const refused = await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3SecretsDir }, { origin: personalUrl });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /own T3 Code environment/);
    }
    // Pasting Personal's own token is refused before it's sent anywhere.
    const reused = await http(personalUrl + "/api/profiles", "POST", { ...labSettings, token: PERSONAL_TOKEN }, { origin: personalUrl });
    assert.equal(reused.status, 400);
    assert.match(reused.body.error, /own T3 Code environment/);
    const lab = await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: personalUrl });
    assert.equal(lab.status, 201);
    const labEntry = lab.body.entries.find((p: { id: string }) => p.id === lab.body.created);
    assert.equal(labEntry.avatar, "code");
    assert.equal(labEntry.color, "purple");
    assert.equal(readProfiles(root, personal.port).find(p => p.id === "lab")?.t3SecretsDir, labSecretsDir);
    const labPort = Number(new URL(labEntry.url).port);
    assert.ok((labPort > personal.port + 1 && labPort <= personal.port + 205) || (personal.port > 65335 && labPort >= 3781));
    // The picked port stays bound from the moment it's picked until the new gateway listens on it.
    const squatter = createServer();
    const squatted = await new Promise<boolean>((resolve, reject) => {
      squatter.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
      squatter.listen(labPort, "127.0.0.1", () => resolve(true));
    });
    if (squatted) await new Promise(resolve => squatter.close(resolve));
    assert.equal(squatted, false, "another process could take the new profile's port before its gateway listened");
    // Meanwhile, an early request is answered or refused, never left hanging.
    const early = await http(labEntry.url + "/api/health").then(() => "answered", (error: Error) => error.message);
    assert.notEqual(early, "Gateway request timed out");
    await waitForStart(labEntry.url, 0, "New profile did not start");
    assert.equal((await http(labEntry.url + "/t3/.well-known/t3/environment")).body.environmentId, "test-lab");
    assert.equal((await http(labEntry.url + "/api/settings", "PUT", { userName: "Lab owner" })).status, 200);
    const details = await http(personalUrl + "/api/profile-connections");
    assert.equal(details.body.connections.personal.status, "connected");
    assert.equal(details.body.connections.lab.label, "Disposable local fixture (fake T3)");
    assert.equal(details.body.connections.lab.url, labSettings.t3Url);
    assert.equal(details.body.connections.lab.status, "connected");
    assert.equal(details.body.connections.lab.gateway, "available");
    assert.ok(!JSON.stringify(details.body).includes("fixture-only"));
    assert.ok(!JSON.stringify(details.body).includes(PERSONAL_TOKEN));
    assert.deepEqual(Object.keys((await http(labEntry.url + "/api/profile-connections")).body.connections), ["lab"]);
    assert.equal((await http(personalUrl + "/api/profile-connections", "GET", undefined, { "x-forwarded-for": "192.0.2.2" })).status, 403);
    const mismatched = await profileConnections({ home: root, profiles: [{ ...readProfiles(root, personal.port).find(p => p.id === "lab")!, t3Url: labSettings.t3Url, environmentId: "different" }],
      current: "personal", t3Url: env.T3_URL, token: env.T3_TOKEN });
    assert.equal(mismatched.lab?.status, "different-environment");
    const unused = await reservePort();
    await unused.close();
    const missingGateway = await profileConnections({ home: root,
      profiles: [{ ...readProfiles(root, personal.port).find(p => p.id === "lab")!, port: unused.port }],
      current: "personal", t3Url: env.T3_URL, token: env.T3_TOKEN });
    assert.deepEqual([missingGateway.lab?.status, missingGateway.lab?.gateway], ["connected", "unavailable"]);


    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: "rejected" })).status, 400);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: PERSONAL_TOKEN })).status, 400);
    const labTokenPath = path.join(root, "profiles", "lab", "t3-token");
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-only");
    assert.equal((await http(labEntry.url + "/api/profiles/lab", "PATCH", { t3Token: "fixture-renewed" })).status, 403);
    const labStarts = starts(labEntry.url);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: "fixture-renewed" })).status, 200);
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-renewed");
    await waitForStart(labEntry.url, labStarts, "Profile did not restart on its renewed token");
    await waitFor(async () => (await http(labEntry.url + "/api/settings")).body.userName === "Lab owner", "Profile did not reconnect with its existing settings");
    assert.equal((await http(workUrl + "/api/health")).status, 200);

    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { name: "Research", color: "green", avatar: "star" })).status, 200);
    assert.equal((await http(labEntry.url + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").name, "Research");
    const labRenewals = starts(labEntry.url);
    const editWithToken = await http(personalUrl + "/api/profiles/lab", "PATCH", { name: "Research Two", t3Token: "fixture-renewed-2" });
    assert.equal(editWithToken.status, 200);
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-renewed-2");
    await waitForStart(labEntry.url, labRenewals, "Lab did not restart after combined name+t3Token edit");
    await waitFor(async () => (await http(labEntry.url + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").name === "Research Two", "Lab did not reload after combined name+t3Token edit");
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: true })).status, 200);
    await waitFor(async () => !(await http(labEntry.url + "/api/health").catch(() => null)), "Archived profile stayed open");
    assert.equal((await http(workUrl + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").archived, true);
    assert.equal((await http(personalUrl + "/api/profile-connections")).body.connections.lab.status, "archived");
    const labRestores = starts(labEntry.url);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: false })).status, 200);
    await waitForStart(labEntry.url, labRestores, "Restored profile did not start");
    assert.equal((await http(labEntry.url + "/api/settings")).body.userName, "Lab owner");
    assert.equal((await http(personalUrl + "/api/profiles/personal", "PATCH", { archived: true })).status, 400);
    const renamed = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home", avatar: "person" });
    assert.equal(renamed.body.entries[0].name, "Home");
    assert.equal((await http(workUrl + "/api/profiles")).body.entries[0].avatar, "person");

    const lockPath = path.join(root, "profiles.json.lock");
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(dead, "close");
    assert.ok(dead.pid);
    await writeFile(lockPath, JSON.stringify({ pid: dead.pid, createdAt: Date.now() }));
    const recovered = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home Recovered" });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.entries[0].name, "Home Recovered");
    assert.equal(existsSync(lockPath), false);
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const blocked = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Blocked" });
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /Another profile change is being saved/);
    await rm(lockPath, { force: true });

    assert.equal((await http(personalUrl + "/api/settings", "PUT", { userName: "Personal owner" })).status, 200);
    assert.equal((await http(workUrl + "/api/settings", "PUT", { userName: "Work owner" })).status, 200);
    assert.equal((await http(personalUrl + "/api/bots", "POST", { name: "Personal Bot" })).status, 200);
    assert.equal((await http(workUrl + "/api/bots", "POST", { name: "Work Bot" })).status, 200);
    assert.deepEqual((await http(personalUrl + "/api/bots")).body.bots.map((b: { name: string }) => b.name), ["Personal Bot"]);
    assert.deepEqual((await http(workUrl + "/api/bots")).body.bots.map((b: { name: string }) => b.name), ["Work Bot"]);

    assert.equal((await http(workUrl + "/api/bots", "POST", { name: "Work Helper" })).status, 200);
    const workBots = (await http(workUrl + "/api/bots")).body.bots;
    const newRoom = await http(workUrl + "/api/rooms", "POST", {
      name: "Work Room", members: workBots.map((b: { slug: string }) => b.slug),
    });
    assert.equal(newRoom.status, 201);
    assert.equal((await http(workUrl + "/api/rooms")).body.rooms[0]?.name, "Work Room");
    assert.deepEqual((await http(personalUrl + "/api/rooms")).body.rooms, []);
    assert.equal((await http(workUrl + "/api/vault", "POST", { type: "contact", title: "Work Contact", name: "Fixture" })).status, 200);
    assert.equal((await http(workUrl + "/api/vault")).body.items[0]?.title, "Work Contact");
    assert.deepEqual((await http(personalUrl + "/api/vault")).body.items, []);

    const password = await http(workUrl + "/api/access/password", "PUT", { password: "fixture-work-password" });
    assert.equal(password.status, 200);
    assert.ok(password.cookie);
    assert.equal((await http(workUrl + "/api/bots")).status, 401);
    assert.equal((await http(workUrl + "/api/bots", "GET", undefined, { cookie: password.cookie })).status, 200);
    assert.equal((await http(personalUrl + "/api/bots")).status, 200);

    // Switching the beta off stops every other profile and keeps their data for later.
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: false } })).status, 200);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "Work kept running with the beta switch off");
    assert.equal((await http(personalUrl + "/api/profiles")).body, null);
    const workReturns = starts(workUrl);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitForStart(workUrl, workReturns, "Work didn't come back with the beta switch on");
    // Off and straight back on: the old gateway exits before its replacement takes the port.
    const workStarts = starts(workUrl);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: false } })).status, 200);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitForStart(workUrl, workStarts, "Work didn't survive a quick off and on");
    assert.equal((await http(workUrl + "/api/settings", "GET", undefined, { cookie: password.cookie })).body.userName, "Work owner");

    await stop(gateway);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "Work survived the main gateway shutdown");
    await start();
    assert.equal((await http(personalUrl + "/api/settings")).body.userName, "Personal owner");
    assert.equal((await http(workUrl + "/api/settings", "GET", undefined, { cookie: password.cookie })).body.userName, "Work owner");
    assert.equal((await http(workUrl + "/api/rooms", "GET", undefined, { cookie: password.cookie })).body.rooms[0]?.name, "Work Room");
    assert.equal((await http(workUrl + "/api/vault", "GET", undefined, { cookie: password.cookie })).body.items[0]?.title, "Work Contact");

    // Regression: restart all gateways with the default T3 server down. Work still uses its own T3.
    await stop(gateway);
    await t3Personal.close();
    personalOnline = false;
    await start();
    const availability = (await http(personalUrl + "/api/profile-connections")).body.connections;
    assert.equal(availability.personal.status, "offline");
    assert.deepEqual([availability.work.status, availability.work.gateway], ["connected", "available"]);
    const workHeaders = { cookie: password.cookie };
    assert.equal((await http(workUrl + "/t3/.well-known/t3/environment", "GET", undefined, workHeaders)).body.environmentId, "test-work");

    // Regression: another environment appears at Work's address while its gateway stays running.
    const workPort = t3Work.port;
    await t3Work.close();
    const replacement: { path: string; credentialed: boolean }[] = [];
    t3Work = await startFakeT3(root, workPort, { environmentId: "replacement", observeRequest: request => replacement.push(request) });
    const status = (await http(personalUrl + "/api/profile-connections")).body.connections.work;
    assert.equal(status.status, "different-environment");
    assert.equal(status.gateway, "available");
    assert.equal((await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders)).status, 409);
    assert.equal((await http(workUrl + "/t3/api/auth/websocket-ticket/rpc", "POST", {}, workHeaders)).status, 409);
    assert.equal((await http(workUrl + "/api/adoptable-projects", "GET", undefined, workHeaders)).status, 409);
    const wsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${work.port}/t3/ws`, { headers: { ...workHeaders, host: new URL(workUrl).host } });
      ws.once("error", reject);
      ws.once("unexpected-response", (_, response) => { response.resume(); resolve(response.statusCode!); });
      ws.once("open", () => { ws.close(); reject(new Error("Replacement environment accepted a WebSocket")); });
    });
    assert.equal(wsStatus, 409);
    assert.ok(replacement.length > 0);
    assert.deepEqual(replacement.filter(entry => entry.credentialed), []);
    assert.deepEqual([...new Set(replacement.map(entry => entry.path))], ["/.well-known/t3/environment"]);

    await t3Work.close();
    t3Work = await startFakeT3(root, workPort, { environmentId: "test-work", observeRequest: watch });
    assert.equal((await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders)).body.authenticated, true);
    assert.ok(seenByOthers.length > 0, "the other environments saw no credentialed requests");
    assert.ok(!seenByOthers.some(value => value.includes(PERSONAL_TOKEN)), "Personal's T3 token reached another profile's T3 Code");

    // Mutual t3SecretsDir overlap guard across additional profiles (cannot overlap Lab's secrets dir).
    const overlapExtra = await http(personalUrl + "/api/profiles", "POST", {
      name: "Overlap",
      t3Url: `http://127.0.0.1:${t3Lab.port}`,
      token: "fixture-only",
      t3SecretsDir: path.join(labSecretsDir, "nested"),
    }, { origin: personalUrl });
    assert.equal(overlapExtra.status, 400);
    assert.match(overlapExtra.body.error, /overlap/i);

    // Edit connection settings (port, t3SecretsDir) + manual restart + permanent DELETE for archived profile.
    const nextLabPortReserve = await reservePort();
    await nextLabPortReserve.close();
    const newLabSecretsDir = path.join(root, "lab-secrets-2");
    const editedLab = await http(personalUrl + "/api/profiles/lab", "PATCH", {
      port: nextLabPortReserve.port,
      t3SecretsDir: newLabSecretsDir,
    }, { origin: personalUrl });
    assert.equal(editedLab.status, 200);
    const updatedLabEntry = editedLab.body.entries.find((p: { id: string }) => p.id === "lab");
    assert.equal(updatedLabEntry.port, nextLabPortReserve.port);
    assert.equal(updatedLabEntry.t3SecretsDir, newLabSecretsDir);
    await waitForStart(updatedLabEntry.url, 0, "Lab did not restart on new port");

    const labRestarts = starts(updatedLabEntry.url);
    const restartedLab = await http(personalUrl + "/api/profiles/lab/restart", "POST", {}, { origin: personalUrl });
    assert.equal(restartedLab.status, 200);
    await waitForStart(updatedLabEntry.url, labRestarts, "Lab did not come back after manual restart");

    // Non-archived profile cannot be deleted.
    assert.equal((await http(personalUrl + "/api/profiles/lab", "DELETE", undefined, { origin: personalUrl })).status, 400);
    // Archive then permanently delete.
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: true }, { origin: personalUrl })).status, 200);
    await waitFor(async () => !(await http(updatedLabEntry.url + "/api/health").catch(() => null)), "Archived Lab stayed open");
    const deletedLab = await http(personalUrl + "/api/profiles/lab", "DELETE", undefined, { origin: personalUrl });
    assert.equal(deletedLab.status, 200);
    assert.equal(deletedLab.body.entries.some((p: { id: string }) => p.id === "lab"), false);
    assert.equal(existsSync(path.join(root, "profiles", "lab")), false);

    // CLI subcommands (status, archive, restore, renew-token, remove) with SIGHUP hot reload.
    const cliStatus = await command("profile", "status", "--json");
    assert.equal(cliStatus.code, 0, cliStatus.output);
    const parsedCliStatus = JSON.parse(cliStatus.output);
    assert.equal(parsedCliStatus.work?.gateway, "available");

    const cliTokenFile = path.join(root, "cli-renew-token");
    await writeFile(cliTokenFile, "fixture-renewed\n");
    const cliRenew = await command("profile", "renew-token", "work", "--t3-token-file", cliTokenFile);
    assert.equal(cliRenew.code, 0, cliRenew.output);
    assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "fixture-renewed");
    // The CLI is done with the new token, so from here only Work's gateway sends it: SIGHUP must restart
    // that gateway on the renewed token, not leave it on the old one.
    if (process.platform !== "win32") {
      const sinceRenew = seenByOthers.length;
      await waitFor(async () => {
        await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders).catch(() => null);
        return seenByOthers.slice(sinceRenew).includes("Bearer fixture-renewed");
      }, "Work's gateway kept its old T3 token after CLI renew-token");
    }

    // Windows has no SIGHUP: the CLI says to restart, and here the API's sync stands in for that restart.
    const applyOnWindows = async (archived: boolean) => {
      if (process.platform !== "win32") return;
      assert.equal((await http(personalUrl + "/api/profiles/work", "PATCH", { archived }, { origin: personalUrl })).status, 200);
    };
    const cliArchive = await command("profile", "archive", "work");
    assert.equal(cliArchive.code, 0, cliArchive.output);
    await applyOnWindows(true);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "CLI archive did not stop Work");
    const workRestores = starts(workUrl);
    const cliRestore = await command("profile", "restore", "work");
    assert.equal(cliRestore.code, 0, cliRestore.output);
    await applyOnWindows(false);
    await waitForStart(workUrl, workRestores, "CLI restore did not restart Work");

    // Archived on disk but the running gateway never heard: its folder is still open, so it stays.
    await editProfile(root, personal.port, "work", { archived: true });
    await assert.rejects(removeProfile(root, personal.port, "work"), /still running/);
    assert.ok(existsSync(path.join(root, "profiles", "work")));

    assert.equal((await command("profile", "archive", "work")).code, 0);
    await applyOnWindows(true);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "CLI re-archive did not stop Work");
    // Only a running gateway can wait for Work's to stop, so while it runs the CLI defers to the app.
    const cliRemove = await command("profile", "remove", "work");
    assert.equal(cliRemove.code, 1);
    assert.match(cliRemove.output, /Manage profiles/);
    assert.ok(existsSync(path.join(root, "profiles", "work")));
    assert.equal((await http(personalUrl + "/api/profiles/work", "DELETE", undefined, { origin: personalUrl })).status, 200);
    assert.equal(readProfiles(root, personal.port).length, 0);
    assert.equal(existsSync(path.join(root, "profiles", "work")), false);

  } catch (error) {
    t.diagnostic(logs);
    throw error;
  } finally {
    await stop(gateway);
    await Promise.all([personalOnline ? t3Personal.close() : undefined, t3Work.close(), t3Lab.close()]);
  }
});

test("editProfile updates t3Token alongside name, supports t3Url changes, and enforces secrets isolation", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-edit-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const t3Primary = await startFakeT3(root, 0, { environmentId: "env-p", tokens: ["tok-p"] });
  const t3Work = await startFakeT3(root, 0, { environmentId: "env-w", tokens: ["tok-old", "tok-new"] });
  const t3Alt = await startFakeT3(root, 0, { environmentId: "env-alt", tokens: ["tok-alt"] });
  t.after(async () => { await Promise.all([t3Primary.close(), t3Work.close(), t3Alt.close()]); });

  // editProfile never binds these; they only need to differ (primary + 1 is the reserved tailnet port).
  const primaryPort = 41_000, workPort = 41_010, otherPort = 41_020;

  const otherSecrets = path.join(root, "other-secrets");
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-p",
    id: "other",
    name: "Other",
    port: otherPort,
    t3Url: `http://127.0.0.1:${t3Alt.port}`,
    token: "tok-alt",
    t3SecretsDir: otherSecrets,
  });

  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: workPort,
    t3Url: `http://127.0.0.1:${t3Work.port}`,
    token: "tok-old",
  });

  const updated = await editProfile(
    root,
    primaryPort,
    "work",
    { name: "Renamed", t3Token: "tok-new" },
    { primaryT3Url: `http://127.0.0.1:${t3Primary.port}`, primaryToken: "tok-p" },
  );
  assert.equal(updated?.name, "Renamed");
  assert.equal(updated?.t3Url, `http://127.0.0.1:${t3Work.port}`);
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-new");

  // A new T3 URL needs that environment's own token: the old one is never sent there.
  const seenByNext: string[] = [];
  const t3Next = await startFakeT3(root, 0, { environmentId: "env-next", tokens: ["tok-next", "tok-next-2"], observeRequest: request => {
    if (request.authorization) seenByNext.push(request.authorization);
  } });
  t.after(() => t3Next.close());
  const nextUrl = `http://127.0.0.1:${t3Next.port}`;
  const edit = { primaryT3Url: `http://127.0.0.1:${t3Primary.port}`, primaryToken: "tok-p" };
  await assert.rejects(editProfile(root, primaryPort, "work", { t3Url: nextUrl }, edit), /access token to change its URL/);
  assert.equal(seenByNext.length, 0);
  // The same address is no connection change and needs no token.
  await editProfile(root, primaryPort, "work", { t3Url: `http://127.0.0.1:${t3Work.port}/` }, edit);
  const moved = await editProfile(root, primaryPort, "work", { t3Url: nextUrl, t3Token: "tok-next" }, edit);
  assert.equal(moved?.t3Url, nextUrl);
  assert.equal(moved?.environmentId, "env-next");
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-next");
  assert.ok(!seenByNext.some(value => value.includes("tok-new")), "the old token reached the new environment");

  // Cannot edit connection settings on personal profile.
  await assert.rejects(
    editProfile(root, primaryPort, "personal", { port: workPort + 1 }),
    /Cannot edit connection settings/,
  );

  // Cannot overlap another profile's t3SecretsDir.
  await assert.rejects(
    editProfile(root, primaryPort, "work", { t3SecretsDir: path.join(otherSecrets, "sub") }),
    /overlap/,
  );
  // Nor sit inside another profile's folder, which goes when that profile is removed.
  await assert.rejects(
    editProfile(root, primaryPort, "work", { t3SecretsDir: path.join(root, "profiles", "other", "secrets") }),
    /overlap/,
  );
  // A rejected edit keeps the token it had: the new one is written only with the rest.
  await assert.rejects(editProfile(root, primaryPort, "work", { name: "", t3Token: "tok-next-2" }, edit), /names must be/);
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-next");
  // Another profile's environment is refused before anything is sent to it.
  const seenByAlt: string[] = [];
  const t3AltWatched = await startFakeT3(root, 0, { environmentId: "env-alt", tokens: ["tok-alt"], observeRequest: request => {
    if (request.authorization) seenByAlt.push(request.authorization);
  } });
  t.after(() => t3AltWatched.close());
  await assert.rejects(editProfile(root, primaryPort, "work", { t3Url: `http://127.0.0.1:${t3AltWatched.port}`, t3Token: "tok-alt" }, edit), /different T3 Code environment/);
  assert.deepEqual(seenByAlt, []);

  // Cannot remove non-archived profile.
  await assert.rejects(removeProfile(root, primaryPort, "work"), /Archive this profile/);
  await editProfile(root, primaryPort, "work", { archived: true });
  await removeProfile(root, primaryPort, "work");
  assert.equal(existsSync(path.join(root, "profiles", "work")), false);
  // Only that profile's own folder goes: the other profile and its custom secrets directory stay.
  await mkdir(otherSecrets, { recursive: true });
  assert.ok(existsSync(path.join(root, "profiles", "other")));
  assert.ok(existsSync(otherSecrets));
  assert.deepEqual((await readdir(path.join(root, "profiles"))).filter(name => name.startsWith(".removed-")), []);
  await assert.rejects(removeProfile(root, primaryPort, "personal"), /default profile cannot be removed/);
  await assert.rejects(removeProfile(root, primaryPort, "../other"), /Profile not found/);
});

test("startProfileGateways records backoff crash diagnostics, supports restart, and resolves stopAndWait cleanly", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-gw-diag-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const portRes = await reservePort();
  const primaryPort = portRes.port;
  await portRes.close();
  const t3PortRes = await reservePort();
  const t3Port = t3PortRes.port;
  await t3PortRes.close();

  // Primary T3 URL equals profile T3 URL so start() immediately fails with a deterministic error.
  const sameT3Url = `http://127.0.0.1:${t3Port}`;
  const profPortRes = await reservePort();
  const profPort = profPortRes.port;
  await profPortRes.close();

  const mgr = startProfileGateways({
    home: root,
    profiles: [{
      id: "broken",
      name: "Broken",
      port: profPort,
      t3Url: sameT3Url,
      environmentId: "env-broken",
    }],
    primaryPort,
    primaryT3Url: sameT3Url,
    staticDir: root,
  });
  t.after(() => mgr.stop());

  await waitFor(async () => Boolean(mgr.status().broken?.gatewayError), "Gateway diagnostic error was not recorded");
  const diag = mgr.status().broken;
  assert.match(diag?.gatewayError ?? "", /same T3 environment/);
  assert.ok(typeof diag?.retryInMs === "number" && diag.retryInMs > 0 && diag.retryInMs <= 5000);

  const conns = await profileConnections({
    home: root,
    profiles: [{
      id: "broken",
      name: "Broken",
      port: profPort,
      t3Url: sameT3Url,
      environmentId: "env-broken",
    }],
    current: "personal",
    t3Url: sameT3Url,
    token: "",
    gatewayStatus: mgr.status(),
  });
  assert.equal(conns.broken?.gateway, "unavailable");
  assert.match(conns.broken?.gatewayError ?? "", /same T3 environment/);
  assert.ok(typeof conns.broken?.retryInMs === "number");

  mgr.restart("broken");
  await waitFor(async () => Boolean(mgr.status().broken?.gatewayError), "Gateway diagnostic did not re-populate after restart");

  await mgr.stopAndWait("broken");
  assert.equal(mgr.status().broken, undefined);
});

test("shared-t3 profiles reuse the primary T3 environment; isolated profiles still cannot collide", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-shared-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const t3Primary = await startFakeT3(root, 0, { environmentId: "env-primary", tokens: ["tok-p", "tok-p2"] });
  const t3Other = await startFakeT3(root, 0, { environmentId: "env-other", tokens: ["tok-o"] });
  t.after(async () => { await Promise.all([t3Primary.close(), t3Other.close()]); });
  const primaryPort = 42_000;
  const primaryUrl = `http://127.0.0.1:${t3Primary.port}`;

  // An explicit token is used as-is, bound to the primary's URL and environment.
  const desk = await addProfile({
    home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p",
    id: "desk", name: "Desk", port: 42_010, isolation: "shared-t3", token: "tok-p",
  });
  assert.equal(desk.isolation, "shared-t3");
  assert.equal(desk.t3Url, primaryUrl);
  assert.equal(desk.environmentId, "env-primary");
  assert.equal(desk.t3SecretsDir, undefined, "a shared profile keeps secrets in its own folder");
  assert.equal((await readFile(path.join(root, "profiles", "desk", "t3-token"), "utf8")).trim(), "tok-p");

  // Without a token and without a t3 CLI to mint one, the primary's token is the fallback.
  const den = await addProfile({
    home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p",
    id: "den", name: "Den", port: 42_020, isolation: "shared-t3", t3Path: null,
  });
  assert.equal(den.environmentId, "env-primary");
  assert.equal((await readFile(path.join(root, "profiles", "den", "t3-token"), "utf8")).trim(), "tok-p");

  // With a t3 CLI, a dedicated per-profile token is minted instead.
  if (process.platform !== "win32") {
    const fakeT3 = path.join(root, "fake-t3.sh");
    await writeFile(fakeT3, "#!/bin/sh\necho minted-token-123\n", { mode: 0o700 });
    const lab = await addProfile({
      home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p",
      id: "lab", name: "Lab", port: 42_030, isolation: "shared-t3", t3Path: fakeT3,
    });
    assert.equal(lab.environmentId, "env-primary");
    assert.equal((await readFile(path.join(root, "profiles", "lab", "t3-token"), "utf8")).trim(), "minted-token-123");
  }

  // Several shared profiles coexist; IDs and ports stay unique.
  assert.deepEqual(readProfiles(root, primaryPort).map(p => p.id), ["desk", "den", ...(process.platform === "win32" ? [] : ["lab"])]);
  await assert.rejects(addProfile({
    home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p",
    id: "desk2", name: "Desk2", port: 42_010, isolation: "shared-t3", token: "tok-p2",
  }), /unused profile port/);

  // Isolated profiles still may not take the primary's (or a shared profile's) environment…
  await assert.rejects(addProfile({
    home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p",
    id: "solo", name: "Solo", port: 42_040, t3Url: primaryUrl, token: "tok-p2",
  }), /different T3 Code environment/);
  // …nor another profile's secrets directory, shared-t3 scopes included.
  await assert.rejects(addProfile({
    home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p",
    id: "solo", name: "Solo", port: 42_040, t3Url: `http://127.0.0.1:${t3Other.port}`, token: "tok-o",
    t3SecretsDir: path.join(root, "profiles", "desk", "t3-secrets"),
  }), /overlap/);

  // A legacy profiles.json without an isolation field loads as isolated.
  const legacyHome = path.join(root, "legacy");
  await mkdir(legacyHome, { recursive: true });
  await writeFile(path.join(legacyHome, "profiles.json"), JSON.stringify([{ id: "old", name: "Old", port: 42_050, t3Url: primaryUrl, environmentId: "env-old" }]));
  assert.equal(readProfiles(legacyHome, primaryPort)[0]?.isolation, undefined);
  assert.equal(profileDirectory(readProfiles(legacyHome, primaryPort), primaryPort, "personal", legacyHome).entries[1]?.isolation, "isolated");
  // A file mixing isolated and shared-t3 on one environment is refused.
  await writeFile(path.join(legacyHome, "profiles.json"), JSON.stringify([
    { id: "one", name: "One", port: 42_050, t3Url: primaryUrl, environmentId: "env-x" },
    { id: "two", name: "Two", port: 42_060, t3Url: primaryUrl, environmentId: "env-x", isolation: "shared-t3" },
  ]));
  assert.throws(() => readProfiles(legacyHome, primaryPort), /own T3 Code environment/);
});

test("editProfile locks a shared-t3 profile's isolation, T3 URL and secrets directory", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-shared-edit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const t3Primary = await startFakeT3(root, 0, { environmentId: "env-primary", tokens: ["tok-p"] });
  const t3Other = await startFakeT3(root, 0, { environmentId: "env-other", tokens: ["tok-o"] });
  t.after(async () => { await Promise.all([t3Primary.close(), t3Other.close()]); });
  const primaryPort = 42_100;
  const primaryUrl = `http://127.0.0.1:${t3Primary.port}`;
  const otherUrl = `http://127.0.0.1:${t3Other.port}`;
  await addProfile({ home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p", id: "desk", name: "Desk", port: 42_110, isolation: "shared-t3", token: "tok-p" });
  await addProfile({ home: root, primaryPort, primaryT3Url: primaryUrl, primaryToken: "tok-p", id: "solo", name: "Solo", port: 42_120, t3Url: otherUrl, token: "tok-o" });

  await assert.rejects(editProfile(root, primaryPort, "desk", { isolation: "isolated" }), /Profile isolation mode cannot be changed after creation/);
  await assert.rejects(editProfile(root, primaryPort, "solo", { isolation: "bogus" }), /Profile isolation mode cannot be changed after creation/);
  // Restating the same mode is not a change.
  await editProfile(root, primaryPort, "desk", { isolation: "shared-t3", name: "Desk Renamed" });
  await assert.rejects(editProfile(root, primaryPort, "desk", { t3Url: otherUrl, t3Token: "tok-x" }), /cannot change its T3 URL/);
  await assert.rejects(editProfile(root, primaryPort, "desk", { t3SecretsDir: path.join(root, "elsewhere") }), /cannot change its T3 secrets directory/);
  // The same URL is no change on a shared profile either.
  await editProfile(root, primaryPort, "desk", { t3Url: primaryUrl });
});

test("profileConnections reports enabled providers that are not ready, and fails open", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-unready-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const t3 = await startFakeT3(root, 0, {
    environmentId: "env-diag", tokens: ["tok-diag"],
    providers: [
      { instanceId: "codex", displayName: "Codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1" }] },
      { instanceId: "antigravity", displayName: "Antigravity", enabled: true, status: "needs-sign-in", message: "Sign in with Google to use Antigravity" },
      { instanceId: "claude", displayName: "Claude", enabled: false, status: "disabled" },
    ],
  });
  t.after(() => t3.close());
  const connections = await profileConnections({ home: root, profiles: [], current: "personal", t3Url: `http://127.0.0.1:${t3.port}`, token: "tok-diag" });
  assert.deepEqual(connections.personal?.unreadyProviders, [
    { id: "antigravity", name: "Antigravity", status: "needs-sign-in", message: "Sign in with Google to use Antigravity" },
  ]);
  // Unreachable T3: no providers reported, no throw.
  const spare = await reservePort();
  const deadPort = spare.port;
  await spare.close();
  const offline = await profileConnections({ home: root, profiles: [], current: "personal", t3Url: `http://127.0.0.1:${deadPort}`, token: "tok-diag" });
  assert.equal(offline.personal?.status, "offline");
  assert.equal(offline.personal?.unreadyProviders, undefined);
});

test("startProfileGateways verifies a shared-t3 profile against the primary environment", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-shared-gw-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const portRes = await reservePort();
  const primaryPort = portRes.port;
  await portRes.close();
  const t3Res = await reservePort();
  const deadT3Port = t3Res.port;
  await t3Res.close();
  const profRes = await reservePort();
  const profPort = profRes.port;
  await profRes.close();
  const deadUrl = `http://127.0.0.1:${deadT3Port}`;
  const mgr = startProfileGateways({
    home: root,
    profiles: [{ id: "desk", name: "Desk", port: profPort, t3Url: deadUrl, environmentId: "env-primary", isolation: "shared-t3" }],
    primaryPort,
    primaryT3Url: deadUrl,
    staticDir: root,
  });
  t.after(() => mgr.stop());
  // The primary environment cannot be verified while it is down, so the shared profile waits
  // (with a diagnostic) rather than starting against the wrong T3.
  await waitFor(async () => Boolean(mgr.status().desk?.gatewayError), "shared gateway diagnostic");
  assert.match(mgr.status().desk?.gatewayError ?? "", /primary T3 Code environment/);
});

test("withinAny keeps another profile's Bot folders out of adoptable projects", () => {
  const home = path.join(path.sep, "home", "threebot");
  const roots = [path.join(home, "bots"), path.join(home, "profiles")];
  assert.equal(withinAny(roots, path.join(home, "profiles", "work", "bots", "alpha")), true);
  assert.equal(withinAny(roots, path.join(home, "bots", "alpha")), true);
  assert.equal(withinAny(roots, path.join(home, "projects", "app")), false);
});
