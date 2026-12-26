import assert from "node:assert/strict";
import { test } from "node:test";
import { RETRY_ALARM, createGatewayLink, gatewayAddress } from "../src/gateway-link.mts";
import type { LocalState } from "../src/types.mts";
import { FakeSocket, fakeChrome, tick, until } from "./fake-chrome.mts";

const paired = (): LocalState => ({ pairing: { address: "https://bots.example", deviceId: "dev", token: "tok" }, halted: null, bots: [{ slug: "ada", instance: "i", name: "Ada" }] });

function setup(state: LocalState = paired(), version = "0.0.1") {
  const chrome = fakeChrome();
  FakeSocket.all = [];
  const seen = { unpaired: 0, dropped: 0, welcomed: [] as string[][] };
  let stored = state;
  const link = createGatewayLink({
    version, label: "Test",
    load: async () => stored,
    save: async (next) => { stored = next; },
    leases: async () => [],
    onWelcome: (kept) => seen.welcomed.push(kept),
    onCommand: () => {},
    onDrop: () => { seen.dropped++; },
    onUnpaired: () => { seen.unpaired++; },
    socket: (url) => new FakeSocket(url) as unknown as WebSocket,
    random: () => 0,
  });
  async function connect() {
    await link.ensure();
    const socket = FakeSocket.all.at(-1)!;
    socket.open();
    await until(() => socket.frames.length);
    socket.say({ type: "welcome", leases: [] });
    return socket;
  }
  return { link, chrome, seen, connect, state: () => stored };
}

test("only https, or http to this computer", () => {
  assert.equal(gatewayAddress("bots.example/path?x=1"), "https://bots.example");
  assert.equal(gatewayAddress("http://127.0.0.1:8890/"), "http://127.0.0.1:8890");
  assert.equal(gatewayAddress("http://localhost:8890"), "http://localhost:8890");
  for (const bad of ["http://192.168.1.9:8890", "http://bots.example", "ws://bots.example", "https://user:pw@bots.example", "", "http://127.0.0.1.evil.example"]) {
    assert.equal(gatewayAddress(bad), null, bad);
  }
});

test("says hello, keeps the policy only while connected and retries a plain close", async (t) => {
  const ctx = setup();
  t.after(() => ctx.link.close());
  const socket = await ctx.connect();
  assert.equal(socket.url, "wss://bots.example/api/browser-bridge/ws");
  assert.equal(socket.frames[0].type, "hello");
  assert.equal(ctx.link.policy(), null, "nothing runs before the policy arrives");
  socket.say({ type: "policy", policy: { blockedHosts: ["a.example"], selfHosts: [], localNames: [], localPorts: [] } });
  assert.deepEqual(ctx.link.policy()?.blockedHosts, ["a.example"]);
  assert.ok(ctx.chrome.alarms.has(RETRY_ALARM));
  socket.shut(1001);
  assert.equal(ctx.link.policy(), null);
  assert.equal(ctx.seen.dropped, 1);
  await until(() => FakeSocket.all.length === 2);
});

for (const [code, halted, forgets] of [[4401, "unpaired", true], [4403, "revoked", true], [4426, "outdated", false], [4409, "replaced", false]] as const) {
  test(`close ${code} stops retrying (${halted})`, async (t) => {
    const ctx = setup();
    t.after(() => ctx.link.close());
    (await ctx.connect()).shut(code);
    await until(() => ctx.state().halted === halted);
    assert.equal(ctx.state().pairing === null, forgets);
    assert.equal(ctx.state().bots.length, forgets ? 0 : 1);
    assert.equal(ctx.seen.unpaired, forgets ? 1 : 0);
    assert.ok(!ctx.chrome.alarms.has(RETRY_ALARM));
    await ctx.link.ensure();
    await tick(20);
    assert.equal(FakeSocket.all.length, 1);
  });
}

test("`replaced` comes back only when asked, and `outdated` with another version", async (t) => {
  const replaced = setup({ ...paired(), halted: "replaced" });
  t.after(() => replaced.link.close());
  await replaced.link.ensure();
  assert.equal(FakeSocket.all.length, 0);
  await replaced.link.resume();
  assert.equal(FakeSocket.all.length, 1);
  const same = setup({ ...paired(), halted: "outdated", haltedVersion: "0.0.1" });
  await same.link.ensure();
  assert.equal(FakeSocket.all.length, 0);
  const newer = setup({ ...paired(), halted: "outdated", haltedVersion: "0.0.1" }, "0.0.2");
  t.after(() => newer.link.close());
  await newer.link.ensure();
  assert.equal(FakeSocket.all.length, 1);
});

test("pairing: a wrong code says so; a good one is saved, forgets the allowed Bots and says hello on the same socket", async (t) => {
  const ctx = setup({ pairing: null, halted: null, bots: [{ slug: "old", instance: "i", name: "Old" }] });
  t.after(() => ctx.link.close());
  assert.deepEqual(await ctx.link.pair("http://bots.example", "x"), { ok: false, error: "address" });
  const wrong = ctx.link.pair("bots.example", "BAD");
  FakeSocket.all.at(-1)!.open();
  FakeSocket.all.at(-1)!.shut(4401);
  assert.deepEqual(await wrong, { ok: false, error: "code" });
  const good = ctx.link.pair("bots.example", "GOOD");
  const socket = FakeSocket.all.at(-1)!;
  socket.open();
  assert.deepEqual(socket.frames, [{ v: 1, type: "pair", code: "GOOD", label: "Test" }]);
  socket.say({ type: "paired", deviceId: "d2", token: "t2" });
  assert.deepEqual(await good, { ok: true });
  assert.deepEqual(ctx.state(), { pairing: { address: "https://bots.example", deviceId: "d2", token: "t2" }, halted: null, bots: [] });
  assert.equal(socket.frames[1].type, "hello");
});
