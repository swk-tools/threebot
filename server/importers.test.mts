import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  importWorkspace, nameFromIdentity, planAgentMcpImports, planToServerInput, previewKinbot, previewOpenClaw, safeFileName, suggestMcpServerName,
  type ImportedFile,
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

test("Kinbot: one Bot per folder with its name, color, instructions and memory; links skipped", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "evil", "instructions.md"), "STOLEN");
  const root = path.join(home, ".kinbot");
  await put(path.join(root, "bots", "scout", "bot.json"), JSON.stringify({ name: "Scout", color: "#ff8800" }));
  await put(path.join(root, "bots", "scout", "instructions.md"), "Find things.");
  await put(path.join(root, "bots", "scout", "memory", "facts.md"), "Sky is blue.");
  await put(path.join(root, "bots", "quill", "kin.json"), JSON.stringify({ name: "Quill", color: "javascript:x", instructions: "Write well." }));
  await put(path.join(root, "bots", "empty", "notes.bin"), "x");
  await linkDir(path.join(outside, "evil"), path.join(root, "bots", "evil"));
  const preview = await previewKinbot(root, [home]);
  assert.deepEqual(preview.bots.map((bot) => [bot.key, bot.name, bot.color]), [["bots/quill", "Quill", null], ["bots/scout", "Scout", "#ff8800"]]);
  assert.equal(preview.bots[0].instructions, "Write well.");
  assert.deepEqual(preview.bots[1].memory, [{ name: "facts.md", text: "Sky is blue." }]);
  assert.ok(preview.skipped.some((skip) => skip.path === "bots/evil" && skip.reason === "link"));
  assert.doesNotMatch(JSON.stringify(preview), /STOLEN/);

  // Import re-reads the disk and creates only what was picked, with safe file names.
  const created: string[] = [];
  const memory: Array<[string, string]> = [];
  const result = await importWorkspace({ source: "kinbot", root, keys: ["bots/scout", "bots/ghost"], allowedRoots: [home] }, {
    createBot: async ({ name }) => { created.push(name); return { slug: name.toLowerCase() }; },
    writeMemory: async (slug, file) => { memory.push([slug, file.name]); },
    writeSkill: async () => {},
  });
  assert.deepEqual(created, ["Scout"]);
  assert.deepEqual(memory, [["scout", "facts.md"]]);
  assert.deepEqual(result.imported.map((bot) => [bot.slug, bot.memory]), [["scout", 1]]);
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
