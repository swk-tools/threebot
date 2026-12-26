import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { start } from "../src/service-worker.mts";
import type { AskedQuestion } from "../src/types.mts";
import { FakeSocket, fakeChrome, tick, until } from "./fake-chrome.mts";

const policy = { blockedHosts: [], selfHosts: [], localNames: [], localPorts: [] };
const bot = { slug: "ada", instance: "i-1", name: "Ada" };

async function setup(t: TestContext, { surface = true } = {}) {
  const chrome = fakeChrome();
  await chrome.api.storage.local.set({ state: { pairing: { address: "https://bots.example", deviceId: "d", token: "t" }, halted: null, bots: [] } });
  FakeSocket.all = [];
  const asked: AskedQuestion[] = [];
  const app = start({ surface: surface ? (question) => { if (question) asked.push(question); } : null, link: { socket: (url) => new FakeSocket(url) as unknown as WebSocket } });
  t.after(() => app.link.close());
  const socket = await until(() => FakeSocket.all[0]);
  socket.open();
  await until(() => socket.frames.length);
  socket.say({ type: "welcome", leases: [] });
  let seq = 0;
  const open = async (who = bot) => {
    const id = `c${++seq}`;
    socket.say({ type: "lease.open", id, leaseId: `lease${seq}`, bot: who, url: "https://site.example/", deadlineMs: 1000 });
    return id;
  };
  const result = (id: string) => until(() => socket.frames.find((frame) => frame.type === "result" && frame.id === id));
  return { chrome, app, socket, asked, open, result };
}

test("nothing runs before the policy", async (t) => {
  const ctx = await setup(t);
  const id = await ctx.open();
  assert.equal((await ctx.result(id)).error.code, "browser_error");
  assert.equal(ctx.chrome.tabs.size, 0);
  assert.equal(ctx.asked.length, 0);
});

test("with no panel every question is answered no, without making the gateway wait", async (t) => {
  const ctx = await setup(t, { surface: false });
  ctx.socket.say({ type: "policy", policy });
  const id = await ctx.open();
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
  assert.equal(ctx.chrome.tabs.size, 0);
  assert.ok(!ctx.socket.frames.some((frame) => frame.type === "waiting"));
});

test("a Bot is asked about once; a no holds for that instance only", async (t) => {
  const ctx = await setup(t);
  ctx.socket.say({ type: "policy", policy });
  let id = await ctx.open();
  await until(() => ctx.asked.length === 1);
  assert.ok(ctx.socket.frames.some((frame) => frame.type === "waiting" && frame.id === id));
  ctx.app.questions.answer(ctx.asked[0]!.id, false);
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
  id = await ctx.open();
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
  assert.equal(ctx.asked.length, 1, "not asked again for a while");
  id = await ctx.open({ ...bot, instance: "i-2" });
  await until(() => ctx.asked.length === 2);
  ctx.app.questions.answer(ctx.asked[1]!.id, true);
  assert.equal((await ctx.result(id)).ok, true);
  id = await ctx.open({ ...bot, instance: "i-2" });
  assert.equal((await ctx.result(id)).ok, true);
  assert.equal(ctx.asked.length, 2, "remembered");
  // Allowing a second instance of the same slug keeps the first one allowed too.
  id = await ctx.open({ ...bot, instance: "i-3" });
  await until(() => ctx.asked.length === 3);
  ctx.app.questions.answer(ctx.asked[2]!.id, true);
  assert.equal((await ctx.result(id)).ok, true);
  id = await ctx.open({ ...bot, instance: "i-2" });
  assert.equal((await ctx.result(id)).ok, true);
  assert.equal(ctx.asked.length, 3, "earlier instance still remembered");
});

test("a lost socket cancels the question and opens nothing", async (t) => {
  const ctx = await setup(t);
  ctx.socket.say({ type: "policy", policy });
  await ctx.open();
  await until(() => ctx.asked.length === 1);
  ctx.socket.shut(1001);
  await tick(20);
  assert.equal(ctx.app.questions.current(), null);
  assert.equal(ctx.chrome.tabs.size, 0);
});

test("a lost socket cuts off a command that is running", async (t) => {
  const ctx = await setup(t);
  ctx.socket.say({ type: "policy", policy });
  const id = await ctx.open();
  await until(() => ctx.asked.length === 1);
  ctx.app.questions.answer(ctx.asked[0]!.id, true);
  const { lease } = await ctx.result(id);
  const tabs = ctx.chrome.tabs.size;
  ctx.socket.say({ type: "cmd", id: "x", leaseId: lease.leaseId, epoch: 1, command: { op: "closeTab", tabId: lease.tabs[0].tabId }, deadlineMs: 1000 });
  // Closing needs no address policy, which also goes with the socket: only the cancellation stops it.
  ctx.socket.shut(1001);
  await tick(50);
  assert.equal(ctx.chrome.tabs.size, tabs);
});

test("after welcome, the group that loses a tab reports before the one that gains it (ARGUS-29)", async (t) => {
  const c = fakeChrome();
  const url = "https://site.example/";
  for (let i = 0; i < 3; i++) c.add(1, url);
  c.tabs.get(1)!.groupId = 10;
  c.tabs.get(2)!.groupId = c.tabs.get(3)!.groupId = 20;
  const record = (leaseId: string, tabGroupId: number, ids: number[]) => ({ leaseId, bot, epoch: 1, control: "bot", tabGroupId, tabs: ids.map((tabId) => ({ tabId, origin: "https://site.example" })), ownTabs: ids });
  await c.api.storage.session.set({ leases: [record("a", 10, [1]), record("b", 20, [2, 3])] });
  await c.api.storage.local.set({ state: { pairing: { address: "https://bots.example", deviceId: "d", token: "t" }, halted: null, bots: [] } });
  FakeSocket.all = [];
  const app = start({ link: { socket: (u) => new FakeSocket(u) as unknown as WebSocket } });
  t.after(() => app.link.close());
  const socket = await until(() => FakeSocket.all[0]);
  socket.open();
  await until(() => socket.frames.length);
  c.tabs.get(3)!.groupId = 10;
  await app.leases.sync();
  socket.say({ type: "welcome", leases: ["a", "b"] });
  await tick(50);
  const sent = socket.frames.filter((frame) => frame.type === "lease.update").map((frame) => [frame.lease.leaseId, frame.lease.tabs.map((tab: { tabId: number }) => tab.tabId)]);
  assert.deepEqual(sent, [["b", [2]], ["a", [1, 3]]]);
});
