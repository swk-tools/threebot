import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  defaultWorkspaceRoot, importWorkspace, isSecretFileName, nameFromIdentity, planAgentMcpImports, planToServerInput, previewHermes, previewOpenClaw,
  previewWorkspace, safeFileName, suggestMcpServerName, type ImportedFile,
} from "./importers.mts";
import { readAgentMcpServer, type AgentMcpServerImport } from "./t3-extended-rpc.mts";

async function folder(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "threebot-import-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function put(file: string, text: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}
/** A directory link: a junction on Windows (no admin needed), a symlink elsewhere. */
const linkDir = (target: string, at: string) => symlink(target, at, process.platform === "win32" ? "junction" : "dir");
/** A file link, or false where this machine can't make one (Windows without Developer Mode). */
async function linkFile(target: string, at: string): Promise<boolean> {
  try { await symlink(target, at, "file"); return true; } catch { return false; }
}

test("suggestMcpServerName makes T3-valid names and dedupes against existing servers and reserved names", () => {
  assert.equal(suggestMcpServerName("GitHub MCP", []), "github-mcp");
  assert.equal(suggestMcpServerName("github-mcp", ["github-mcp", "github-mcp-2"]), "github-mcp-3");
  assert.equal(suggestMcpServerName("123 Ünïcode!!", []), "unicode");
  assert.equal(suggestMcpServerName("!!!", []), "mcp");
  assert.equal(suggestMcpServerName("t3-code", []), "t3-code-2", "reserved for T3 Code");
  const long = "a".repeat(60);
  assert.equal(suggestMcpServerName(long, [long.slice(0, 48)]).length, 48);
  assert.ok(suggestMcpServerName(long, [long.slice(0, 48)]).endsWith("-2"));
});

test("agent MCP servers become import plans with values to enter, ${ENV} notes and an SSE warning", () => {
  const raw: unknown[] = [
    { agent: "claude", name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } } },
    { agent: "cursor", name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] } },
    { agent: "codex", name: "Linear", transport: { type: "sse", url: "https://mcp.linear.app/sse" }, valuesToEnter: ["Authorization"] },
    { agent: "grok", name: "bad", transport: { type: "http", url: "javascript:alert(1)" } },
    { agent: "opencode", name: "docs", url: "https://docs.example.test/mcp" },
  ];
  const found = raw.flatMap((entry) => readAgentMcpServer(entry) ?? []) as AgentMcpServerImport[];
  assert.equal(found.length, 4, "an unsafe address is dropped");
  const plans = planAgentMcpImports(found, ["docs"]);
  assert.deepEqual(plans.map((plan) => [plan.agent, plan.name]), [["claude", "github"], ["codex", "linear"], ["opencode", "docs-2"]], "the same server in two agents is offered once");
  assert.deepEqual(plans[0].envReferences, ["GITHUB_TOKEN"]);
  assert.match(plans[0].warnings.join(), /\$\{GITHUB_TOKEN\}/);
  assert.equal(plans[1].transport, "http");
  assert.match(plans[1].warnings.join(), /deprecated SSE/);
  assert.throws(() => planToServerInput(plans[1], {}), /Enter Authorization/);
  assert.deepEqual(planToServerInput(plans[1], { Authorization: " Bearer abc " }), { enabled: true, url: "https://mcp.linear.app/sse", headers: { Authorization: { secret: "Bearer abc" } } });
  assert.deepEqual(planToServerInput(plans[0]), { enabled: true, command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: {} });
});

test("OpenClaw: SOUL.md becomes instructions, MEMORY.md and memory/ come along, skills are found", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".openclaw", "workspace");
  await put(path.join(root, "SOUL.md"), "# Soul\nBe kind and brief.\r\n");
  await put(path.join(root, "IDENTITY.md"), "- **Name:** Clawdia\n- Emoji: 🦀\n");
  await put(path.join(root, "USER.md"), "Prefers metric units.");
  await put(path.join(root, "MEMORY.md"), "Long-term notes.");
  await put(path.join(root, "memory", "2026-12-01.md"), "Daily note.");
  await put(path.join(root, "memory", "photo.png"), "not text");
  await put(path.join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\n---\nCheck the forecast.");
  await put(path.join(root, ".secret", "x.md"), "hidden");
  const preview = await previewOpenClaw(root, [home]);
  assert.equal(preview.bots.length, 1);
  const [bot] = preview.bots;
  assert.equal(bot.name, "Clawdia");
  assert.match(bot.instructions, /^# Soul\nBe kind and brief\.\n\n## About the user\n\nPrefers metric units\.$/);
  assert.deepEqual(bot.memory.map((file: ImportedFile) => file.name), ["MEMORY.md", "2026-12-01.md"]);
  assert.deepEqual(bot.skills.map((file: ImportedFile) => file.name), ["weather"]);
  assert.deepEqual(preview.skipped, [{ path: "memory/photo.png", reason: "unsupported" }]);
});

test("workspace importers reject symlink traversal: linked folders and files are skipped, never followed", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "secrets", "MEMORY.md"), "PRIVATE KEY MATERIAL");
  await put(path.join(outside, "id_rsa.md"), "PRIVATE KEY MATERIAL");
  const root = path.join(home, "claw");
  await put(path.join(root, "SOUL.md"), "Hello.");
  await mkdir(path.join(root, "skills"), { recursive: true });
  await linkDir(path.join(outside, "secrets"), path.join(root, "memory"));
  await linkDir(path.join(outside, "secrets"), path.join(root, "skills", "escape"));
  const fileLinked = await linkFile(path.join(outside, "id_rsa.md"), path.join(root, "MEMORY.md"));
  const preview = await previewOpenClaw(root, [home]);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE KEY MATERIAL/);
  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons.memory, "link");
  assert.equal(reasons["skills/escape"], "link");
  if (fileLinked) assert.equal(reasons["MEMORY.md"], "link");
  assert.deepEqual(preview.bots[0].memory, []);

  // A root reached through a link is read at its real place, and must still be under an allowed folder.
  await assert.rejects(previewOpenClaw(outside, [home]), /home folder/);
  const linkedRoot = path.join(home, "via-link");
  await linkDir(outside, linkedRoot);
  await assert.rejects(previewOpenClaw(linkedRoot, [home]), /home folder/, "a link inside home pointing out is refused");
  await assert.rejects(previewOpenClaw("relative/path", [home]), /full path/);
  await assert.rejects(previewOpenClaw(path.join(home, "missing"), [home]), /doesn't exist/);
});

const SECRET = "sk-ant-NEVER-IMPORT-ME";

/** A Hermes home as current Hermes writes it, with older-layout leftovers, secrets and two profiles. */
async function hermesHome(home: string) {
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes. Be direct.\r\n");
  await put(path.join(root, "PERSONA.md"), "Dry humour.");
  // Current Hermes keeps memory in memories/; older versions left MEMORY.md / USER.md at the root.
  await put(path.join(root, "memories", "MEMORY.md"), "Deploys go out on Tuesdays.\n§\nThe NAS is truenas.");
  await put(path.join(root, "memories", "USER.md"), "Prefers metric units.");
  await put(path.join(root, "memories", "MEMORY.md.lock"), "");
  await put(path.join(root, "MEMORY.md"), "Deploys go out on Tuesdays.\n§\nThe NAS is truenas.\n");
  await put(path.join(root, "USER.md"), "Old preferences: imperial units.");
  await put(path.join(root, "memory", "2026-12-01.md"), "Daily note.");
  await put(path.join(root, "memory", "USER.md"), "Old preferences: imperial units.");
  // Skills: category folders (what Hermes ships), a direct skill, a loose file and a name used in two categories.
  await put(path.join(root, "skills", "devops", "DESCRIPTION.md"), "DevOps skills.");
  await put(path.join(root, "skills", "devops", "sdlc-review", "SKILL.md"), "---\nname: sdlc-review\n---\nReview the SDLC.");
  await put(path.join(root, "skills", "devops", "notes", "SKILL.md"), "---\nname: notes\n---\nDevOps notes.");
  await put(path.join(root, "skills", "research", "notes", "SKILL.md"), "---\nname: notes\n---\nResearch notes.");
  await put(path.join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\n---\nForecast.");
  await put(path.join(root, "skills", "quick.md"), "Quick skill.");
  // Never read, wherever they sit.
  await put(path.join(root, ".env"), `ANTHROPIC_API_KEY=${SECRET}`);
  await put(path.join(root, "auth.json"), JSON.stringify({ token: SECRET }));
  await put(path.join(root, "config.yaml"), `mcp_servers:\n  github:\n    env:\n      GITHUB_TOKEN: ${SECRET}\n`);
  await put(path.join(root, "state.db"), SECRET);
  await put(path.join(root, "cron", "jobs.json"), JSON.stringify({ jobs: [{ prompt: SECRET }] }));
  await put(path.join(root, "memories", "credentials.md"), SECRET);
  await put(path.join(root, "memory", "deploy.key"), SECRET);
  await put(path.join(root, "memory", "sessions.sqlite3"), SECRET);
  // Profiles: each its own agent with the same layout.
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  await put(path.join(root, "profiles", "coder", "memories", "MEMORY.md"), "Uses pnpm.");
  await put(path.join(root, "profiles", "coder", "skills", "software-development", "tdd", "SKILL.md"), "---\nname: tdd\n---\nTests first.");
  await put(path.join(root, "profiles", "coder", ".env"), `OPENAI_API_KEY=${SECRET}`);
  await put(path.join(root, "profiles", "coder", "auth.json"), SECRET);
  await put(path.join(root, "profiles", "writer", "IDENTITY.md"), "Name: Quill");
  await put(path.join(root, "profiles", "writer", "USER.md"), "Likes short sentences.");
  await put(path.join(root, "profiles", "empty", "config.yaml"), "model: x");
  return root;
}

test("Hermes: the home and every profile become Bots with SOUL.md, deduplicated memory and nested skills; secrets are never read", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  assert.equal(defaultWorkspaceRoot("hermes", home), root);
  const preview = await previewHermes(root, [home]);
  assert.equal(preview.source, "hermes");
  assert.doesNotMatch(JSON.stringify(preview), /NEVER-IMPORT-ME/, "no secret reaches the preview");
  assert.deepEqual(preview.bots.map((bot) => [bot.key, bot.name]), [[".", "Hermes"], ["profiles/coder", "coder"], ["profiles/writer", "Quill"]], "an empty profile is left out");

  const [main, coder, writer] = preview.bots;
  assert.equal(main.instructions, "You are Hermes. Be direct.\n\n## Persona\n\nDry humour.");
  // memories/ wins; the identical root MEMORY.md is not imported twice; the different root USER.md is kept beside it.
  assert.deepEqual(main.memory.map((file) => file.name), ["MEMORY.md", "USER.md", "USER-root.md", "2026-12-01.md"]);
  assert.equal(main.memory.find((file) => file.name === "USER.md")?.text, "Prefers metric units.");
  assert.deepEqual(main.skills.map((file) => file.name).sort(), ["notes", "quick", "research-notes", "sdlc-review", "weather"]);
  assert.match(main.skills.find((file) => file.name === "research-notes")?.text ?? "", /Research notes/);
  assert.deepEqual(coder.memory.map((file) => file.name), ["MEMORY.md"]);
  assert.deepEqual(coder.skills.map((file) => file.name), ["tdd"]);
  assert.equal(coder.instructions, "You write code.");
  assert.deepEqual(writer.memory, [{ name: "USER.md", text: "Likes short sentences." }]);
  assert.match(writer.instructions, /## Identity\n\nName: Quill/);

  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["memories/credentials.md"], "secret");
  assert.equal(reasons["memory/deploy.key"], "secret");
  assert.equal(reasons["memory/sessions.sqlite3"], "secret");
  assert.ok(!preview.skipped.some((skip) => /(^|\/)\.env$|auth\.json|config\.yaml|state\.db|jobs\.json/.test(skip.path)), "files the importer never looks for are not even listed");
});

test("Hermes: one profile folder, or the profiles folder, can be picked directly", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const one = await previewHermes(path.join(root, "profiles", "coder"), [home]);
  assert.deepEqual(one.bots.map((bot) => [bot.key, bot.name]), [[".", "coder"]]);
  const all = await previewHermes(path.join(root, "profiles"), [home]);
  assert.deepEqual(all.bots.map((bot) => [bot.key, bot.name]), [["coder", "coder"], ["writer", "Quill"]]);
  // `~/…` as typed in the dialog resolves to the gateway's home folder; nothing outside allowed roots is read.
  await assert.rejects(previewWorkspace("hermes", root, [path.join(home, "elsewhere")]), /home folder/);
});

test("Hermes: linked profiles, skill categories and memory files are skipped, never followed", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "agent", "SOUL.md"), "STOLEN SOUL");
  await put(path.join(outside, "cat", "x", "SKILL.md"), "STOLEN SKILL");
  await put(path.join(outside, "MEMORY.md"), "STOLEN MEMORY");
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "Hello.");
  await mkdir(path.join(root, "profiles"), { recursive: true });
  await mkdir(path.join(root, "skills"), { recursive: true });
  await mkdir(path.join(root, "memories"), { recursive: true });
  await linkDir(path.join(outside, "agent"), path.join(root, "profiles", "evil"));
  await linkDir(path.join(outside, "cat"), path.join(root, "skills", "linked-category"));
  const fileLinked = await linkFile(path.join(outside, "MEMORY.md"), path.join(root, "memories", "MEMORY.md"));
  const preview = await previewHermes(root, [home]);
  assert.doesNotMatch(JSON.stringify(preview), /STOLEN/);
  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["profiles/evil"], "link");
  assert.equal(reasons["skills/linked-category"], "link");
  if (fileLinked) assert.equal(reasons["memories/MEMORY.md"], "link");
  assert.deepEqual(preview.bots.map((bot) => bot.key), ["."]);
});

test("Hermes import re-reads the disk and creates only the picked Bots, with safe file names", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const created: Array<[string, string]> = [];
  const memory: Array<[string, string]> = [];
  const skills: Array<[string, string]> = [];
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder", "profiles/ghost"], allowedRoots: [home] }, {
    createBot: async ({ name, source }) => { created.push([name, source]); return { slug: name.toLowerCase() }; },
    writeMemory: async (slug, file) => { memory.push([slug, file.name]); },
    writeSkill: async (slug, skill) => { skills.push([slug, skill.name]); },
  });
  assert.deepEqual(created, [["Hermes", "hermes"], ["coder", "hermes"]]);
  assert.deepEqual(memory, [["hermes", "MEMORY.md"], ["hermes", "USER.md"], ["hermes", "USER-root.md"], ["hermes", "2026-12-01.md"], ["coder", "MEMORY.md"]]);
  assert.ok(skills.some(([slug, name]) => slug === "coder" && name === "tdd"));
  assert.deepEqual(result.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [[".", 4, 5], ["profiles/coder", 1, 1]]);
});

test("secret-looking file names are recognised", () => {
  for (const name of [".env", ".env.local", "prod.env", "auth.json", "state.db", "state.db-wal", "credentials", "credentials.json", "id.pem", "deploy.key", "cache.sqlite", "x.sqlite3"]) {
    assert.ok(isSecretFileName(name), name);
  }
  for (const name of ["MEMORY.md", "USER.md", "SOUL.md", "notes.txt", "keyboard.md", "environment.md"]) assert.ok(!isSecretFileName(name), name);
});

test("names and file names from other workspaces are made safe", () => {
  assert.equal(nameFromIdentity("# Nova\nA helper.", "fallback"), "Nova");
  assert.equal(nameFromIdentity("Name: Bolt", "fallback"), "Bolt");
  assert.equal(nameFromIdentity(null, "fallback"), "fallback");
  assert.equal(safeFileName("../../etc/passwd", ".md"), "passwd.md");
  assert.equal(safeFileName("..\\..\\boot.ini", ".md"), "boot.ini.md");
  assert.equal(safeFileName(".hidden.md", ".md"), "hidden.md");
  assert.equal(safeFileName("weather", ""), "weather");
});
