import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { buildOnce, domWindow } from "./support.mts";

// The Bot skills section and the two write actions, driven through real React in happy-dom.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://skills-sync.test", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "skills-sync-test", resolveId: (id) => id.endsWith("virtual:skills-sync") ? "\0skills-sync" : undefined,
    load: (id) => id === "\0skills-sync" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { SkillsView } from ${JSON.stringify(`${src}components/SkillsView.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:skills-sync", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const testDir = await mkdtemp(join(tmpdir(), "bot-skills-sync-view-"));
for (const output of bundle.output) { const file = join(testDir, output.fileName); await mkdir(dirname(file), { recursive: true }); await writeFile(file, output.type === "chunk" ? output.code : output.source); }
const testEntry = join(testDir, "entry.mjs");
const { createElement: h, act, createRoot, SkillsView, useApp, t3 } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true, force: true, maxRetries: 5 }); });

const bot = (slug = "alpha", extra = {}) => ({ slug, name: slug === "alpha" ? "Alpha" : "Beta", mainThreadId: "main", projectId: null, workspaceRoot: slug === "alpha" ? "/lab" : "/elsewhere", model: { instanceId: "codex", model: "example" }, shape: "sphere", color: "teal", createdAt: "2026-01-01", ...extra });
const answer = (body) => Response.json(body);
const syncedTargets = (slug) => [
  { root: ".agents/skills", destination: `.agents/skills/${slug}`, status: "synced" },
  { root: ".claude/skills", destination: `.claude/skills/${slug}`, status: "synced" },
];
const canonical = (slug, targets = syncedTargets(slug), extra = {}) => ({ slug, title: `${slug[0].toUpperCase()}${slug.slice(1)} skill`, description: `${slug} does things.`, targets, ...extra });
const found = (folder, name, extra = {}) => ({ name, title: `${name[0].toUpperCase()}${name.slice(1)} skill`, description: "", folder, path: `${folder}/${name}/SKILL.md`, ...extra });
const workspaceState = ({ skills = [], canonical: canonicalSkills = [], manifestError = false, incomplete = false } = {}) => ({ available: true, skills, incomplete, canonical: canonicalSkills, manifestError });
const writes = (state, extra = {}) => ({ ...workspaceState(state), ...extra });

let root: any, host: any, requests: any[], reply: any, rpc: any, providerCalls: string[];
beforeEach(() => {
  requests = [];
  providerCalls = [];
  reply = () => new Response("{}", { status: 404 });
  rpc = async (method) => {
    if (method === "server.getConfig") return { providers: [] };
    if (method === "server.refreshProviders") { providerCalls.push(method); return { providers: [] }; }
    return null;
  };
  t3.call = async (method) => rpc(method);
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
  globalThis.fetch = async (url: string, init: RequestInit = {}) => { requests.push({ url: String(url), method: init.method ?? "GET", body: init.body }); return reply(String(url), init); };
  useApp.setState({
    bots: { alpha: bot() }, selected: "alpha", threads: {}, threadData: {}, projects: {}, providers: [], tasks: [],
    routineAlerts: {}, routineRuns: {}, routineRunsStale: {}, detailsTab: "details", detailsOpen: true,
    dialog: null, toast: null, toastLink: null, exchangeBotSlug: null, page: null,
    sidebarCompact: false, sidebarWidth: 280, detailsWidth: 320,
    settings: { userName: "", sections: [], theme: "system" },
  });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

const render = async (target = bot()) => act(async () => root.render(h(SkillsView, { mode: "bot", bot: target })));
const settle = async () => act(async () => { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
const open = async (target = bot()) => { await render(target); await settle(); };
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => element.click()); await settle(); };
const text = () => host.textContent ?? "";
const status = () => host.querySelector('[role="status"]')?.textContent ?? "";
const section = (title) => [...host.querySelectorAll(".skills-section")].find((node) => node.querySelector("h3")?.textContent === title);
const rows = (title) => [...(section(title)?.querySelectorAll("li.skill-row") ?? [])];
const rowFor = (title, needle) => rows(title).find((row) => row.textContent?.includes(needle));
const buttonIn = (node, label) => [...(node?.querySelectorAll("button") ?? [])].find((button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").includes(label));
const posts = () => requests.filter((request) => request.method === "POST");
const skillReads = () => requests.filter((request) => request.url === "/api/bots/alpha/skills").length;
const PART1 = "This Bot's skills and harness skills";

test("the Bot's own skills are listed once each, with one honest line per folder", async () => {
  reply = (url) => url === "/api/bots/alpha/skills" ? answer(workspaceState({ canonical: [
    canonical("both"),
    canonical("agents", [
      { root: ".agents/skills", destination: ".agents/skills/agents", status: "unmanaged" },
      { root: ".claude/skills", destination: ".claude/skills/agents/SKILL.md", status: "modified" },
    ], { description: "" }),
    canonical("tracked", [
      { root: ".agents/skills", destination: ".agents/skills/tracked/SKILL.md", status: "git-tracked" },
      { root: ".claude/skills", destination: ".claude/skills/tracked/SKILL.md", status: "symlink" },
    ]),
    canonical("behind", [
      { root: ".agents/skills", destination: ".agents/skills/behind", status: "pending" },
      { root: ".claude/skills", destination: ".claude/skills/behind", status: "synced" },
    ]),
  ] })) : new Response("{}", { status: 404 });
  await open();

  assert.deepEqual(rows(PART1).length, 4, "one row per canonical skill");
  const both = rowFor(PART1, "Both skill");
  assert.match(both?.textContent ?? "", /Available in both skill folders\./);
  assert.equal(Boolean(buttonIn(both, "Retry sync")), false, "nothing to retry when both copies are right");

  const agents = rowFor(PART1, "Agents skill");
  assert.match(agents?.textContent ?? "", /\.agents\/skills\/agents already contains a skill that Threebot doesn't manage\. It was left unchanged\./);
  assert.match(agents?.textContent ?? "", /The copy in \.claude\/skills\/agents\/SKILL\.md was changed manually\. It was left unchanged\./);

  const tracked = rowFor(PART1, "Tracked skill");
  assert.match(tracked?.textContent ?? "", /\.agents\/skills\/tracked\/SKILL\.md is tracked by Git\. It was left unchanged\./);
  assert.match(tracked?.textContent ?? "", /\.claude\/skills\/tracked\/SKILL\.md is a symbolic link\. It was left unchanged\./);

  const behind = rowFor(PART1, "Behind skill");
  assert.match(behind?.textContent ?? "", /\.agents\/skills\/behind isn't up to date yet\./);
  assert.equal(behind?.querySelectorAll(".skills-destination").length, 1, "synced targets do not render an empty span");
  assert.equal(Boolean(buttonIn(behind, "Retry sync")), true, "a folder that is behind has something to retry");
  assert.equal(buttonIn(behind, "Retry sync")?.className.includes("max-sm:min-h-11"), true, "a 44px target");
  assert.equal(buttonIn(both, "Retry sync"), undefined);
});

test("Retry sync writes once, and the announcement says what the folders look like now", async () => {
  reply = (url) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ canonical: [canonical("behind", [
      { root: ".agents/skills", destination: ".agents/skills/behind", status: "pending" },
      { root: ".claude/skills", destination: ".claude/skills/behind", status: "synced" },
    ])] }));
    if (url === "/api/bots/alpha/skills/sync") return answer(writes({ canonical: [canonical("behind")] }, { summary: { written: 1, unchanged: 1, deleted: 0, conflicts: 0 } }));
    return new Response("{}", { status: 404 });
  };
  await open();
  await click(buttonIn(rowFor(PART1, "Behind skill"), "Retry sync"));

  assert.equal(posts().length, 1);
  assert.deepEqual({ url: posts()[0].url, body: posts()[0].body }, { url: "/api/bots/alpha/skills/sync", body: undefined });
  assert.match(status(), /Behind skill is available in both skill folders\./);
  assert.match(rowFor(PART1, "Behind skill")?.textContent ?? "", /Available in both skill folders\./);
  assert.equal(Boolean(buttonIn(rowFor(PART1, "Behind skill"), "Retry sync")), false, "the retry is gone once it worked");
});

test("Refresh skills still only reads: no write request, whatever the page shows", async () => {
  reply = (url) => url === "/api/bots/alpha/skills" ? answer(workspaceState({ canonical: [canonical("behind", [
    { root: ".agents/skills", destination: ".agents/skills/behind", status: "pending" },
    { root: ".claude/skills", destination: ".claude/skills/behind", status: "synced" },
  ])], skills: [found(".agents/skills", "demo")] })) : new Response("{}", { status: 404 });
  await open();
  await click(buttonIn(host, "Refresh skills"));

  assert.equal(posts().length, 0, "refresh never writes");
  assert.equal(skillReads(), 2, "the workspace is read again");
  assert.deepEqual(providerCalls, ["server.refreshProviders"], "the provider is asked to look again");
});

test("Share across harnesses copies a skill, announces it and asks the provider to look again", async () => {
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo")] }));
    if (url === "/api/bots/alpha/skills/adopt") {
      const body = JSON.parse(String(init.body));
      return answer(writes({ skills: [found(".agents/skills", "demo")], canonical: [canonical("demo")] }, { adopted: { slug: body.slug, sourceFolder: body.sourceFolder, targets: syncedTargets("demo") } }));
    }
    return new Response("{}", { status: 404 });
  };
  await open();

  const row = rowFor(PART1, "Demo skill");
  assert.match(row?.textContent ?? "", /In \.agents\/skills · Not shared with the other skill folders yet\./);
  const button = buttonIn(row, "Make Demo skill from .agents/skills available across harnesses");
  assert.ok(button, "the row says which folder it would share from");
  await click(button);
  assert.match(host.querySelector("[data-skills-confirm]")?.textContent ?? "", /copies \.agents\/skills\/demo to \.bot\/skills\/demo/, "the confirmation names the copy before anything is written");
  await click(buttonIn(host, "Copy skill"));

  assert.equal(posts().length, 1);
  assert.deepEqual({ url: posts()[0].url, body: JSON.parse(String(posts()[0].body)) }, { url: "/api/bots/alpha/skills/adopt", body: { sourceFolder: ".agents/skills", slug: "demo" } });
  assert.match(status(), /Demo skill was copied to this Bot's skills and is available in both skill folders\./);
  assert.deepEqual(providerCalls, ["server.refreshProviders"], "the provider is asked, and nothing is claimed on its behalf");
  assert.match(rowFor(PART1, "Demo skill")?.textContent ?? "", /Available in both skill folders\./);
  assert.equal(rows(PART1).filter((entry) => entry.textContent?.includes("Demo skill")).length, 1, "projected folders of a canonical skill are not repeated");
});

test("a share that leaves the other folder alone says so, and keeps the folder's own line", async () => {
  const targets = [
    { root: ".agents/skills", destination: ".agents/skills/demo", status: "synced" },
    { root: ".claude/skills", destination: ".claude/skills/demo", status: "unmanaged" },
  ];
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo"), found(".claude/skills", "held")] }));
    if (url === "/api/bots/alpha/skills/adopt") {
      const body = JSON.parse(String(init.body));
      return answer(writes({ skills: [found(".agents/skills", "demo"), found(".claude/skills", "held")], canonical: [canonical("demo", targets)] }, { adopted: { slug: body.slug, sourceFolder: body.sourceFolder, targets } }));
    }
    return new Response("{}", { status: 404 });
  };
  await open();
  await click(buttonIn(rowFor(PART1, "Demo skill"), "Make Demo skill from .agents/skills available across harnesses"));
  await click(buttonIn(host, "Copy skill"));

  assert.match(status(), /Demo skill was copied to this Bot's skills\. Some skill folders were left unchanged; see the details below\./);
  assert.match(rowFor(PART1, "Demo skill")?.textContent ?? "", /\.claude\/skills\/demo already contains a skill that Threebot doesn't manage\. It was left unchanged\./);
});

test("a failed share keeps the reason beside the row and claims nothing", async () => {
  reply = (url) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo")] }));
    if (url === "/api/bots/alpha/skills/adopt") return Response.json({ error: "This Bot already has its own skill named demo." }, { status: 409 });
    return new Response("{}", { status: 404 });
  };
  await open();
  await click(buttonIn(rowFor(PART1, "Demo skill"), "Make Demo skill from .agents/skills available across harnesses"));
  await click(buttonIn(host, "Copy skill"));

  const row = rowFor(PART1, "Demo skill");
  const alert = row?.querySelector('[role="alert"]');
  assert.equal(Boolean(alert), true, "the reason stays beside the row");
  assert.match(alert?.textContent ?? "", /already has its own skill named demo/);
  assert.doesNotMatch(status(), /copied to this Bot's skills/, "nothing is announced as done");
  assert.equal(buttonIn(row, "Make Demo skill from .agents/skills available across harnesses")?.disabled, false, "the button can be tried again");
});

test("without a model the copy still happens, and only the provider refresh is missing", async () => {
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".pi/skills", "demo")] }));
    if (url === "/api/bots/alpha/skills/adopt") {
      const body = JSON.parse(String(init.body));
      return answer(writes({ skills: [found(".pi/skills", "demo")], canonical: [canonical("demo")] }, { adopted: { slug: body.slug, sourceFolder: body.sourceFolder, targets: syncedTargets("demo") } }));
    }
    return new Response("{}", { status: 404 });
  };
  useApp.setState({ bots: { alpha: bot("alpha", { model: null }) } });
  await open(bot("alpha", { model: null }));
  await click(buttonIn(rowFor(PART1, "Demo skill"), "Make Demo skill from .pi/skills available across harnesses"));
  await click(buttonIn(host, "Copy skill"));

  assert.equal(posts().length, 1, "the local copy needs no model");
  assert.deepEqual(providerCalls, [], "nothing to refresh without a model");
  assert.match(text(), /Pick a model to refresh provider skills\./);
  assert.match(status(), /Demo skill was copied to this Bot's skills and is available in both skill folders\./);
});

test("a remote Bot offers no write button, and its manifest is not written either", async () => {
  reply = (url) => url === "/api/bots/alpha/skills" ? Response.json({ available: false, reason: "remote" }) : new Response("{}", { status: 404 });
  await open();
  assert.equal(host.querySelectorAll(".skills-section button").length, 0, "nothing on the page writes to another machine");
  assert.match(text(), /This Bot's workspace can't be checked from this device\./);

  reply = (url) => url === "/api/bots/alpha/skills" ? answer(workspaceState({ skills: [found(".agents/skills", "demo")], canonical: [canonical("demo", [
    { root: ".agents/skills", destination: ".agents/skills/demo", status: "pending" },
    { root: ".claude/skills", destination: ".claude/skills/demo", status: "unmanaged" },
  ])], manifestError: true })) : new Response("{}", { status: 404 });
  await act(async () => root.render(null));
  await open();
  assert.match(text(), /Threebot can't read this Bot's skill manifest/, "the manifest problem is said in words");
  assert.match(rowFor(PART1, "Demo skill")?.textContent ?? "", /Sync paused until the skill manifest is fixed\./);
  assert.equal(Boolean(buttonIn(rowFor(PART1, "Demo skill"), "Retry sync")), false, "a manifest it can't read means no retry");
});

test("the same skill in two folders is offered twice, each naming its own folder", async () => {
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo"), found(".claude/skills", "demo")] }));
    if (url === "/api/bots/alpha/skills/adopt") {
      const body = JSON.parse(String(init.body));
      return answer(writes({ skills: [found(".agents/skills", "demo"), found(".claude/skills", "demo")], canonical: [canonical("demo")] }, { adopted: { slug: body.slug, sourceFolder: body.sourceFolder, targets: syncedTargets("demo") } }));
    }
    return new Response("{}", { status: 404 });
  };
  await open();

  const labels = [...host.querySelectorAll(".skills-section button")].map((button) => button.getAttribute("aria-label"));
  assert.deepEqual(labels, [
    "Make Demo skill from .agents/skills available across harnesses",
    "Make Demo skill from .claude/skills available across harnesses",
  ], "both sources are visible, and never merged into one");
  const rowsHere = rows(PART1);
  assert.match(rowsHere[0].textContent ?? "", /In \.agents\/skills/);
  assert.match(rowsHere[1].textContent ?? "", /In \.claude\/skills/);

  // Phones get the action below the text, at a full width and a 44px target, with no sideways scroll.
  const shareButton = buttonIn(rowsHere[0], "Make Demo skill from .agents/skills available across harnesses");
  assert.equal(shareButton?.className.includes("max-sm:min-h-11"), true);
  assert.equal(shareButton?.className.includes("max-sm:w-full"), true);
  assert.equal(rowsHere[0].querySelector(".skill-actions")?.className.includes("max-sm:w-full"), true);

  await click(buttonIn(rowsHere[1], "Make Demo skill from .claude/skills available across harnesses"));
  await click(buttonIn(host, "Copy skill"));
  assert.deepEqual(JSON.parse(String(posts()[0].body)), { sourceFolder: ".claude/skills", slug: "demo" }, "the folder the user picked is the one shared");
});

test("a refresh still in flight is not left spinning by a share or a retry that started meanwhile", async () => {
  // The provider is asked once and that answer is held: a slow refresh is exactly when the two other actions start.
  let releaseRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
  let providerAsks = 0;
  rpc = async (method) => {
    if (method === "server.getConfig") return { providers: [] };
    if (method === "server.refreshProviders") { providerCalls.push(method); if (++providerAsks === 1) await refreshGate; return { providers: [] }; }
    return null;
  };
  t3.call = async (method) => rpc(method);
  const behind = [
    { root: ".agents/skills", destination: ".agents/skills/behind", status: "pending" },
    { root: ".claude/skills", destination: ".claude/skills/behind", status: "synced" },
  ];
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo")], canonical: [canonical("behind", behind)] }));
    if (url === "/api/bots/alpha/skills/adopt") {
      const body = JSON.parse(String(init.body));
      return answer(writes({ skills: [found(".agents/skills", "demo")], canonical: [canonical("demo"), canonical("behind", behind)] }, { adopted: { slug: body.slug, sourceFolder: body.sourceFolder, targets: syncedTargets("demo") } }));
    }
    if (url === "/api/bots/alpha/skills/sync") return answer(writes({ canonical: [canonical("demo"), canonical("behind")] }, { summary: { written: 1, unchanged: 0, deleted: 0, conflicts: 0 } }));
    return new Response("{}", { status: 404 });
  };
  await open();

  await click(buttonIn(host, "Refresh skills"));
  assert.equal(buttonIn(host, "Refresh skills")?.disabled, true, "the refresh is genuinely in flight");

  // Two other actions while it hangs: a share, then a retry once the share is done.
  await click(buttonIn(rowFor(PART1, "Demo skill"), "Make Demo skill from .agents/skills available across harnesses"));
  await click(buttonIn(host, "Copy skill"));
  await click(buttonIn(rowFor(PART1, "Behind skill"), "Retry sync"));
  assert.equal(buttonIn(rowFor(PART1, "Behind skill"), "Retry sync"), undefined, "the retry finished and says so");
  assert.equal(host.textContent?.includes("Sharing Demo skill"), false, "the share is not left spinning");

  releaseRefresh();
  await settle();
  // Each action cleared its own busy state: nothing is left disabled by somebody else's answer.
  assert.equal(buttonIn(host, "Refresh skills")?.disabled, false, "the refresh stops being busy");
  assert.equal(host.textContent?.includes("Sharing Demo skill"), false);
  assert.equal(host.textContent?.includes("Refreshing skills"), false, "and stops announcing itself as busy");
});

test("a share that lands after another Bot opened is dropped, not written into that Bot", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  reply = async (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo")] }));
    if (url === "/api/bots/alpha/skills/adopt") {
      await pending;
      const body = JSON.parse(String(init.body));
      return answer(writes({ skills: [found(".agents/skills", "demo")], canonical: [canonical("demo")] }, { adopted: { slug: body.slug, sourceFolder: body.sourceFolder, targets: syncedTargets("demo") } }));
    }
    if (url === "/api/bots/beta/skills") return answer(workspaceState({ skills: [found(".pi/skills", "beta-only")] }));
    return new Response("{}", { status: 404 });
  };
  useApp.setState({ bots: { alpha: bot(), beta: bot("beta") } });
  await open();
  await click(buttonIn(rowFor(PART1, "Demo skill"), "Make Demo skill from .agents/skills available across harnesses"));
  await click(buttonIn(host, "Copy skill"));

  await open(bot("beta"));
  assert.match(text(), /Beta-only skill/, "the next Bot's folder is what is shown");
  release();
  await settle();

  assert.doesNotMatch(status(), /Demo skill/, "the old Bot's result is never announced here");
  assert.doesNotMatch(text(), /Available in both skill folders/, "and never drawn into this Bot's list");
});
