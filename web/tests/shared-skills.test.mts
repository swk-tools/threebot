import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { buildOnce, domWindow } from "./support.mts";

// The redesigned Skills view: one Part 1 list, a Part 2 shared-library subsection, inline
// confirmations, honest icons and filters. Real React DOM, a generic fixture, no live server.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://shared-skills.test", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "shared-skills-test", resolveId: (id) => id.endsWith("virtual:shared-skills") ? "\0shared-skills" : undefined,
    load: (id) => id === "\0shared-skills" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { SkillsView } from ${JSON.stringify(`${src}components/SkillsView.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:shared-skills", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const testDir = await mkdtemp(join(tmpdir(), "shared-skills-view-"));
for (const output of bundle.output) { const file = join(testDir, output.fileName); await mkdir(dirname(file), { recursive: true }); await writeFile(file, output.type === "chunk" ? output.code : output.source); }
const testEntry = join(testDir, "entry.mjs");
const { createElement: h, act, createRoot, SkillsView, useApp, t3 } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true, force: true }); });

const bot = (slug = "alpha", extra = {}) => ({ slug, name: slug === "alpha" ? "Alpha" : "Beta", mainThreadId: "main", projectId: null, workspaceRoot: slug === "alpha" ? "/lab" : "/elsewhere", model: { instanceId: "codex", model: "example" }, shape: "sphere", color: "teal", createdAt: "2026-01-01", ...extra });
const answer = (body) => Response.json(body);
const syncedTargets = (slug) => [
  { root: ".agents/skills", destination: `.agents/skills/${slug}`, status: "synced" },
  { root: ".claude/skills", destination: `.claude/skills/${slug}`, status: "synced" },
];
const canonical = (slug, targets = syncedTargets(slug), extra = {}) => ({ slug, title: `${slug[0].toUpperCase()}${slug.slice(1)} skill`, description: `${slug} does things.`, targets, ...extra });
const found = (folder, name, extra = {}) => ({ name, title: `${name[0].toUpperCase()}${name.slice(1)} skill`, description: "", folder, path: `${folder}/${name}/SKILL.md`, ...extra });
const sharedEntry = (slug, extra = {}) => ({ slug, title: `${slug[0].toUpperCase()}${slug.slice(1)} skill`, description: `${slug} shared.`, enabled: false, availability: "available", overriddenByBot: false, targets: syncedTargets(slug), usedBy: [], ...extra });
const workspaceState = ({ skills = [], canonical: canonicalSkills = [], shared = [], manifestError = false, incomplete = false, sharedIncomplete = false } = {}) => ({ available: true, skills, incomplete, canonical: canonicalSkills, manifestError, shared, sharedIncomplete });
const providerSkill = (name, extra = {}) => ({ name, displayName: name, enabled: true, ...extra });

let root: any, host: any, requests: any[], reply: any, rpc: any;
beforeEach(() => {
  requests = [];
  reply = () => new Response("{}", { status: 404 });
  rpc = async (method) => method === "server.getConfig" ? { providers: [] } : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  t3.call = async (method) => rpc(method);
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
  globalThis.fetch = async (url: string, init: RequestInit = {}) => { requests.push({ url: String(url), method: init.method ?? "GET", body: init.body }); return reply(String(url), init); };
  useApp.setState({
    bots: { alpha: bot(), beta: bot("beta") }, selected: "alpha", threads: {}, threadData: {}, projects: {},
    providers: [{ instanceId: "codex", displayName: "Codex", driver: "codex", models: [] }],
    tasks: [], routineAlerts: {}, routineRuns: {}, routineRunsStale: {}, detailsTab: "details", detailsOpen: true,
    dialog: null, toast: null, toastLink: null, exchangeBotSlug: null, page: null,
    sidebarCompact: false, sidebarWidth: 280, detailsWidth: 320,
    settings: { userName: "", sections: [], theme: "system" },
  });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

const settle = async () => act(async () => { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
const open = async (target = bot(), overview = false) => { await act(async () => root.render(overview ? h(SkillsView, { mode: "overview" }) : h(SkillsView, { mode: "bot", bot: target }))); await settle(); };
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => element.click()); await settle(); };
const text = () => host.textContent ?? "";
const status = () => host.querySelector('[role="status"]')?.textContent ?? "";
const rowKeys = () => [...host.querySelectorAll("[data-skill-row]")].map((row) => row.dataset.skillRow);
const rowFor = (key) => host.querySelector(`[data-skill-row="${key}"]`);
const buttonIn = (node, label) => [...(node?.querySelectorAll("button") ?? [])].find((button) => (button.getAttribute("aria-label") ?? "").includes(label) || (button.textContent ?? "").includes(label));
const switchFor = (label) => [...host.querySelectorAll('[role="switch"]')].find((entry) => (entry.getAttribute("aria-label") ?? "").includes(label));
const posts = () => requests.filter((request) => request.method === "POST");
const input = async (element, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true })); element.dispatchEvent(new window.Event("change", { bubbles: true }));
});
const usedByFive = [{ slug: "iris", name: "Iris" }, { slug: "vera", name: "Vera" }, { slug: "max", name: "Max" }, { slug: "nia", name: "Nia" }, { slug: "leo", name: "Leo" }];

test("Part 1 keeps canonical, enabled shared and loose skills in one ordered list, Part 2 offers the rest", async () => {
  reply = (url) => url === "/api/bots/alpha/skills" ? answer(workspaceState({
    canonical: [canonical("own")],
    shared: [
      sharedEntry("handbook", { enabled: true }),
      sharedEntry("notes", { usedBy: usedByFive }),
      sharedEntry("own", { enabled: true, overriddenByBot: true }),
    ],
    skills: [found(".pi/skills", "loose")],
  })) : new Response("{}", { status: 404 });
  rpc = async (method) => method === "server.getConfig"
    ? { providers: [{ instanceId: "codex", displayName: "Codex", models: [], workspaceSnapshots: [{ cwd: "/lab", skills: [providerSkill("review", { displayName: "Review tool", scope: "workspace" }), providerSkill("release", { displayName: "Release notes", scope: "global" })] }] }] }
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await open();

  assert.match(text(), /Global harness skills may also be available to this Bot\. Threebot does not control skills loaded from your user-level harness folders\./, "the isolation note is honest");
  assert.deepEqual(rowKeys(), ["canonical:own", "shared:handbook", "loose:.pi/skills/loose", "provider:codex:review", "provider:codex:release", "available:notes"],
    "canonical, enabled shared, loose, workspace report, verified global, then the Part 2 subsection");
  assert.equal(rowKeys().some((key) => key === "shared:own"), false, "an overridden shared copy never appears beside the Bot's own");
  assert.match(text(), /Available from shared library/);
  assert.match(text(), /Add skills used by other Bots to this Bot\./);
  assert.match(rowFor("available:notes")?.textContent ?? "", /Used by Iris, Vera \+3/);
  assert.match(rowFor("available:notes")?.querySelector(".sr-only")?.textContent ?? "", /Used by Iris, Vera, Max, Nia, Leo/, "the full list is available to assistive tech");
  assert.equal(Boolean(buttonIn(rowFor("available:notes"), "Add to this Bot")), true);
  assert.equal(buttonIn(rowFor("available:notes"), "Add Notes skill to this Bot")?.textContent, "Add to this Bot");
});

test("Add to this Bot enables the shared skill and moves it into Part 1", async () => {
  const state = (enabled: boolean) => workspaceState({ shared: [sharedEntry("notes", { enabled, usedBy: usedByFive })] });
  reply = (url) => {
    if (url === "/api/bots/alpha/skills") return answer(state(false));
    if (url === "/api/bots/alpha/skills/shared") return answer(state(true));
    return new Response("{}", { status: 404 });
  };
  await open();
  await click(buttonIn(rowFor("available:notes"), "Add to this Bot"));
  assert.deepEqual(posts().map((post) => [post.url, JSON.parse(String(post.body))]), [["/api/bots/alpha/skills/shared", { slug: "notes", enabled: true }]]);
  assert.equal(rowKeys().includes("shared:notes"), true, "the row moved up into Part 1");
  assert.equal(rowKeys().includes("available:notes"), false, "and left Part 2");
  assert.match(status(), /Notes skill was added to this Bot\./);
});

test("turning an enabled shared skill off moves focus to the neighbouring Part 1 row", async () => {
  const state = (enabled: boolean) => workspaceState({
    canonical: [canonical("aaa"), canonical("zzz")],
    shared: [sharedEntry("mid", { enabled })],
  });
  reply = (url) => {
    if (url === "/api/bots/alpha/skills") return answer(state(true));
    if (url === "/api/bots/alpha/skills/shared") return answer(state(false));
    return new Response("{}", { status: 404 });
  };
  await open();
  assert.deepEqual(rowKeys(), ["canonical:aaa", "canonical:zzz", "shared:mid"], "canonical skills come before enabled shared skills");
  await click(switchFor("Use Mid skill in Alpha"));
  assert.deepEqual(JSON.parse(String(posts()[0].body)), { slug: "mid", enabled: false });
  assert.equal(rowKeys().includes("shared:mid"), false);
  const focusedRow = document.activeElement?.closest?.("[data-skill-row]");
  assert.equal(focusedRow?.getAttribute("data-skill-row"), "canonical:zzz", "focus lands on the neighbouring row, deterministically inside this view");
});

test("a loose skill confirms inline first, Escape and Cancel restore focus, and confirming copies it", async () => {
  const adopted = () => workspaceState({ skills: [found(".agents/skills", "demo")], canonical: [canonical("demo")] });
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ skills: [found(".agents/skills", "demo")] }));
    if (url === "/api/bots/alpha/skills/adopt") return answer({ ...adopted(), adopted: { slug: "demo", sourceFolder: ".agents/skills", targets: syncedTargets("demo") } });
    return new Response("{}", { status: 404 });
  };
  await open();
  const trigger = buttonIn(rowFor("loose:.agents/skills/demo"), "Make Demo skill from .agents/skills available across harnesses");
  await click(trigger);
  assert.equal(posts().length, 0, "opening the confirmation writes nothing");
  const confirmBox = host.querySelector("[data-skills-confirm]");
  assert.ok(confirmBox, "the confirmation is inline, not a modal");
  assert.match(confirmBox?.textContent ?? "", /copies \.agents\/skills\/demo to \.bot\/skills\/demo and creates managed copies where possible\. The original is left unchanged\./);
  assert.equal(document.activeElement === confirmBox, true, "the confirmation takes focus");

  await act(async () => confirmBox.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await settle();
  assert.equal(Boolean(host.querySelector("[data-skills-confirm]")), false, "Escape closes the confirmation");
  assert.equal(document.activeElement === trigger, true, "and focus returns to the button that opened it");
  assert.ok(host.querySelector(".skills-view"), "the page itself stayed open");

  await click(trigger);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Cancel"));
  assert.equal(Boolean(host.querySelector("[data-skills-confirm]")), false);
  assert.equal(document.activeElement === trigger, true);

  await click(trigger);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Copy skill"));
  assert.deepEqual(JSON.parse(String(posts()[0].body)), { sourceFolder: ".agents/skills", slug: "demo" });
  assert.match(status(), /Demo skill was copied to this Bot's skills and is available in both skill folders\./);
});

test("Replace symlink confirms inline naming the exact path, posts once, and is hidden under a manifest error", async () => {
  const linkTarget = { root: ".agents/skills", destination: ".agents/skills/review", status: "symlink", replaceableSymlink: true };
  const state = (manifestError = false) => workspaceState({ canonical: [canonical("review", [linkTarget, syncedTargets("review")[1]])], manifestError });
  let broken = false;
  reply = (url) => {
    if (url === "/api/bots/alpha/skills") return answer(state(broken));
    if (url === "/api/bots/alpha/skills/replace-symlink") return answer(workspaceState({ canonical: [canonical("review")] }));
    return new Response("{}", { status: 404 });
  };
  await open();
  const line = rowFor("canonical:review")?.querySelector(".skill-target-line");
  assert.ok(line, "the blocked folder is one structured line, not a pill in the action stack");
  assert.match(line?.textContent ?? "", /\.agents\/skills\/review is a symbolic link\. It was left unchanged\./);
  const trigger = buttonIn(line, "Replace .agents/skills link");
  assert.ok(trigger, "only an exact-folder replaceable link offers the action");
  assert.equal(trigger.textContent, "Replace .agents/skills link", "the button names the folder it would replace");
  assert.equal(trigger.getAttribute("aria-label"), "Replace .agents/skills link (.agents/skills/review)", "the accessible name starts with the visible text and carries the exact path");
  assert.equal([...rowFor("canonical:review")?.querySelectorAll(".skill-actions button") ?? []].some((button) => (button.textContent ?? "").includes("Replace")), false, "no replace pill stacked under the row actions");
  await click(trigger);
  assert.equal(posts().length, 0);
  const confirmBox = host.querySelector("[data-skills-confirm]");
  assert.match(confirmBox?.textContent ?? "", /Replace the link at \.agents\/skills\/review\?/);
  assert.match(confirmBox?.textContent ?? "", /Only the link itself is removed and replaced with Threebot's managed copy\. The link's target will not be changed\./);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Cancel"));
  assert.equal(document.activeElement === trigger, true, "Cancel restores focus to the trigger");

  await click(trigger);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Replace symlink"));
  assert.deepEqual(posts().map((post) => [post.url, JSON.parse(String(post.body))]), [["/api/bots/alpha/skills/replace-symlink", { root: ".agents/skills", slug: "review" }]]);
  assert.match(status(), /The link at \.agents\/skills\/review for Review skill was replaced with Threebot's managed copy\./);

  broken = true;
  await act(async () => root.render(null));
  await open();
  assert.match(rowFor("canonical:review")?.textContent ?? "", /Sync paused until the skill manifest is fixed\./, "the row still explains the pause");
  assert.equal(Boolean(buttonIn(rowFor("canonical:review"), "Replace .agents/skills link")), false, "a manifest error never offers replacement");
});

test("two blocked folders each get their own replace action, and each confirms, focuses and fails alone", async () => {
  const agentsLink = { root: ".agents/skills", destination: ".agents/skills/grill-me", status: "symlink", replaceableSymlink: true };
  const claudeLink = { root: ".claude/skills", destination: ".claude/skills/grill-me", status: "symlink", replaceableSymlink: true };
  const question = canonical("grill-me", [agentsLink, claudeLink]);
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ canonical: [question] }));
    if (url === "/api/bots/alpha/skills/replace-symlink") {
      const body = JSON.parse(String(init.body));
      if (body.root === ".claude/skills") return Response.json({ error: "Couldn't replace the link at .claude/skills/grill-me." }, { status: 500 });
      return answer(workspaceState({ canonical: [canonical("grill-me", [syncedTargets("grill-me")[0], claudeLink])] }));
    }
    return new Response("{}", { status: 404 });
  };
  await open();
  const row = rowFor("canonical:grill-me");
  assert.equal(row?.querySelectorAll(".skill-target-line").length, 2, "one structured line per blocked folder");
  const agentsButton = buttonIn(row, "Replace .agents/skills link");
  const claudeButton = buttonIn(row, "Replace .claude/skills link");
  assert.ok(agentsButton && claudeButton, "both folders offer their own action");
  assert.equal(agentsButton.textContent, "Replace .agents/skills link");
  assert.equal(claudeButton.textContent, "Replace .claude/skills link");
  assert.equal(agentsButton.getAttribute("aria-label"), "Replace .agents/skills link (.agents/skills/grill-me)");
  assert.equal(claudeButton.getAttribute("aria-label"), "Replace .claude/skills link (.claude/skills/grill-me)");
  assert.match(agentsButton.closest(".skill-target-line")?.textContent ?? "", /\.agents\/skills\/grill-me is a symbolic link\./);
  assert.match(claudeButton.closest(".skill-target-line")?.textContent ?? "", /\.claude\/skills\/grill-me is a symbolic link\./);

  await click(agentsButton);
  assert.equal(posts().length, 0, "opening one confirmation writes nothing");
  assert.match(host.querySelector("[data-skills-confirm]")?.textContent ?? "", /Replace the link at \.agents\/skills\/grill-me\?/);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Cancel"));
  assert.equal(document.activeElement === agentsButton, true, "Cancel returns focus to that exact folder's button");

  await click(agentsButton);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Replace symlink"));
  assert.deepEqual(posts().map((post) => [post.url, JSON.parse(String(post.body))]), [["/api/bots/alpha/skills/replace-symlink", { root: ".agents/skills", slug: "grill-me" }]], "only the folder that was confirmed");
  const afterFirst = rowFor("canonical:grill-me");
  assert.equal(Boolean(buttonIn(afterFirst, "Replace .agents/skills link")), false, "the replaced folder stops offering the action");
  assert.match(afterFirst?.textContent ?? "", /Available in both skill folders\.|\.claude\/skills\/grill-me is a symbolic link\./, "the other folder keeps its own state");
  assert.doesNotMatch(afterFirst?.textContent ?? "", /\.agents\/skills\/grill-me is a symbolic link\./, "the replaced folder's warning is gone");

  await click(buttonIn(rowFor("canonical:grill-me"), "Replace .claude/skills link"));
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Replace symlink"));
  const alerts = rowFor("canonical:grill-me")?.querySelectorAll('[role="alert"]') ?? [];
  assert.equal(alerts.length, 1, "one failure, announced beside the row");
  assert.match(alerts[0].textContent ?? "", /Couldn't replace the link at \.claude\/skills\/grill-me\./);
  assert.match(rowFor("canonical:grill-me")?.textContent ?? "", /Replace .claude\/skills link/, "and the action stays available to retry");
  assert.doesNotMatch(rowFor("canonical:grill-me")?.textContent ?? "", /\.agents\/skills\/grill-me is a symbolic link\./, "the first replacement is untouched by the second failure");
});

test("confirmed harness icons appear only on settled targets, the globe only on verified globals", async () => {
  const blocked = canonical("blocked", [
    { root: ".agents/skills", destination: ".agents/skills/blocked", status: "unmanaged" },
    { root: ".claude/skills", destination: ".claude/skills/blocked/SKILL.md", status: "modified" },
  ]);
  reply = (url) => url === "/api/bots/alpha/skills" ? answer(workspaceState({ canonical: [canonical("own"), blocked] })) : new Response("{}", { status: 404 });
  rpc = async (method) => method === "server.getConfig"
    ? { providers: [{ instanceId: "codex", displayName: "Codex", models: [], workspaceSnapshots: [{ cwd: "/lab", skills: [providerSkill("release", { displayName: "Release notes", scope: "global" }), providerSkill("review", { displayName: "Review tool", scope: "workspace" })] }] }] }
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await open();

  const own = rowFor("canonical:own");
  assert.equal(own?.querySelectorAll(".skill-icons svg").length, 4, "Codex, Pi, Antigravity and Claude icons on two synced folders, decorative beside the text label");
  assert.match(own?.textContent ?? "", /This Bot/);
  const blockedRow = rowFor("canonical:blocked");
  assert.match(blockedRow?.textContent ?? "", /Needs attention/);
  assert.equal(blockedRow?.querySelectorAll(".skill-icons svg").length, 0, "a blocked row never claims harness availability");
  assert.equal(host.querySelectorAll(".lucide-globe").length, 1, "exactly the verified global row carries the globe");
  assert.match(rowFor("provider:codex:release")?.textContent ?? "", /Global · Codex · global/);
});

test("the filter strip appears only with two or more groups, survives searching, and resets per Bot", async () => {
  reply = (url) => url === "/api/bots/alpha/skills" ? answer(workspaceState({ canonical: [canonical("own")] })) : url === "/api/bots/beta/skills" ? answer(workspaceState({ canonical: [canonical("betaown")] })) : new Response("{}", { status: 404 });
  rpc = async (method) => method === "server.getConfig"
    ? { providers: [{ instanceId: "codex", displayName: "Codex", models: [], workspaceSnapshots: [{ cwd: "/lab", skills: [providerSkill("release", { displayName: "Release notes", scope: "global" })] }] }] }
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await open();
  const filters = [...host.querySelectorAll(".skills-filters button")];
  assert.deepEqual(filters.map((button) => button.textContent), ["All", "This Bot", "Global"], "no Unknown button when no unknown-origin rows exist");
  assert.equal(host.querySelector(".skills-filters")?.getAttribute("role"), "group");
  await click(filters.find((button) => button.textContent === "Global"));
  assert.deepEqual(rowKeys(), ["provider:codex:release"]);
  assert.equal(host.querySelector('[aria-pressed="true"]')?.textContent, "Global");

  await input(host.querySelector('[aria-label="Search skills"]'), "own");
  assert.deepEqual(rowKeys(), [], "search can empty the filtered list");
  assert.deepEqual([...host.querySelectorAll(".skills-filters button")].map((button) => button.textContent), ["All", "This Bot", "Global"], "but never makes the filter bar jump or vanish");

  await act(async () => root.render(null));
  rpc = async (method) => method === "server.getConfig" ? { providers: [{ instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("mystery", { displayName: "Mystery tool" })] }] } : null;
  useApp.setState({ providers: [{ instanceId: "codex", displayName: "Codex", driver: "codex", models: [] }] });
  await open(bot("beta"));
  assert.equal(host.querySelector('[aria-pressed="true"]')?.textContent, "All", "switching Bot resets the filter");
  assert.deepEqual([...host.querySelectorAll(".skills-filters button")].map((button) => button.textContent), ["All", "This Bot", "Unknown"]);
});

test("only a synced target suppresses the workspace-disk row for the same folder and slug", async () => {
  const pendingAgents = { root: ".agents/skills", destination: ".agents/skills/demo", status: "pending" };
  const stateWith = (targets) => workspaceState({ canonical: [canonical("demo", targets)], skills: [found(".agents/skills", "demo")] });
  reply = (url) => url === "/api/bots/alpha/skills" ? answer(stateWith([pendingAgents, syncedTargets("demo")[1]])) : new Response("{}", { status: 404 });
  await open();
  assert.equal(rowKeys().includes("loose:.agents/skills/demo"), true, "a pending copy does not hide the folder it sits in");
  assert.equal(rowKeys().includes("canonical:demo"), true, "and the canonical row tells its own story beside it");

  reply = (url) => url === "/api/bots/alpha/skills" ? answer(stateWith(syncedTargets("demo"))) : new Response("{}", { status: 404 });
  await act(async () => root.render(null));
  await open();
  assert.deepEqual(rowKeys(), ["canonical:demo"], "synced in that folder, the disk row is the same copy and is shown once");
});

test("canonical rows offer the shared library, and say so plainly once the slug is already there", async () => {
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answer(workspaceState({ canonical: [canonical("review")] }));
    if (url === "/api/bots/alpha/skills/promote") return answer(workspaceState({ canonical: [canonical("review")], shared: [sharedEntry("review")] }));
    return new Response("{}", { status: 404 });
  };
  await open();
  await click(buttonIn(rowFor("canonical:review"), "Add Review skill to the shared library"));
  assert.deepEqual(posts().map((post) => [post.url, JSON.parse(String(post.body))]), [["/api/bots/alpha/skills/promote", { slug: "review" }]]);
  assert.match(rowFor("canonical:review")?.textContent ?? "", /Already in shared library\./);
  assert.equal(Boolean(buttonIn(rowFor("canonical:review"), "Add to shared library")), false);
  assert.match(status(), /Review skill was added to the shared library\./);
});

test("Settings overview shows the shared library first with per-Bot switches and inline removal", async () => {
  const library = (betaUses: boolean) => ({
    skills: [{ slug: "handbook", title: "Handbook skill", description: "Shared handbook.", usedBy: betaUses ? [{ slug: "beta", name: "Beta" }] : [], usageCount: betaUses ? 1 : 0 }],
    bots: [
      { slug: "alpha", name: "Alpha", sharedSkills: [] },
      { slug: "beta", name: "Beta", sharedSkills: betaUses ? ["handbook"] : [] },
    ],
    incomplete: false,
  });
  let betaUses = false;
  reply = (url, init) => {
    if (url === "/api/skills/shared" && (init.method ?? "GET") === "GET") return answer(library(betaUses));
    if (url === "/api/bots/beta/skills/shared") {
      const body = JSON.parse(String(init.body));
      betaUses = body.enabled;
      return answer(workspaceState({ shared: [sharedEntry(body.slug, { enabled: body.enabled })] }));
    }
    if (url === "/api/skills/shared/handbook" && init.method === "DELETE") return answer({ removed: true, cleanup: [], library: { skills: [], bots: library(betaUses).bots, incomplete: false } });
    return new Response("{}", { status: 404 });
  };
  await open(bot(), true);
  assert.match(text(), /Shared library/);
  assert.match(text(), /Skills every Bot on this machine can use\./);
  assert.match(text(), /0 Bots use this skill|No Bots use this skill/);

  await click(buttonIn(host, "Manage Bots"));
  const toggle = switchFor("Use Handbook skill in Beta");
  assert.ok(toggle, "each Bot gets its own switch");
  await click(toggle);
  assert.deepEqual(posts().map((post) => [post.url, JSON.parse(String(post.body))]), [["/api/bots/beta/skills/shared", { slug: "handbook", enabled: true }]]);
  assert.match(text(), /1 Bot uses this skill/);
  assert.equal(switchFor("Use Handbook skill in Beta")?.getAttribute("aria-checked"), "true");

  const remove = buttonIn(rowFor("library:handbook"), "Remove Handbook skill from the shared library");
  await click(remove);
  assert.equal(requests.some((request) => request.method === "DELETE"), false, "removal also confirms inline first");
  assert.match(host.querySelector("[data-skills-confirm]")?.textContent ?? "", /Bots that use it will keep their setting, and the skill will show as missing there\./);
  await click(buttonIn(host.querySelector("[data-skills-confirm]"), "Remove skill"));
  assert.equal(requests.some((request) => request.method === "DELETE" && request.url === "/api/skills/shared/handbook"), true);
  assert.equal(Boolean(rowFor("library:handbook")), false, "the library list updates from the answer");
  assert.match(text(), /No skills in the shared library yet\./);
  assert.match(status(), /Handbook skill was removed from the shared library\./);
});

test("Settings overview shows an inline Retry alert when loading the shared library fails", async () => {
  let fail = true;
  reply = (url) => {
    if (url === "/api/skills/shared") {
      if (fail) return new Response(JSON.stringify({ error: "Library unavailable." }), { status: 503, headers: { "content-type": "application/json" } });
      return answer({ skills: [{ slug: "handbook", title: "Handbook skill", description: "Team guide.", usedBy: [], usageCount: 0 }], bots: [], incomplete: false });
    }
    return new Response("{}", { status: 404 });
  };
  await open(bot(), true);
  const alert = host.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /Library unavailable\./);
  fail = false;
  await click(buttonIn(alert, "Retry"));
  assert.equal(host.querySelector('[role="alert"]'), null);
  assert.match(text(), /Handbook skill/);
});

test("the mobile stylesheet hides the duplicate Details Skills entry", async () => {
  const css = await readFile(new URL("../src/styles/mobile.css", import.meta.url), "utf8");
  const routinesAt = css.indexOf(".profile-routines .routine-section { display: none; }");
  const skillsAt = css.indexOf(".details-skills { display: none; }");
  assert.ok(routinesAt >= 0 && skillsAt > routinesAt, "the duplicate entry is hidden right after the routines section");
});

test("the mobile stylesheet hides the Skills heading visually, never from assistive tech", async () => {
  const css = await readFile(new URL("../src/styles/mobile.css", import.meta.url), "utf8");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((rule) => rule[1].includes(".skills-title"));
  assert.ok(rules.length >= 1, "the Skills heading has its own rule");
  assert.equal(rules.some((rule) => rule[1].includes(".skills-refresh-label")), true, "the Refresh label shares the same treatment");
  for (const [, selector, body] of rules) {
    assert.match(body, /position:\s*absolute/, `${selector.trim()} is out of the flow, not gone`);
    assert.match(body, /clip-path:\s*inset\(50%\)/, `${selector.trim()} is clipped to a point`);
    assert.doesNotMatch(body, /display:\s*none|visibility:\s*hidden/, `${selector.trim()} stays in the accessibility tree`);
  }
  const controls = css.match(/\.skills-controls \{[^{}]*\}/)?.[0] ?? "";
  assert.match(controls, /flex-wrap:\s*nowrap/, "search and Refresh share one row on phones");
  assert.match(css, /\.skills-controls \.skills-refresh \{[^{}]*min-height:\s*44px/, "Refresh keeps a 44px touch target");
});
