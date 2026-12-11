// Bring tools and Bots over from other agents:
//
// - MCP servers your agents already use (Claude, Codex, Cursor, Grok Build, OpenCode), as T3 lists them in
//   `tools.agentMcpServers`. Each becomes a plan: a free name, the values the user must type, the `${ENV}`
//   names it reads, and a warning for the deprecated SSE transport.
// - OpenClaw workspaces (`SOUL.md` → instructions, `MEMORY.md` and `memory/` → memory, `skills/` → skills) and
//   Hermes Agent homes (`~/.hermes` plus every `~/.hermes/profiles/<name>`: `SOUL.md`, memories and skills),
//   read from disk with a preview first.
//
// The filesystem readers are careful: the folder must sit under an allowed root (the home folder by default),
// every link is skipped (a link can point anywhere), each file is re-checked to be inside the folder after
// resolving, and sizes and counts are capped. Files that usually hold secrets (`.env`, `auth.json`, `*.db`,
// `credentials*`, keys) are never read, wherever they sit. Nothing is written until the user picks what to import.

import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validServerName, type McpServerInput, type McpValueInput } from "./mcp-servers.mts";
import type { AgentMcpServerImport } from "./t3-extended-rpc.mts";

// ---------- MCP servers from other agents ----------

const RESERVED_NAMES = new Set(["t3-code", "t3-code-direct", "bot"]);

/**
 * A server name T3 accepts that no existing server has: lowercase letters, digits, - and _, starting with a
 * letter, up to 48 characters, with `-2`, `-3`, … added until it's free.
 */
export function suggestMcpServerName(raw: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let base = raw.toLowerCase().normalize("NFKD").replace(/[^\x00-\x7f]/g, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+/g, "-").replace(/-$/, "");
  if (!base) base = "mcp";
  base = base.slice(0, 48);
  const free = (name: string) => validServerName(name) && !used.has(name) && !RESERVED_NAMES.has(name);
  if (free(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const name = base.slice(0, 48 - suffix.length).replace(/-$/, "") + suffix;
    if (free(name)) return name;
  }
  throw new Error("No free server name.");
}

export type AgentMcpImportPlan = {
  key: string;
  agent: string;
  originalName: string;
  /** The name it would be saved under: free among existing servers and the other plans. */
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  valuesToEnter: string[];
  envReferences: string[];
  warnings: string[];
};

const AGENT_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode" };
export const agentLabel = (agent: string) => AGENT_LABELS[agent] ?? agent;

/** Plans for each server found, named so none collides with an existing server or another plan. */
export function planAgentMcpImports(found: readonly AgentMcpServerImport[], existingNames: Iterable<string>): AgentMcpImportPlan[] {
  const taken = new Set(existingNames);
  const seen = new Set<string>();
  const plans: AgentMcpImportPlan[] = [];
  for (const server of found) {
    // The same server in two agents (same command or address) is offered once.
    const identity = server.transport === "stdio" ? `stdio:${server.command} ${(server.args ?? []).join(" ")}` : `http:${server.url}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const name = suggestMcpServerName(server.name, taken);
    taken.add(name);
    const warnings: string[] = [];
    if (server.transport === "sse") warnings.push("This server uses the deprecated SSE transport. It's imported as HTTP; if it doesn't connect, ask its maker for the Streamable HTTP address.");
    if (server.envReferences.length) warnings.push(`Reads ${server.envReferences.map((env) => `\${${env}}`).join(", ")} from the environment T3 Code runs in.`);
    plans.push({
      key: `${server.agent}:${server.name}`, agent: server.agent, originalName: server.name, name,
      transport: server.transport === "stdio" ? "stdio" : "http",
      ...(server.command ? { command: server.command } : {}), ...(server.args ? { args: server.args } : {}), ...(server.url ? { url: server.url } : {}),
      valuesToEnter: server.valuesToEnter, envReferences: server.envReferences, warnings,
    });
  }
  return plans;
}

/**
 * The server to save for a plan. Each value the user typed goes in as a secret (env for stdio, headers for
 * HTTP); a value left empty is an error, since the server wouldn't start without it.
 */
export function planToServerInput(plan: AgentMcpImportPlan, values: Record<string, unknown> = {}): McpServerInput {
  const entered: Record<string, McpValueInput> = {};
  for (const name of plan.valuesToEnter) {
    const value = values[name];
    if (typeof value !== "string" || !value.trim()) throw Object.assign(new Error(`Enter ${name} for ${plan.name}.`), { status: 400 });
    entered[name] = { secret: value.trim() };
  }
  if (plan.transport === "stdio") return { enabled: true, command: plan.command ?? "", args: plan.args ?? [], env: entered };
  return { enabled: true, url: plan.url ?? "", headers: entered };
}

// ---------- OpenClaw & Hermes workspaces ----------

export type WorkspaceSource = "openclaw" | "hermes";
export type ImportedFile = { name: string; text: string };
export type ImportedBotDraft = {
  /** Stable within one preview: the bot's folder relative to the root. */
  key: string;
  name: string;
  instructions: string;
  memory: ImportedFile[];
  skills: ImportedFile[];
  color: string | null;
};
export type ImportSkip = { path: string; reason: "link" | "outside" | "too-large" | "unsupported" | "limit" | "unreadable" | "secret" };
export type WorkspacePreview = { source: WorkspaceSource; root: string; bots: ImportedBotDraft[]; skipped: ImportSkip[] };

export const IMPORT_LIMITS = { fileBytes: 256 * 1024, totalBytes: 4 * 1024 * 1024, files: 400, bots: 50 } as const;
const TEXT_FILE = /\.(md|markdown|txt|json)$/i;
/** Names that usually hold keys, tokens or databases: never read, only reported, so they can go to the Vault. */
const SECRET_FILE = /^(?:\.env(?:\..*)?|.*\.env|auth\.json|state\.db.*|credentials.*|.*\.(?:db|db-wal|db-shm|sqlite\d?|sqlite\d?-.*|key|pem|p12|pfx|crt|keystore))$/i;
export const isSecretFileName = (name: string) => SECRET_FILE.test(name);

export function defaultWorkspaceRoot(source: WorkspaceSource, home = os.homedir()) {
  return source === "openclaw" ? path.join(home, ".openclaw", "workspace") : path.join(home, ".hermes");
}

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** A reader bound to one real folder that refuses links and anything that resolves outside it. */
async function openRoot(rawRoot: string, allowedRoots: readonly string[]) {
  if (typeof rawRoot !== "string" || !path.isAbsolute(rawRoot)) throw failure("Choose a folder by its full path.");
  let root: string;
  try { root = await realpath(path.resolve(rawRoot)); } catch { throw failure("That folder doesn't exist.", 404); }
  const info = await lstat(root);
  if (!info.isDirectory()) throw failure("That isn't a folder.");
  const allowed = await Promise.all(allowedRoots.map((candidate) => realpath(candidate).catch(() => path.resolve(candidate))));
  if (!allowed.some((candidate) => inside(candidate, root))) throw failure("Import only from folders in your home folder.", 403);

  const skipped: ImportSkip[] = [];
  let files = 0, bytes = 0;
  const rel = (target: string) => path.relative(root, target).split(path.sep).join("/") || ".";

  /** Whether `target` (a path built from the root and directory entries) is a real entry inside the root. */
  async function check(target: string, kind: "file" | "dir"): Promise<boolean> {
    let stats;
    try { stats = await lstat(target); } catch { return false; }
    if (stats.isSymbolicLink()) { skipped.push({ path: rel(target), reason: "link" }); return false; }
    // A folder above could have been swapped for a link: the resolved path must still be inside.
    let real: string;
    try { real = await realpath(target); } catch { skipped.push({ path: rel(target), reason: "unreadable" }); return false; }
    if (!inside(root, real)) { skipped.push({ path: rel(target), reason: "outside" }); return false; }
    if (kind === "dir") return stats.isDirectory();
    if (!stats.isFile()) return false;
    if (isSecretFileName(path.basename(target))) { skipped.push({ path: rel(target), reason: "secret" }); return false; }
    if (!TEXT_FILE.test(target)) { skipped.push({ path: rel(target), reason: "unsupported" }); return false; }
    if (stats.size > IMPORT_LIMITS.fileBytes) { skipped.push({ path: rel(target), reason: "too-large" }); return false; }
    if (files >= IMPORT_LIMITS.files || bytes + stats.size > IMPORT_LIMITS.totalBytes) { skipped.push({ path: rel(target), reason: "limit" }); return false; }
    return true;
  }

  async function text(target: string): Promise<string | null> {
    if (!(await check(target, "file"))) return null;
    try {
      const value = await readFile(target, "utf8");
      files++; bytes += Buffer.byteLength(value);
      return value.replace(/\r\n/g, "\n");
    } catch { skipped.push({ path: rel(target), reason: "unreadable" }); return null; }
  }

  /** Entry names in a folder inside the root, sorted; links are reported and left out. */
  async function entries(dir: string): Promise<{ files: string[]; dirs: string[] }> {
    if (!(await check(dir, "dir"))) return { files: [], dirs: [] };
    const out = { files: [] as string[], dirs: [] as string[] };
    let found;
    try { found = await readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const entry of found.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) { skipped.push({ path: rel(path.join(dir, entry.name)), reason: "link" }); continue; }
      if (entry.isDirectory()) out.dirs.push(entry.name);
      else if (entry.isFile()) out.files.push(entry.name);
    }
    return out;
  }

  /** Every Markdown file in a folder (one level), as memory or skill files. */
  async function markdownIn(dir: string): Promise<ImportedFile[]> {
    const { files: names } = await entries(dir);
    const out: ImportedFile[] = [];
    for (const name of names) {
      if (isSecretFileName(name)) { skipped.push({ path: rel(path.join(dir, name)), reason: "secret" }); continue; }
      if (!/\.(md|markdown|txt)$/i.test(name)) { skipped.push({ path: rel(path.join(dir, name)), reason: "unsupported" }); continue; }
      const value = await text(path.join(dir, name));
      if (value !== null) out.push({ name, text: value });
    }
    return out;
  }

  /** Skills: `skills/<name>/SKILL.md`, or a loose `skills/<name>.md`. */
  async function skillsIn(dir: string): Promise<ImportedFile[]> {
    const { files: loose, dirs } = await entries(dir);
    const out: ImportedFile[] = [];
    for (const name of dirs) {
      const value = await text(path.join(dir, name, "SKILL.md"));
      if (value !== null) out.push({ name, text: value });
    }
    for (const name of loose.filter((n) => /\.md$/i.test(n))) {
      const value = await text(path.join(dir, name));
      if (value !== null) out.push({ name: name.replace(/\.md$/i, ""), text: value });
    }
    return out;
  }

  /**
   * Hermes skills: `skills/<name>/SKILL.md` and loose `skills/<name>.md` as above, plus the category folders
   * Hermes groups them in, `skills/<category>/<name>/SKILL.md` (one level). A name seen twice gets its category.
   */
  async function nestedSkillsIn(dir: string): Promise<ImportedFile[]> {
    const { files: loose, dirs } = await entries(dir);
    const out: ImportedFile[] = [];
    const taken = new Set<string>();
    const add = (name: string, value: string, category?: string) => {
      let unique = name;
      if (taken.has(unique.toLowerCase()) && category) unique = `${category}-${name}`;
      for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${name}-${n}`;
      taken.add(unique.toLowerCase());
      out.push({ name: unique, text: value });
    };
    for (const name of dirs) {
      const own = await text(path.join(dir, name, "SKILL.md"));
      if (own !== null) { add(name, own); continue; }
      for (const inner of (await entries(path.join(dir, name))).dirs) {
        const value = await text(path.join(dir, name, inner, "SKILL.md"));
        if (value !== null) add(inner, value, name);
      }
    }
    for (const name of loose.filter((n) => /\.md$/i.test(n))) {
      const value = await text(path.join(dir, name));
      if (value !== null) add(name.replace(/\.md$/i, ""), value);
    }
    return out;
  }

  return { root, skipped, text, entries, markdownIn, skillsIn, nestedSkillsIn, rel };
}

/** A name from `IDENTITY.md` (`Name: …` or a `# heading`), else the fallback. */
export function nameFromIdentity(identity: string | null, fallback: string): string {
  if (identity) {
    const field = /^\s*[-*]?\s*\**name\**\s*:\s*\**(.+?)\**\s*$/im.exec(identity);
    const heading = /^#\s+(.+)$/m.exec(identity);
    const name = (field?.[1] ?? heading?.[1] ?? "").trim();
    if (name && name.length <= 60) return name;
  }
  return fallback;
}

const uniqueSkips = (skips: ImportSkip[]) => [...new Map(skips.map((skip) => [`${skip.path}\u0000${skip.reason}`, skip])).values()];
const join = (...parts: Array<string | null | undefined>) => parts.map((part) => part?.trim()).filter(Boolean).join("\n\n");

/** An OpenClaw workspace is one Bot: its soul is the instructions, its memory and skills come along. */
export async function previewOpenClaw(rawRoot: string, allowedRoots: readonly string[] = [os.homedir()]): Promise<WorkspacePreview> {
  const fs = await openRoot(rawRoot, allowedRoots);
  const at = (name: string) => path.join(fs.root, name);
  const soul = await fs.text(at("SOUL.md"));
  const agents = await fs.text(at("AGENTS.md"));
  const identity = await fs.text(at("IDENTITY.md"));
  const user = await fs.text(at("USER.md"));
  const memoryFile = await fs.text(at("MEMORY.md"));
  const memory = [...(memoryFile !== null ? [{ name: "MEMORY.md", text: memoryFile }] : []), ...(await fs.markdownIn(at("memory")))];
  const skills = await fs.skillsIn(at("skills"));
  const instructions = join(soul, agents, user ? `## About the user\n\n${user}` : null);
  const bots: ImportedBotDraft[] = instructions || memory.length || skills.length
    ? [{ key: ".", name: nameFromIdentity(identity, "OpenClaw"), instructions, memory, skills, color: null }]
    : [];
  return { source: "openclaw", root: fs.root, bots, skipped: uniqueSkips(fs.skipped) };
}

/**
 * Hermes Agent keeps one agent per home: `~/.hermes` itself, and each profile under `~/.hermes/profiles/<name>/`
 * (same layout). Each one with something to bring becomes a Bot: `SOUL.md` (plus `IDENTITY.md` / `PERSONA.md`)
 * is its instructions; `memories/` (current Hermes), a root `MEMORY.md` / `USER.md` (older Hermes) and `memory/`
 * are its memory, each file once; `skills/` (with Hermes' category folders) are its skills. The folder picked can
 * also be one profile. `.env`, `auth.json`, `config.yaml`, `state.db` and the like are never read.
 */
export async function previewHermes(rawRoot: string, allowedRoots: readonly string[] = [os.homedir()]): Promise<WorkspacePreview> {
  const fs = await openRoot(rawRoot, allowedRoots);
  const bots: ImportedBotDraft[] = [];

  async function hermesBot(dir: string, fallbackName: string): Promise<ImportedBotDraft | null> {
    const at = (...parts: string[]) => path.join(dir, ...parts);
    const soul = await fs.text(at("SOUL.md"));
    const identity = await fs.text(at("IDENTITY.md"));
    const persona = await fs.text(at("PERSONA.md"));
    const memory: ImportedFile[] = [];
    const texts = new Map<string, Set<string>>();
    const names = new Set<string>();
    const addMemory = (file: ImportedFile, from: string) => {
      // The same file kept in two places (Hermes moved MEMORY.md / USER.md into memories/): each text once,
      // and a different copy is kept beside it under a free name instead of overwriting it.
      const seen = texts.get(file.name.toLowerCase()) ?? new Set<string>();
      texts.set(file.name.toLowerCase(), seen);
      if (seen.has(file.text.trim())) return;
      seen.add(file.text.trim());
      let name = file.name;
      for (let n = 1; names.has(name.toLowerCase()); n++) name = file.name.replace(/(\.[^.]+)?$/, (ext) => `-${from}${n > 1 ? `-${n}` : ""}${ext}`);
      names.add(name.toLowerCase());
      memory.push({ name, text: file.text });
    };
    for (const file of await fs.markdownIn(at("memories"))) addMemory(file, "memories");
    for (const name of ["MEMORY.md", "USER.md"]) {
      const value = await fs.text(at(name));
      if (value !== null) addMemory({ name, text: value }, "root");
    }
    for (const file of await fs.markdownIn(at("memory"))) addMemory(file, "memory");
    const skills = await fs.nestedSkillsIn(at("skills"));
    const instructions = join(soul, identity ? `## Identity\n\n${identity}` : null, persona ? `## Persona\n\n${persona}` : null);
    if (!instructions && !memory.length && !skills.length) return null;
    const name = nameFromIdentity(identity, fallbackName.slice(0, 60));
    return { key: fs.rel(dir), name, instructions, memory, skills, color: null };
  }

  // The home itself: "Hermes", or the profile's name when the folder picked is one profile. Picking the
  // `profiles` folder itself imports each profile in it.
  const pickedProfiles = path.basename(fs.root) === "profiles";
  if (!pickedProfiles) {
    const inProfiles = path.basename(path.dirname(fs.root)) === "profiles";
    const home = await hermesBot(fs.root, inProfiles ? path.basename(fs.root) : "Hermes");
    if (home) bots.push(home);
  }
  const profiles = pickedProfiles ? fs.root : path.join(fs.root, "profiles");
  for (const name of (await fs.entries(profiles)).dirs) {
    if (bots.length >= IMPORT_LIMITS.bots) { fs.skipped.push({ path: fs.rel(path.join(profiles, name)), reason: "limit" }); continue; }
    const bot = await hermesBot(path.join(profiles, name), name);
    if (bot) bots.push(bot);
  }
  return { source: "hermes", root: fs.root, bots, skipped: uniqueSkips(fs.skipped) };
}

export function previewWorkspace(source: WorkspaceSource, root?: string, allowedRoots?: readonly string[]) {
  const typed = root?.trim();
  // `~/…` as people type it: the gateway's home folder.
  const target = !typed ? defaultWorkspaceRoot(source) : typed === "~" || /^~[\\/]/.test(typed) ? path.join(os.homedir(), typed.slice(1)) : typed;
  return source === "openclaw" ? previewOpenClaw(target, allowedRoots) : previewHermes(target, allowedRoots);
}

/** What the gateway does with each picked Bot. Injected, so this module never knows the Bot store. */
export type WorkspaceImportTarget = {
  createBot: (input: { name: string; instructions: string; color: string | null; source: WorkspaceSource }) => Promise<{ slug: string }>;
  writeMemory: (slug: string, file: ImportedFile) => Promise<void>;
  writeSkill: (slug: string, skill: ImportedFile) => Promise<void>;
};

/**
 * Import the picked Bots. The preview is read again here (never taken from the browser), so what lands is
 * exactly what's on disk now, under the same checks. File names are reduced to a safe base name.
 */
export async function importWorkspace(
  input: { source: WorkspaceSource; root?: string; keys: readonly string[]; allowedRoots?: readonly string[] },
  target: WorkspaceImportTarget,
): Promise<{ imported: Array<{ key: string; slug: string; name: string; memory: number; skills: number }>; skipped: ImportSkip[] }> {
  const preview = await previewWorkspace(input.source, input.root, input.allowedRoots);
  const wanted = new Set(input.keys);
  const imported = [];
  for (const draft of preview.bots.filter((bot) => wanted.has(bot.key))) {
    const { slug } = await target.createBot({ name: draft.name, instructions: draft.instructions, color: draft.color, source: input.source });
    for (const file of draft.memory) await target.writeMemory(slug, { name: safeFileName(file.name, ".md"), text: file.text });
    for (const skill of draft.skills) await target.writeSkill(slug, { name: safeFileName(skill.name, ""), text: skill.text });
    imported.push({ key: draft.key, slug, name: draft.name, memory: draft.memory.length, skills: draft.skills.length });
  }
  return { imported, skipped: preview.skipped };
}

/** A base name with no folders, dots in front or odd characters; `ext` is added when missing. */
export function safeFileName(name: string, ext: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/^\.+/, "").replace(/[^\w.-]+/g, "-").slice(0, 80) || "imported";
  return ext && !base.toLowerCase().endsWith(ext) ? base + ext : base;
}
