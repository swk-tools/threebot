import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  environmentSkillOff,
  inheritedSkillControls,
  inheritedSkillsTarget,
  nextProjectSkillSwitches,
  projectSkillState,
  setInheritedSkillState,
  supportsProjectSkillOverrides,
  type InheritedSkillsBot,
} from "./bot-skill-overrides-t3.mts";
import { resolveEffectiveSkills, type EffectiveSkill, type EffectiveSkills } from "./bot-skills-effective.mts";
import { syncBotMcpViaT3 } from "./bot-mcp-t3.mts";
import { createMcpServers } from "./mcp-servers.mts";
import { aliasLocalEnvironment, settingsEnvironmentKey } from "./t3-project-settings.mts";
import { createBotSkillsRoutes } from "./routes/bot-skills.mts";
import type { Bot } from "./main-bot.mts";

const roots: string[] = [];
after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * A disposable T3 whose settings live in memory. It replaces a project's whole entry on update, as T3 Code
 * does, and answers every call a little later, so two writers that don't wait for each other interleave.
 */
function fakeT3(initial: any) {
  let settings = structuredClone(initial);
  const calls: { environmentId: string; tag: string; payload: any }[] = [];
  const call = async (environmentId: string, tag: string, payload: any = {}) => {
    calls.push({ environmentId, tag, payload });
    if (tag === "server.getSettings") {
      const snapshot = structuredClone(settings);
      await tick();
      return snapshot;
    }
    if (tag === "server.getConfig") return null;
    if (tag === "server.updateSettings") {
      await tick();
      for (const [id, entry] of Object.entries(payload.patch.projectSettingsOverrides ?? {})) {
        settings.projectSettingsOverrides = { ...(settings.projectSettingsOverrides ?? {}), [id]: entry };
      }
      if (payload.patch.mcpServers) settings.mcpServers = { ...settings.mcpServers, ...payload.patch.mcpServers };
      return structuredClone(settings);
    }
    throw new Error(`unexpected ${tag}`);
  };
  return { call, calls, settings: () => settings, updates: () => calls.filter((entry) => entry.tag === "server.updateSettings") };
}

/** T3 Code 0.1.14+: a T3-wide skill list, and project entries that carry other settings too. */
const modernSettings = () => ({
  mcpServers: { docs: { enabled: true, transport: { type: "http", url: "https://docs.test/mcp" } } },
  disabledSkills: ["Release-Notes"],
  projectSettingsOverrides: {
    "project-a": { defaultRuntimeMode: "full-access", mcpServers: { mine: { enabled: false } }, disabledSkills: { "Old-Name": true } },
    "project-b": { disabledSkills: { review: true } },
  },
});

test("the T3 contract: 0.1.14+ has a T3-wide list; older T3 Code has none", () => {
  assert.equal(supportsProjectSkillOverrides(modernSettings()), true);
  assert.equal(supportsProjectSkillOverrides({ disabledSkills: [] }), true);
  // T3 Code 0.1.13: no disabledSkills at all.
  assert.equal(supportsProjectSkillOverrides({ projectSettingsOverrides: {} }), false);
  assert.equal(supportsProjectSkillOverrides(null), false);
  // True disables, false re-enables over a T3-wide disable, a missing name inherits; names match ignoring case.
  assert.equal(projectSkillState({ Review: true }, "review"), "disable");
  assert.equal(projectSkillState({ review: false }, "REVIEW"), "enable");
  assert.equal(projectSkillState({ other: true }, "review"), "inherit");
  assert.equal(environmentSkillOff({ disabledSkills: ["Release-Notes"] }, "release-notes"), true);
  // Setting one name replaces every differently-cased key for it and leaves the rest alone.
  assert.deepEqual(nextProjectSkillSwitches({ Review: true, other: false }, "review", "enable"), { other: false, review: false });
  assert.deepEqual(nextProjectSkillSwitches({ Review: true, other: false }, "review", "inherit"), { other: false });
});

test("each state writes only this project's disabledSkills key; the global list and other projects are untouched", async () => {
  const t3 = fakeT3(modernSettings());
  const set = (name: string, state: "inherit" | "enable" | "disable") => setInheritedSkillState({ call: t3.call, environmentId: "local", projectId: "project-a", name, state });

  assert.equal(await set("review", "disable"), "disable");
  assert.deepEqual(t3.settings().projectSettingsOverrides["project-a"].disabledSkills, { "Old-Name": true, review: true });
  // The T3-wide list is turned back on for this project only.
  assert.equal(await set("Release-Notes", "enable"), "enable");
  assert.equal(t3.settings().projectSettingsOverrides["project-a"].disabledSkills["Release-Notes"], false);
  assert.equal(await set("review", "inherit"), "inherit");
  assert.deepEqual(t3.settings().projectSettingsOverrides["project-a"].disabledSkills, { "Old-Name": true, "Release-Notes": false });

  for (const update of t3.updates()) {
    assert.deepEqual(Object.keys(update.payload.patch), ["projectSettingsOverrides"], "never a T3-wide setting");
    assert.deepEqual(Object.keys(update.payload.patch.projectSettingsOverrides), ["project-a"], "never another project");
    assert.equal(update.environmentId, "local", "only the Bot's own machine");
  }
  const after = t3.settings();
  assert.deepEqual(after.disabledSkills, ["Release-Notes"]);
  assert.deepEqual(after.projectSettingsOverrides["project-b"], { disabledSkills: { review: true } });
  assert.equal(after.projectSettingsOverrides["project-a"].defaultRuntimeMode, "full-access");
  assert.deepEqual(after.projectSettingsOverrides["project-a"].mcpServers, { mine: { enabled: false } });

  // The same state again writes nothing; the last switch going back to Inherit drops the key.
  const writes = t3.updates().length;
  assert.equal(await set("Release-Notes", "enable"), "enable");
  assert.equal(t3.updates().length, writes);
  await set("Release-Notes", "inherit");
  await set("old-name", "inherit");
  assert.equal("disabledSkills" in t3.settings().projectSettingsOverrides["project-a"], false);
});

test("older T3 Code is refused with nothing written, and a T3 that drops the switch is not reported as done", async () => {
  const older = fakeT3({ projectSettingsOverrides: { "project-a": { defaultRuntimeMode: "full-access" } } });
  await assert.rejects(setInheritedSkillState({ call: older.call, environmentId: "local", projectId: "project-a", name: "review", state: "disable" }), { status: 409 });
  assert.equal(older.updates().length, 0);

  // A T3 that answers the settings but keeps only the keys it knows.
  const dropping = fakeT3(modernSettings());
  const call = async (environmentId: string, tag: string, payload: any = {}) => {
    if (tag === "server.updateSettings") {
      const entry = { ...payload.patch.projectSettingsOverrides["project-a"] };
      delete entry.disabledSkills;
      return dropping.call(environmentId, tag, { patch: { projectSettingsOverrides: { "project-a": entry } } });
    }
    return dropping.call(environmentId, tag, payload);
  };
  await assert.rejects(setInheritedSkillState({ call, environmentId: "local", projectId: "project-a", name: "review", state: "disable" }), { status: 502 });

  await assert.rejects(setInheritedSkillState({ call: dropping.call, environmentId: "local", projectId: "project-a", name: "plugin:review", state: "disable" }), /can't be switched/);
});

test("a skill switch and the Bot's MCP sync at the same moment both survive", async () => {
  const t3 = fakeT3(modernSettings());
  await Promise.all([
    syncBotMcpViaT3({ pool: { call: (env, tag, payload) => t3.call(env ?? "local", tag, payload) as any }, environmentId: "local", projectId: "project-a", botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botToken: "tok" }),
    setInheritedSkillState({ call: t3.call, environmentId: "local", projectId: "project-a", name: "review", state: "disable" }),
    setInheritedSkillState({ call: t3.call, environmentId: "local", projectId: "project-a", name: "lint", state: "disable" }),
  ]);
  const entry = t3.settings().projectSettingsOverrides["project-a"];
  assert.equal(entry.mcpServers.bot.transport.url, "http://127.0.0.1:3780/mcp/bot");
  assert.deepEqual(entry.mcpServers.mine, { enabled: false });
  assert.deepEqual(entry.disabledSkills, { "Old-Name": true, review: true, lint: true });
  assert.equal(entry.defaultRuntimeMode, "full-access");
});

test("a user's MCP switch from Settings and a skill switch at the same moment both survive", async () => {
  const t3 = fakeT3(modernSettings());
  const mcp = createMcpServers({ rpc: (tag, payload) => t3.call("local", tag, payload), mcpTool: async () => ({}) });
  await Promise.all([
    mcp.saveProject("project-a", "docs", { enabled: false }),
    setInheritedSkillState({ call: t3.call, environmentId: "local", projectId: "project-a", name: "review", state: "disable" }),
  ]);
  const entry = t3.settings().projectSettingsOverrides["project-a"];
  assert.deepEqual(entry.mcpServers.docs, { enabled: false });
  assert.equal(entry.disabledSkills.review, true);
});

test("this machine's own environment id queues with \"local\", so its writes can't interleave either", async () => {
  aliasLocalEnvironment("env-self");
  assert.equal(settingsEnvironmentKey("env-self"), "local");
  assert.equal(settingsEnvironmentKey(null), "local");
  assert.equal(settingsEnvironmentKey("env-nas"), "env-nas");
  const t3 = fakeT3(modernSettings());
  await Promise.all([
    syncBotMcpViaT3({ pool: { call: (env, tag, payload) => t3.call(env ?? "local", tag, payload) as any }, environmentId: "env-self", projectId: "project-a", botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botToken: "tok" }),
    setInheritedSkillState({ call: t3.call, environmentId: "local", projectId: "project-a", name: "review", state: "disable" }),
  ]);
  const entry = t3.settings().projectSettingsOverrides["project-a"];
  assert.ok(entry.mcpServers.bot);
  assert.equal(entry.disabledSkills.review, true);
});

/** One effective row, as resolveEffectiveSkills reports it. */
const row = (slug: string, overrides: Partial<EffectiveSkill> = {}): EffectiveSkill => ({
  slug, title: slug, description: "", origin: "user", source: `~/.claude/skills/${slug}`, harnesses: ["claude"], enforcement: "suggested", disabled: false, ...overrides,
});
const list = (skills: EffectiveSkill[], shadowed: EffectiveSkill[] = []): EffectiveSkills => ({ skills, shadowed, incomplete: false });

test("only verified Claude and Codex copies with a plain, matching name can be switched", () => {
  const skills = [
    row("review"),
    row("codex-only", { source: "~/.codex/skills/codex-only", harnesses: ["codex"] }),
    row("shared-folder", { source: "~/.agents/skills/shared-folder", harnesses: ["codex", "pi", "antigravity"] }),
    row("plugged", { origin: "plugin", source: "~/.claude/plugins/x/skills" }),
    row("managed", { origin: "bot", enforcement: "enforced", source: ".bot/skills/managed", harnesses: ["claude", "codex", "pi", "antigravity"] }),
    row("managed", { source: "~/.claude/skills/managed" }),
    row("renamed", { title: "Something Else" }),
    row("Mixed-Case", { title: "mixed-case" }),
    row("built-in", { origin: "harness", harnesses: ["antigravity"] }),
    row("pi-only", { source: "~/.pi/agent/skills/pi-only", harnesses: ["pi"] }),
  ];
  const settings = { disabledSkills: ["review"] };
  const controls = inheritedSkillControls(list(skills), settings, { disabledSkills: { "codex-only": true, "PLUGGED": true } });
  const of = (index: number) => controls.get(skills[index])!;

  assert.deepEqual(of(0), { name: "review", state: "inherit", environmentOff: true, off: true, editable: true, copies: 1 });
  assert.deepEqual(of(1), { name: "codex-only", state: "disable", environmentOff: false, off: true, editable: true, copies: 1 });
  // The folder Codex shares with Pi and Antigravity: switched for Codex, and the row says who keeps loading it.
  assert.deepEqual(of(2), { name: "shared-folder", state: "inherit", environmentOff: false, off: false, editable: true, copies: 1, partial: { reaches: ["codex"], untouched: ["pi", "antigravity"] } });
  assert.equal(of(3).readOnly, "plugin");
  assert.equal(of(3).state, "inherit", "Claude names plugin skills plugin:skill, so a bare name rule doesn't reach them");
  assert.equal(of(4).readOnly, "managed");
  assert.equal(of(5).readOnly, "managed-copy", "a name rule would also hide Threebot's managed copy");
  assert.equal(of(5).copies, 2);
  assert.equal(of(6).readOnly, "name-mismatch");
  assert.equal(of(7).editable, true, "case alone is not a mismatch: T3 matches names ignoring case");
  assert.equal(of(8).readOnly, "other-harness");
  assert.equal(of(9).readOnly, "other-harness", "a copy only Pi loads gets nothing from T3");
  for (const index of [0, 1, 7]) assert.equal(of(index).partial, undefined, "a name only Claude and Codex load is not partial");
});

test("a shared-folder name is switched for Claude and Codex only; a copy only Pi or Antigravity load keeps it read only", () => {
  const claude = row("deploy");
  const agents = row("deploy", { source: "~/.agents/skills/deploy", harnesses: ["codex", "pi", "antigravity"] });
  const both = inheritedSkillControls(list([claude, agents]), { disabledSkills: [] }, { disabledSkills: { deploy: true } });
  for (const copy of [claude, agents]) {
    assert.deepEqual(both.get(copy), { name: "deploy", state: "disable", environmentOff: false, off: true, editable: true, copies: 2, partial: { reaches: ["claude", "codex"], untouched: ["pi", "antigravity"] } });
  }
  // A workspace .codex copy wins Codex, so the user's .agents copy is only Pi's and Antigravity's now: read only.
  const codex = row("deploy", { origin: "bot", source: ".codex/skills", harnesses: ["codex"] });
  const leftover = row("deploy", { source: "~/.agents/skills/deploy", harnesses: ["pi", "antigravity"] });
  const blocked = inheritedSkillControls(list([codex, leftover]), { disabledSkills: [] }, {});
  for (const copy of [codex, leftover]) assert.equal(blocked.get(copy)!.readOnly, "other-harness");
  const gemini = row("deploy", { source: "~/.gemini/skills/deploy", harnesses: ["antigravity"] });
  assert.equal(inheritedSkillControls(list([agents, gemini]), { disabledSkills: [] }, {}).get(agents)!.readOnly, "other-harness");
});

test("a switch saved before a name's copies changed is never stuck: its read-only rows offer Inherit to clear it", () => {
  const agents = row("deploy", { source: "~/.agents/skills/deploy", harnesses: ["codex", "pi", "antigravity"] });
  const managed = row("deploy", { origin: "bot", enforcement: "enforced", source: ".bot/skills/deploy", harnesses: ["claude", "codex", "pi", "antigravity"] });
  const saved = { disabledSkills: { Deploy: true } };
  const controls = inheritedSkillControls(list([managed, agents]), { disabledSkills: [] }, saved);
  assert.deepEqual(controls.get(managed), { name: "deploy", state: "disable", environmentOff: false, off: true, editable: false, readOnly: "managed", copies: 2, clearable: true });
  assert.deepEqual(controls.get(agents), { name: "deploy", state: "disable", environmentOff: false, off: true, editable: false, readOnly: "managed-copy", copies: 2, clearable: true });
  // A Pi-only copy joining, or a folder renamed away from its declared name: still shown, still clearable.
  const pi = row("deploy", { origin: "bot", source: ".pi/skills", harnesses: ["pi"] });
  assert.equal(inheritedSkillControls(list([agents, pi]), { disabledSkills: [] }, saved).get(agents)!.clearable, true);
  const renamed = row("deploy-v2", { title: "deploy", source: "~/.agents/skills/deploy-v2", harnesses: ["codex", "pi", "antigravity"] });
  const mismatch = inheritedSkillControls(list([renamed]), { disabledSkills: [] }, saved).get(renamed)!;
  assert.deepEqual([mismatch.readOnly, mismatch.state, mismatch.clearable], ["name-mismatch", "disable", true]);
  // Nothing saved: nothing to clear.
  assert.equal(inheritedSkillControls(list([managed, agents]), { disabledSkills: [] }, {}).get(agents)!.clearable, undefined);
});

test("one switch covers every same-named copy, shadowed ones included", () => {
  const winner = row("notes", { origin: "bot", source: ".claude/skills" });
  const shadowed = row("notes", { source: "~/.claude/skills/notes", shadowedBy: ".claude/skills" });
  const codex = row("notes", { source: "~/.codex/skills/notes", harnesses: ["codex"] });
  const controls = inheritedSkillControls(list([winner, codex], [shadowed]), { disabledSkills: [] }, {});
  for (const copy of [winner, codex, shadowed]) assert.deepEqual(controls.get(copy), { name: "notes", state: "inherit", environmentOff: false, off: false, editable: true, copies: 3 });

  // A Pi copy of the same name makes the whole name read only: the switch wouldn't reach it.
  const pi = row("notes", { source: ".pi/skills", origin: "bot", harnesses: ["pi"] });
  const mixed = inheritedSkillControls(list([winner, codex, pi]), { disabledSkills: [] }, {});
  assert.equal(mixed.get(winner)!.readOnly, "other-harness");
});

const bot = (slug: string, overrides: Partial<InheritedSkillsBot> = {}): InheritedSkillsBot => ({ slug, projectId: `project-${slug}`, adopted: false, environmentId: "local", ...overrides });
const here = (id: string | null | undefined) => !id || id === "local" || id === "env-this";

test("only a dedicated project on the Bot's own machine can take a switch", () => {
  const alpha = bot("alpha");
  assert.deepEqual(inheritedSkillsTarget(alpha, [alpha, bot("beta")], here), { available: true, projectId: "project-alpha" });
  assert.deepEqual(inheritedSkillsTarget(bot("alpha", { environmentId: "env-this" }), [], here), { available: true, projectId: "project-alpha" });
  assert.deepEqual(inheritedSkillsTarget(bot("alpha", { environmentId: "env-nas" }), [], here), { available: false, reason: "remote" });
  assert.deepEqual(inheritedSkillsTarget(bot("alpha", { activeEnvironmentId: "env-nas" }), [], here), { available: false, reason: "remote" });
  assert.deepEqual(inheritedSkillsTarget(bot("alpha", { projectId: null }), [], here), { available: false, reason: "no-project" });
  assert.deepEqual(inheritedSkillsTarget(bot("alpha", { adopted: true }), [], here), { available: false, reason: "adopted" });
  assert.deepEqual(inheritedSkillsTarget(alpha, [alpha, bot("beta", { projectId: "project-alpha" })], here), { available: false, reason: "shared-project" });
  assert.deepEqual(inheritedSkillsTarget(alpha, [alpha, bot("beta", { placements: { "env-nas": { environmentId: "env-nas", projectId: "project-alpha" } } })], here), { available: false, reason: "shared-project" });
  const portable = bot("alpha", { placements: { "env-this": { environmentId: "env-this", projectId: "project-alpha" }, "env-nas": { environmentId: "env-nas", projectId: "p-nas" } } });
  assert.deepEqual(inheritedSkillsTarget(portable, [portable], here), { available: false, reason: "portable" });
  const placedHere = bot("alpha", { placements: { "env-this": { environmentId: "env-this", projectId: "project-alpha" } } });
  assert.deepEqual(inheritedSkillsTarget(placedHere, [placedHere], here), { available: true, projectId: "project-alpha" });
});

/** A Bot's workspace and the user's home, in a throwaway folder: nothing reads this machine's real skills. */
async function lab() {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-skill-overrides-"));
  roots.push(root);
  const write = async (base: string, folder: string, slug: string, name = slug) => {
    const dir = path.join(base, ...folder.split("/"), slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${slug} description\n---\n\nBody.\n`);
  };
  const home = path.join(root, "home");
  const alpha = path.join(root, "alpha");
  const beta = path.join(root, "beta");
  for (const dir of [home, alpha, beta]) await mkdir(dir, { recursive: true });
  await write(home, ".claude/skills", "review");
  await write(home, ".agents/skills", "everywhere");
  await write(home, ".pi/agent/skills", "pi-only");
  await write(home, ".claude/plugins/cache/tool/skills", "plugged");
  const makeBot = (slug: string, workspaceRoot: string, overrides: Partial<Bot> = {}): Bot => ({
    slug, workspaceRoot, name: slug, label: "", shape: "sphere", color: "teal", section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: false,
    projectId: `project-${slug}`, mainThreadId: null, createdAt: "2026-01-01", adopted: false, environmentId: "local", dataDir: workspaceRoot, ...overrides,
  });
  return { root, home, alpha, beta, write, makeBot };
}

function routesFor({ bots, home, call }: { bots: Bot[]; home: string; call?: (environmentId: string, tag: string, payload: object) => Promise<any> }) {
  const answers: { status: number; body: any }[] = [];
  let body: unknown = {};
  const routes = createBotSkillsRoutes({
    home,
    getBot: async (slug) => bots.find((entry) => entry.slug === slug) ?? null,
    runsHere: async (entry) => (entry.activeEnvironmentId ?? entry.environmentId) === "local",
    adoptedEntry: async () => null,
    listBots: async () => bots,
    saveBot: async (slug) => bots.find((entry) => entry.slug === slug)!,
    send: (_res: ServerResponse, status: number, value: unknown) => { answers.push({ status, body: value }); },
    readBody: async () => body,
    requireJson: () => {},
    ...(call ? { t3Settings: call, localEnvironmentId: async () => "env-this" } : {}),
  });
  const get = async (slug: string) => { await routes.handle({ method: "GET" } as any, {} as any, new URL(`http://x/api/bots/${slug}/skills`)); return answers.at(-1)!; };
  const post = async (slug: string, value: unknown) => {
    body = value;
    await routes.handle({ method: "POST" } as any, {} as any, new URL(`http://x/api/bots/${slug}/skills/inherited`)).catch((error) => answers.push({ status: error.status ?? 500, body: { error: error.message } }));
    return answers.at(-1)!;
  };
  return { get, post };
}

const effectiveRow = (answer: { body: any }, slug: string, origin = "user") => answer.body.effective.skills.find((entry: any) => entry.slug === slug && entry.origin === origin);

test("Details › Skills: switching one Bot's inherited skill leaves the second Bot, the global list and the files alone", async () => {
  const { home, alpha, beta, makeBot } = await lab();
  const bots = [makeBot("alpha", alpha), makeBot("beta", beta)];
  const t3 = fakeT3({ disabledSkills: [], projectSettingsOverrides: { "project-beta": { mcpServers: { bot: { enabled: true } } } } });
  const { get, post } = routesFor({ bots, home, call: t3.call });

  const before = await get("alpha");
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.effective.inherited, { available: true });
  assert.deepEqual(effectiveRow(before, "review").t3, { name: "review", state: "inherit", environmentOff: false, off: false, editable: true, copies: 1 });
  assert.deepEqual(effectiveRow(before, "everywhere").t3.partial, { reaches: ["codex"], untouched: ["pi", "antigravity"] });
  assert.equal(effectiveRow(before, "pi-only").t3.readOnly, "other-harness");
  assert.equal(effectiveRow(before, "plugged", "plugin").t3.readOnly, "plugin");

  const changed = await post("alpha", { name: "review", state: "disable" });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body.inheritedChanged, { name: "review", state: "disable" });
  assert.equal(effectiveRow(changed, "review").t3.off, true);
  assert.deepEqual(t3.settings().projectSettingsOverrides["project-alpha"], { disabledSkills: { review: true } });
  assert.deepEqual(t3.settings().projectSettingsOverrides["project-beta"], { mcpServers: { bot: { enabled: true } } }, "the second Bot is untouched");
  assert.deepEqual(t3.settings().disabledSkills, [], "the global list is untouched");
  assert.equal(effectiveRow(await get("beta"), "review").t3.state, "inherit");

  // Read-only rows are refused by the server too, whatever the page sends.
  for (const name of ["pi-only", "plugged", "missing", "../escape"]) {
    const refused = await post("alpha", { name, state: "disable" });
    assert.equal(refused.status, 409, name);
  }
  assert.equal((await post("alpha", { name: "review", state: "off" })).status, 400);
  assert.equal(t3.updates().length, 1);
  assert.ok(t3.calls.every((entry) => entry.environmentId === "local"), "only this machine's T3 is asked");
});

test("Details › Skills: a shared-folder skill is switched for this Bot's Codex; once Threebot manages the name, only Inherit clears it", async () => {
  const { home, alpha, write, makeBot } = await lab();
  const t3 = fakeT3({ disabledSkills: [], projectSettingsOverrides: {} });
  const { get, post } = routesFor({ bots: [makeBot("alpha", alpha)], home, call: t3.call });

  const changed = await post("alpha", { name: "everywhere", state: "disable" });
  assert.equal(changed.status, 200);
  assert.deepEqual(t3.settings().projectSettingsOverrides["project-alpha"], { disabledSkills: { everywhere: true } });
  assert.deepEqual(t3.settings().disabledSkills, []);

  // The Bot gets its own managed copy of the name: the old Disable would hide it from Claude and Codex.
  await write(alpha, ".bot/skills", "everywhere");
  const managed = (await get("alpha")).body.effective.skills.find((entry: any) => entry.slug === "everywhere" && entry.enforcement === "enforced");
  assert.deepEqual([managed.t3.state, managed.t3.readOnly, managed.t3.clearable], ["disable", "managed", true]);
  assert.equal((await post("alpha", { name: "everywhere", state: "enable" })).status, 409, "a read-only row only clears");
  assert.equal((await post("alpha", { name: "everywhere", state: "disable" })).status, 409);
  const cleared = await post("alpha", { name: "everywhere", state: "inherit" });
  assert.equal(cleared.status, 200);
  assert.deepEqual(t3.settings().projectSettingsOverrides["project-alpha"], {}, "the switch is gone, nothing else written");
  assert.equal((await post("alpha", { name: "everywhere", state: "inherit" })).status, 409, "nothing left to clear");
  assert.equal(t3.updates().length, 2);
});

test("Details › Skills: a shared, adopted or remote Bot, and older T3 Code, stay read only with nothing written", async () => {
  const { home, alpha, beta, makeBot } = await lab();
  const t3 = fakeT3({ disabledSkills: [], projectSettingsOverrides: {} });

  const shared = routesFor({ bots: [makeBot("alpha", alpha), makeBot("beta", beta, { projectId: "project-alpha" })], home, call: t3.call });
  assert.deepEqual((await shared.get("alpha")).body.effective.inherited, { available: false, reason: "shared-project" });
  assert.equal((await shared.post("alpha", { name: "review", state: "disable" })).body.reason, "shared-project");

  const adopted = routesFor({ bots: [makeBot("alpha", alpha, { adopted: true })], home, call: t3.call });
  assert.deepEqual((await adopted.get("alpha")).body.effective.inherited, { available: false, reason: "adopted" });
  assert.equal((await adopted.post("alpha", { name: "review", state: "disable" })).status, 409);

  const remote = routesFor({ bots: [makeBot("alpha", alpha, { environmentId: "env-nas" })], home, call: t3.call });
  assert.equal((await remote.get("alpha")).body.available, false);
  assert.equal((await remote.post("alpha", { name: "review", state: "disable" })).status, 409);
  assert.equal(t3.calls.length, 0, "T3 is never asked for a Bot that isn't this machine's or a project that isn't its own");

  const older = fakeT3({ projectSettingsOverrides: {} });
  const oldT3 = routesFor({ bots: [makeBot("alpha", alpha)], home, call: older.call });
  const read = await oldT3.get("alpha");
  assert.deepEqual(read.body.effective.inherited, { available: false, reason: "t3-unsupported" });
  assert.equal(effectiveRow(read, "review").t3, undefined);
  assert.equal((await oldT3.post("alpha", { name: "review", state: "disable" })).body.reason, "t3-unsupported");
  assert.equal(older.updates().length, 0);

  const down = routesFor({ bots: [makeBot("alpha", alpha)], home, call: async () => { throw new Error("down"); } });
  assert.deepEqual((await down.get("alpha")).body.effective.inherited, { available: false, reason: "t3-unreachable" });
});

test("the effective list itself still comes from disk only", async () => {
  const { home, alpha } = await lab();
  const effective = await resolveEffectiveSkills({ workspaceRoot: alpha, home });
  assert.ok(effective.skills.some((entry) => entry.slug === "review" && entry.enforcement === "suggested"));
  assert.ok(effective.skills.every((entry) => !("t3" in entry)));
});
