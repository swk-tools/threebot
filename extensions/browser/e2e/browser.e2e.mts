// End to end, in a real Chromium against the real bridge. Needs a display (xvfb-run) and CHROME:
//   CHROME=/path/to/chrome xvfb-run -a node --test extensions/browser/e2e/browser.e2e.mts
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { BOT, intruder, launch, sleep, until, type Harness, type Pages } from "./harness.mts";

const RED = 'style="background:#f00;color:#f00;border:0;width:150px;height:20px"';
const pages: Pages = {
  "/form": () => `<label>Name <input id=name></label><button onclick="document.title='hello '+document.getElementById('name').value">Greet</button>
    <label>Password <input type=password id=pw value=hunter2secret></label>
    <label>Card <input autocomplete=cc-number value=4111111111111111></label><button onclick="pw.type='text'">Show</button>`,
  "/other-window": () => `<h1>mine</h1>`,
  "/deep": (o) => `<div id=host></div><div style="height:1200px"></div><iframe src="${o.b}/mid" style="width:500px;height:260px"></iframe>
    <select id=list aria-label=Fruit><option>Apple</option><option>Banana</option><option>Cherry</option></select>
    <select multiple aria-label=Colors id=colors><option>Red</option><option>Green</option><option>Blue</option></select>
    <script>host.attachShadow({mode:'closed'}).innerHTML='<button onclick="document.title=\\'shadow\\'">Shadow</button>';</script>`,
  "/mid": (o) => `<iframe src="${o.a}/leaf" style="margin:30px;width:320px;height:150px"></iframe>`,
  "/leaf": () => `<button onclick="this.textContent='Clicked leaf'">Leaf</button><input aria-label=LeafInput onkeydown="if(event.key==='Enter')this.value+='!'">`,
  "/covered": (o) => `<button id=under style="position:absolute;top:20px;left:20px" onclick="document.title='under'">Under</button>
    <div style="position:absolute;top:0;left:0;width:200px;height:80px;background:#ccc">overlay</div>
    <iframe src="${o.b}/leaf" style="position:absolute;top:120px;left:0;width:300px;height:100px"></iframe>
    <div style="position:absolute;top:120px;left:0;width:300px;height:100px">veil</div>`,
  "/framer": (o) => `<h1>framer</h1><iframe src="${o.gateway}/" width=300 height=100 style="position:absolute;left:0;top:100px;border:0"></iframe>
    <button style="position:absolute;left:40px;top:130px;pointer-events:none;opacity:0">Innocent</button>
    <iframe srcdoc="<p>own frame</p>" style="position:absolute;top:300px"></iframe>`,
  "/pay": () => `<form method=post action=/pay onsubmit="event.preventDefault();window.paid=(window.paid||0)+1"><input aria-label=Amount name=amount><button id=pay>Pay now</button></form>
    <a href=/other-window target=_blank>Newtab</a>`,
  "/hidden": () => `<button onclick="window.clicks=(window.clicks||0)+1">Count</button><div style="height:4000px"></div>`,
  "/redact": (o) => `<input type=password value=x ${RED}><div style="margin-left:500px"><input autocomplete=cc-number value=1 ${RED}></div>
    <iframe src="${o.b}/redframe" style="margin-left:150px;width:300px;height:80px"></iframe>
    <iframe src="/redframe" style="width:300px;height:80px"></iframe>
    <iframe src="${o.b}/redframe" style="width:300px;height:80px;transform:rotate(4deg)"></iframe><div style="height:2000px"></div>`,
  "/redframe": () => `<input type=password value=x ${RED}>`,
  "/dialogs": () => `<button onclick="alert('Saved!');document.title='after alert'">Alert</button>
    <button onclick="document.title='confirm '+confirm('Really go on?')">Ask</button>
    <button onclick="document.title='prompt '+prompt('Your name?')">Prompt</button>`,
  "/leave": () => `<button onclick="onbeforeunload=(e)=>{e.preventDefault();e.returnValue='x'}">Arm</button>`,
  "/plain": () => `<button onclick="document.title='plain'">Plain</button>`,
};

let h: Harness;
before(async () => {
  h = await launch(pages, { extensions: [intruder] });
  await h.pair();
});
after(() => h?.close());
afterEach(async () => {
  await h.sw("Object.assign(e2e.auto, { bot: true, action: null, dialog: null })");
  await h.sw("e2e.app.leases.stopAll()");
});

const title = (match: string) => h.inPage<string>(match, "document.title");
const question = () => until(() => h.sw<{ id: string; type: string; kind?: string; label?: string } | null>("e2e.app.questions.current()"), "a question");
const answer = (id: string, yes: boolean) => h.sw(`e2e.app.questions.answer(${JSON.stringify(id)}, ${yes})`);
const tabIds = async (lease: string) => {
  const status = await h.bridge.status(BOT);
  assert.ok(status.ok);
  return status.groups.find((group) => group.lease === lease)?.tabs.map((entry) => entry.tab).sort((x, y) => x - y) ?? [];
};

test("E1: opens in its own unfocused window, reads, types, clicks, takes a picture and closes", async () => {
  await h.sw(`chrome.tabs.create({ url: "${h.origins.a}/other-window" })`);
  const lease = await h.open(`${h.origins.a}/form?e1`);
  const windows = await h.sw<Array<{ tabs: Array<{ url: string; groupId: number; active: boolean }> }>>("chrome.windows.getAll({ populate: true })");
  const own = windows.find((window) => window.tabs.some((tab) => tab.url.includes("?e1")))!;
  assert.equal(own.tabs.length, 1, "a window of its own");
  assert.ok(own.tabs[0]!.groupId >= 0 && own.tabs[0]!.active);

  const page = await h.snapshot(lease);
  assert.match(page, /textbox "Password" \[ref=e\d+\] \[protected\]/);
  assert.doesNotMatch(page, /hunter2|4111/);
  assert.equal(h.code(await h.act(lease, { type: "type", ref: h.ref(page, /textbox "Name"/), text: "Grace" })), "ok");
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Greet"/) })), "ok");
  assert.equal(await title("?e1"), "hello Grace");
  assert.equal(h.code(await h.act(lease, { type: "type", ref: h.ref(page, /textbox "Password"/), text: "x" })), "sensitive_field");
  assert.equal(h.code(await h.act(lease, { type: "press", ref: h.ref(page, /textbox "Password"/), key: "a" })), "sensitive_field");

  // A "show password" button doesn't unprotect the field.
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Show"/) })), "ok");
  const shown = await h.snapshot(lease);
  assert.doesNotMatch(shown, /hunter2/);
  assert.equal(h.code(await h.act(lease, { type: "type", ref: h.ref(shown, /textbox "Password"/), text: "x" })), "sensitive_field");

  const shot = await h.ok({ op: "screenshot", lease });
  assert.equal((shot.data as { mimeType: string }).mimeType, "image/jpeg");
  await h.ok({ op: "close", lease });
  await until(async () => !(await h.targets()).some((target) => target.url.includes("?e1")), "the Bot's tab to close");
});

test("E2: shadow DOM, nested out-of-process frames, lists, keys and covered elements", async () => {
  // Enter in a field outside a form may send something, so it asks: allowed here.
  await h.sw("e2e.auto.action = true");
  const lease = await h.open(`${h.origins.a}/deep?e2`);
  let page = await until(async () => {
    const text = await h.snapshot(lease);
    return /button "Leaf"/.test(text) ? text : null;
  }, "nested leaf frame to load");
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Shadow"/) })), "ok");
  assert.equal(await title("?e2"), "shadow");
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Leaf"/) })), "ok");
  assert.equal(h.code(await h.act(lease, { type: "type", ref: h.ref(page, /textbox "LeafInput"/), text: "deep" })), "ok");
  assert.equal(h.code(await h.act(lease, { type: "press", key: "Enter", ref: h.ref(page, /textbox "LeafInput"/) })), "ok");
  page = await h.snapshot(lease);
  assert.match(page, /Clicked leaf/);
  assert.match(page, /textbox "LeafInput".*: deep!/);

  // Clear and retype, then select all and delete with keys.
  const leaf = h.ref(page, /textbox "LeafInput"/);
  assert.equal(h.code(await h.act(lease, { type: "type", ref: leaf, text: "again", clear: true })), "ok");
  assert.equal(h.code(await h.act(lease, { type: "press", ref: leaf, key: "ControlOrMeta+a" })), "ok");
  assert.equal(h.code(await h.act(lease, { type: "press", ref: leaf, key: "Backspace" })), "ok");
  assert.doesNotMatch(await h.snapshot(lease), /again/);

  page = await h.snapshot(lease);
  assert.equal(h.code(await h.act(lease, { type: "select", ref: h.ref(page, /combobox "Fruit"/), values: ["Cherry"] })), "ok");
  assert.equal(await h.inPage("?e2", "list.value"), "Cherry");
  assert.equal(h.code(await h.act(lease, { type: "select", ref: h.ref(page, /combobox "Fruit"/), values: ["Kiwi"] })), "invalid_arguments");
  assert.equal(h.code(await h.act(lease, { type: "select", ref: h.ref(page, /listbox "Colors"/), values: ["Red", "Blue"] })), "ok");
  assert.equal(await h.inPage("?e2", "[...colors.selectedOptions].map((o) => o.value).join()"), "Red,Blue");

  const covered = await h.open(`${h.origins.a}/covered?e2b`);
  const under = await until(async () => {
    const text = await h.snapshot(covered);
    return /button "Leaf"/.test(text) ? text : null;
  }, "covered leaf frame to load");
  assert.equal(h.code(await h.act(covered, { type: "click", ref: h.ref(under, /button "Under"/) })), "obscured");
  assert.equal(h.code(await h.act(covered, { type: "click", ref: h.ref(under, /button "Leaf"/) })), "obscured", "a veil over an out-of-process frame");
  assert.equal(await title("?e2b"), "");
});

// The framed gateway is another port of the same site in one case and a frame in another process in the other.
for (const [name, origin, query] of [["same process", "a", "e3"], ["out of process", "b", "e3x"]] as const) {
  test(`E3: a page that frames Threebot can't read it, click it, type into it or photograph it (ADA-05, ${name})`, async () => {
    const lease = await h.open(`${h.origins[origin]}/framer?${query}`);
    await sleep(500);
    const page = await h.snapshot(lease);
    assert.match(page, /iframe \[blocked\]/);
    assert.match(page, /own frame/);
    assert.doesNotMatch(page, /Threebot|Allow Bot/);
    assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Innocent"/) })), "url_blocked");
    assert.equal(h.code(await h.act(lease, { type: "scroll", ref: h.ref(page, /button "Innocent"/), deltaY: 50 })), "url_blocked");
    // With the focus on the framed page or on its button, no key reaches it.
    await h.inPage(`?${query}`, "document.querySelector('iframe').focus()");
    await h.snapshot(lease);
    for (const key of ["Enter", "Tab", "Escape", "a"]) assert.equal(h.code(await h.act(lease, { type: "press", key })), "url_blocked", key);
    assert.equal(await h.inPage(h.origins.gateway, "document.title").catch(() => ""), "");
    const shot = await h.ok({ op: "screenshot", lease });
    assert.equal(await h.sw(`e2e.redPixels(${JSON.stringify((shot.data as { base64: string }).base64)})`), 0);
  });
}

test("E4: pasting is refused (ADA-06)", async () => {
  const lease = await h.open(`${h.origins.a}/form?e4`);
  const page = await h.snapshot(lease);
  for (const key of ["Control+v", "Meta+c", "ControlOrMeta+x", "Shift+Insert"]) {
    assert.equal(h.code(await h.act(lease, { type: "press", ref: h.ref(page, /textbox "Name"/), key })), "invalid_arguments", key);
  }
});

test("E5: nothing reaches a tab that isn't visible, not even later (ADA-07)", async () => {
  const lease = await h.open(`${h.origins.a}/hidden?e5`);
  const page = await h.snapshot(lease);
  const [tabId] = await tabIds(lease);
  // The person brings a tab of their own to the Bot's window.
  const mine = await h.sw<number>(`chrome.tabs.get(${tabId}).then((tab) => chrome.tabs.create({ windowId: tab.windowId, url: "about:blank", active: true })).then((tab) => tab.id)`);
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Count"/) })), "tab_hidden");
  assert.equal(h.code(await h.act(lease, { type: "scroll", deltaY: 300 })), "tab_hidden");
  assert.equal(h.code(await h.run({ op: "screenshot", lease })), "tab_hidden");
  await h.sw(`chrome.tabs.update(${tabId}, { active: true })`);
  await sleep(700);
  assert.deepEqual(await h.inPage("?e5", "[window.clicks ?? 0, scrollY]"), [0, 0]);
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Count"/) })), "ok");
  assert.equal(await h.inPage("?e5", "window.clicks"), 1);
  await h.sw(`chrome.tabs.remove(${mine})`);
});

test("E6: another extension's frame stops the debugger; navigating away recovers", async () => {
  const lease = await h.open(`${h.origins.a}/plain?e6`);
  await h.snapshot(lease);
  assert.equal(h.code(await h.act(lease, { type: "navigate", url: `${h.origins.a}/plain?intrude` })), "ok");
  await sleep(500);
  const blocked = await h.run({ op: "snapshot", lease });
  assert.equal(h.code(blocked), "extension_iframe_blocked");
  assert.equal(h.code(await h.act(lease, { type: "navigate", url: `${h.origins.a}/plain?clean` })), "ok");
  const page = await h.snapshot(lease);
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Plain"/) })), "ok");
  assert.equal(await title("?clean"), "plain");
});

test("E7: paying asks first; no means no, and a button renamed during the question is stale", async () => {
  const lease = await h.open(`${h.origins.a}/pay?e7`);
  let page = await h.snapshot(lease);
  const pay = () => h.act(lease, { type: "click", ref: h.ref(page, /button "Pay now"/) });
  let running = pay();
  let asked = await question();
  assert.deepEqual([asked.type, asked.kind, asked.label], ["action", "pay", "Pay now"]);
  await answer(asked.id, false);
  assert.equal(h.code(await running), "refused_by_user");
  assert.equal(await h.inPage("?e7", "window.paid ?? 0"), 0);

  running = pay();
  asked = await question();
  await h.inPage("?e7", "document.getElementById('pay').textContent = 'Pay 900 now'");
  await answer(asked.id, true);
  assert.equal(h.code(await running), "stale_ref");
  assert.equal(await h.inPage("?e7", "window.paid ?? 0"), 0);

  page = await h.snapshot(lease);
  running = h.act(lease, { type: "click", ref: h.ref(page, /button "Pay 900 now"/) });
  await answer((await question()).id, true);
  assert.equal(h.code(await running), "ok");
  assert.equal(await h.inPage("?e7", "window.paid"), 1);

  // Enter in a POST form asks too.
  running = h.act(lease, { type: "press", key: "Enter", ref: h.ref(page, /textbox "Amount"/) });
  await answer((await question()).id, false);
  assert.equal(h.code(await running), "refused_by_user");

  // A link that opens a tab: it joins the group and is the Bot's to close.
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /link "Newtab"/) })), "ok");
  await until(async () => (await tabIds(lease)).length === 2, "the new tab in the group");
});

test("E9: taking control cuts a command off, and handing back asks for a new snapshot", async () => {
  const lease = await h.open(`${h.origins.a}/pay?e9`);
  let page = await h.snapshot(lease);
  const running = h.act(lease, { type: "click", ref: h.ref(page, /button "Pay now"/) });
  await question();
  await h.sw(`e2e.app.leases.setControl(${JSON.stringify(lease)}, "human")`);
  assert.equal(h.code(await running), "human_in_control");
  assert.equal(h.code(await h.run({ op: "snapshot", lease })), "human_in_control");
  await h.sw(`e2e.app.leases.setControl(${JSON.stringify(lease)}, "bot")`);
  await sleep(200);
  assert.equal(h.code(await h.act(lease, { type: "scroll", deltaY: 1 })), "snapshot_required");
  page = await h.snapshot(lease);
  assert.equal(await h.inPage("?e9", "window.paid ?? 0"), 0);
});

test("E11: tabs moved between groups and groups moved between windows stay with the right lease", async () => {
  const one = await h.open(`${h.origins.a}/plain?e11a`);
  const two = await h.open(`${h.origins.a}/plain?e11b`);
  await h.ok({ op: "open", lease: one, url: `${h.origins.a}/plain?e11c` });
  const [a1, a2] = await tabIds(one);
  const [b1] = await tabIds(two);
  await h.sw(`e2e.app.leases.addTab(${JSON.stringify(two)}, ${a2})`);
  await until(async () => (await tabIds(two)).length === 2, "the move");
  assert.deepEqual([await tabIds(one), await tabIds(two)], [[a1], [a2!, b1!].sort((x, y) => x - y)]);
  // A whole group to another window: same group, same lease.
  await h.sw(`(async () => {
    const tab = await chrome.tabs.get(${a1});
    const window = await chrome.windows.create({ focused: false });
    await chrome.tabGroups.move(tab.groupId, { windowId: window.id, index: -1 });
  })()`);
  await sleep(900);
  assert.deepEqual(await tabIds(one), [a1]);
  await h.snapshot(one, a1);

  // The person's own tab, dragged in, is never closed by the Bot.
  const mine = await h.sw<number>(`chrome.tabs.create({ url: "${h.origins.a}/other-window?mine" }).then((tab) => tab.id)`);
  await h.sw(`e2e.app.leases.addTab(${JSON.stringify(one)}, ${mine})`);
  await until(async () => (await tabIds(one)).includes(mine), "the shared tab");
  await h.ok({ op: "close", lease: one, tab: mine });
  assert.equal((await h.sw<{ groupId: number }>(`chrome.tabs.get(${mine})`)).groupId, -1);
  await h.sw(`e2e.app.leases.addTab(${JSON.stringify(two)}, ${mine})`);
  await h.ok({ op: "close", lease: two });
  await sleep(500);
  assert.ok(await h.sw(`chrome.tabs.get(${mine}).then(() => true, () => false)`));
  await h.sw(`chrome.tabs.remove(${mine})`);
});

test("E12: alerts close, confirms ask the person, prompts and stray dialogs are cancelled", async () => {
  const lease = await h.open(`${h.origins.a}/dialogs?e12`);
  const page = await h.snapshot(lease);
  const click = (name: string) => h.act(lease, { type: "click", ref: h.ref(page, new RegExp(`button "${name}"`)) });
  const notes = (result: Awaited<ReturnType<typeof click>>) => result.ok ? String((result.data as { text?: string }).text) : h.code(result);
  assert.match(notes(await click("Alert")), /alert: "Saved!"/);
  assert.equal(await title("?e12"), "after alert");

  let running = click("Ask");
  await answer((await question()).id, true);
  assert.match(notes(await running), /The user accepted/);
  assert.equal(await title("?e12"), "confirm true");
  running = click("Ask");
  await answer((await question()).id, false);
  assert.match(notes(await running), /cancelled/);
  assert.equal(await title("?e12"), "confirm false");
  assert.match(notes(await click("Prompt")), /cancelled/);
  assert.equal(await title("?e12"), "prompt null");

  const leave = await h.open(`${h.origins.a}/leave?e12b`);
  const armed = await h.snapshot(leave);
  assert.equal(h.code(await h.act(leave, { type: "click", ref: h.ref(armed, /button "Arm"/) })), "ok");
  assert.equal(h.code(await h.act(leave, { type: "navigate", url: `${h.origins.a}/plain?left` })), "ok");
  await until(async () => (await h.targets()).some((target) => target.url.includes("?left")), "the navigation");
});

test("E10: the group survives the service worker being stopped", { timeout: 90_000 }, async () => {
  const lease = await h.open(`${h.origins.a}/plain?e10`);
  await h.snapshot(lease);
  await h.killWorker();
  await until(() => h.sw<boolean>("e2e.app.link.online()"), "the worker to wake and reconnect", 60_000);
  const page = await h.snapshot(lease);
  assert.equal(h.code(await h.act(lease, { type: "click", ref: h.ref(page, /button "Plain"/) })), "ok");
  assert.equal(await title("?e10"), "plain");
});

test("E8: no sensitive pixel survives, under page zoom", async () => {
  const lease = await h.open(`${h.origins.a}/redact?e8`);
  await sleep(700);
  const [tabId] = await tabIds(lease);
  for (const zoom of [1, 1.5, 0.67]) {
    await h.sw(`chrome.tabs.setZoom(${tabId}, ${zoom})`);
    await sleep(700);
    const shot = await h.ok({ op: "screenshot", lease });
    assert.equal(await h.sw(`e2e.redPixels(${JSON.stringify((shot.data as { base64: string }).base64)})`), 0, `zoom ${zoom}`);
  }
  await h.sw(`chrome.tabs.setZoom(${tabId}, 1)`);
});

test("E8: nor with a display scale of 2", async () => {
  const hidpi = await launch(pages, { flags: ["--force-device-scale-factor=2"] });
  try {
    await hidpi.pair();
    const lease = await hidpi.open(`${hidpi.origins.a}/redact?e8b`);
    await sleep(700);
    const shot = await hidpi.ok({ op: "screenshot", lease });
    assert.equal(await hidpi.sw(`e2e.redPixels(${JSON.stringify((shot.data as { base64: string }).base64)})`), 0);
  } finally {
    await hidpi.close();
  }
});
