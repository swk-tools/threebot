// A 1Password pull runs the real `op` CLI; these tests run a fake one from a folder at the front of
// PATH, so argument handling, the child environment and the error mapping are exercised for real.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVault, type Vault } from "./vault.mts";
import { createBotTools, type BotToolsDeps, type ToolResult } from "./vault-mcp.mts";
import { ONEPASSWORD_CLI_URL, findOp, listVaults, opCommand, pullVault } from "./vault-1password.mts";

const windows = process.platform === "win32";
const TOKEN = "ops_TESTTOKEN0123456789abcdefghij";
const VAULT_ID = "vault-work";

// Answers `op vault list`, `op item list --vault …` and `op item get …` from fixture files, and
// records which arguments and environment it was given.
const SHIM = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const dir = process.env.FAKE_OP_DIR;
if (process.env.FAKE_OP_LOG) {
  appendFileSync(process.env.FAKE_OP_LOG, JSON.stringify({ args, envToken: Boolean(process.env.OP_SERVICE_ACCOUNT_TOKEN), argvHasToken: args.some((arg) => arg.startsWith("ops_")) }) + "\\n");
}
const mode = process.env.FAKE_OP_MODE || "ok";
if (mode === "auth") {
  process.stderr.write("[ERROR] 2026/01/01 401: invalid service account token\\n");
  process.exit(1);
}
if (mode === "ratelimit") {
  process.stderr.write("[ERROR] 429 Too Many Requests: hourly read limit reached\\n");
  process.exit(1);
}
if (mode === "echo") {
  process.stderr.write("failed for token " + process.env.OP_SERVICE_ACCOUNT_TOKEN + "\\n");
  process.exit(1);
}
if (mode === "garbage") {
  process.stdout.write("op: something went sideways\\n");
  process.exit(0);
}
if (mode === "slow") await new Promise((resolve) => setTimeout(resolve, 8000));
const read = (name) => readFileSync(path.join(dir, name), "utf8");
if (args[0] === "vault" && args[1] === "list") process.stdout.write(read("vaults.json"));
else if (args[0] === "item" && args[1] === "list") process.stdout.write(read("items-" + args[args.indexOf("--vault") + 1] + ".json"));
else if (args[0] === "item" && args[1] === "get") process.stdout.write(read(args[2] + ".json"));
else {
  process.stderr.write("fake op: unexpected arguments " + args.join(" ") + "\\n");
  process.exit(2);
}
`;

const VAULTS = [{ id: VAULT_ID, name: "Work" }, { id: "vault-empty", name: "Empty", items: 0 }];

const ITEM_LIST = [
  { id: "item-github", title: "GitHub", vault: { id: VAULT_ID, name: "Work" }, category: "LOGIN", urls: [{ href: "https://github.com", label: "website", primary: true }], additional_information: "octo@example.com" },
  { id: "item-multi", title: "Acme", category: "LOGIN", urls: [{ href: "https://app.acme.test", primary: false }, { href: "https://acme.test", primary: true }, { href: "https://admin.acme.test", primary: false }] },
  { id: "item-apikey", title: "Acme API key", category: "API_CREDENTIAL" },
  { id: "item-note", title: "Safe combination", category: "SECURE_NOTE" },
  { id: "item-card", title: "Company card", category: "CREDIT_CARD" },
];

const ITEMS: Record<string, unknown> = {
  "item-github": {
    id: "item-github", title: "GitHub", category: "LOGIN",
    urls: [{ href: "https://github.com", label: "website", primary: true }],
    fields: [
      { id: "username", label: "username", purpose: "USERNAME", value: "octo@example.com" },
      { id: "password", label: "password", purpose: "PASSWORD", value: "gh-website-secret" },
      { id: "notesPlain", label: "notesPlain", purpose: "NOTES", value: "Use for work" },
    ],
  },
  "item-multi": {
    id: "item-multi", title: "Acme", category: "LOGIN",
    urls: [{ href: "https://app.acme.test", primary: false }, { href: "https://acme.test", primary: true }, { href: "https://admin.acme.test", primary: false }],
    fields: [
      { id: "username", label: "username", purpose: "USERNAME", value: "ada" },
      { id: "password", label: "password", purpose: "PASSWORD", value: "acme-secret" },
    ],
  },
  // API credentials keep their host in a field rather than urls[].
  "item-apikey": {
    id: "item-apikey", title: "Acme API key", category: "API_CREDENTIAL",
    urls: [],
    fields: [
      { id: "hostname", label: "hostname", value: "https://api.acme.test" },
      { id: "credential", label: "credential", purpose: "PASSWORD", value: "api-token-secret" },
      { id: "notesPlain", label: "notesPlain", purpose: "NOTES", value: "Rotate every 90 days" },
    ],
  },
};

function withPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [key]: [dir, env[key] ?? ""].filter(Boolean).join(path.delimiter) };
}

type Shim = {
  /** Environment for one `op` call; `mode` picks how the fake behaves. */
  env: (mode?: string) => NodeJS.ProcessEnv;
  /** Rewrites a fixture between calls. */
  write: (name: string, value: unknown) => Promise<void>;
  /** Every call the fake saw, in order. */
  calls: () => Promise<{ args: string[]; envToken: boolean; argvHasToken: boolean }[]>;
};

async function fakeOp(t: TestContext): Promise<Shim> {
  const root = await mkdtemp(path.join(tmpdir(), "fake-op-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bin = path.join(root, "bin");
  const fixtures = path.join(root, "fixtures");
  await mkdir(bin, { recursive: true });
  await mkdir(fixtures, { recursive: true });
  await writeFile(path.join(fixtures, "fake-op.mjs"), SHIM, "utf8");
  const write = async (name: string, value: unknown) => writeFile(path.join(fixtures, name), typeof value === "string" ? value : JSON.stringify(value), "utf8");
  await write("vaults.json", VAULTS);
  await write(`items-${VAULT_ID}.json`, ITEM_LIST);
  for (const [name, item] of Object.entries(ITEMS)) await write(`${name}.json`, item);
  if (windows) {
    await writeFile(path.join(bin, "op.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0..\\fixtures\\fake-op.mjs" %*\r\n`, "utf8");
  } else {
    await writeFile(path.join(bin, "op"), SHIM, "utf8");
    await chmod(path.join(bin, "op"), 0o755);
  }
  const log = path.join(root, "calls.log");
  return {
    env: (mode = "ok") => ({ ...withPath({ ...process.env }, bin), FAKE_OP_DIR: fixtures, FAKE_OP_LOG: log, FAKE_OP_MODE: mode }),
    write,
    calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

async function tempVault(t: TestContext): Promise<Vault & { dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "op-vault-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return Object.assign(createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") }), { dir });
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");
const statusOf = (error: unknown) => (error as { status?: number }).status;
const messageOf = (error: unknown) => (error as Error).message;

test("the token goes to the child's environment and never into its arguments", async (t) => {
  const shim = await fakeOp(t);
  const vaults = await listVaults({ token: TOKEN, env: shim.env() });
  assert.deepEqual(vaults, [{ id: VAULT_ID, name: "Work" }, { id: "vault-empty", name: "Empty" }]);
  const calls = await shim.calls();
  assert.deepEqual(calls, [{ args: ["vault", "list", "--format=json"], envToken: true, argvHasToken: false }]);
  const previous = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  assert.equal(previous, undefined, "the gateway's own environment is never given the token");
});

test("a Windows .cmd shim runs through cmd.exe with quoted arguments, never a shell string", () => {
  const shimCmd = "C:\\Users\\Test User\\bin\\op.cmd";
  const wrapped = opCommand(shimCmd, ["item", "get", "abc"], "win32");
  assert.match(wrapped.command, /cmd\.(exe|com)$/i);
  assert.equal(wrapped.windowsVerbatimArguments, true);
  assert.deepEqual(wrapped.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(wrapped.args[3], '""C:\\Users\\Test User\\bin\\op.cmd" "item" "get" "abc""');
  assert.ok(wrapped.args[3].startsWith('""') && wrapped.args[3].endsWith('""'), "the line is wrapped so cmd.exe keeps its quotes");
  assert.deepEqual(opCommand("/usr/local/bin/op", ["vault", "list"], "linux"), { command: "/usr/local/bin/op", args: ["vault", "list"] });
});

test("a pull maps 1Password items to Vault logins and counts what it left alone", async (t) => {
  const shim = await fakeOp(t);
  assert.ok(findOp(shim.env()), "the fake op is found on PATH");
  const result = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
  assert.equal(result.ignored, 2, "the secure note and the credit card are counted, not imported");
  assert.deepEqual(result.items.map((item) => item.title), ["GitHub", "Acme", "Acme API key"]);

  const [github, acme, apiKey] = result.items;
  assert.deepEqual(github, { type: "login", title: "GitHub", websites: ["https://github.com"], username: "octo@example.com", password: "gh-website-secret", hints: "Use for work", botCanRead: false });
  assert.deepEqual(acme.websites, ["https://acme.test", "https://app.acme.test", "https://admin.acme.test"], "the primary URL comes first and the rest keep their order");
  assert.deepEqual(apiKey.websites, ["https://api.acme.test"], "an API credential's host field is its site");
  assert.equal(apiKey.password, "api-token-secret");
  for (const item of result.items) assert.equal(item.botCanRead, false, "nothing pulled is readable by a Bot");

  const seen = (await shim.calls()).map((call) => call.args.join(" "));
  assert.deepEqual(seen.slice(0, 2), [`item list --vault ${VAULT_ID} --format=json`, "item get item-github --format=json"]);
  assert.ok(!seen.some((line) => line.includes("item-note") || line.includes("item-card")), "a skipped category is never read");
});

test("missing op, a rejected token, a read limit, bad JSON and a timeout each get a readable message", async (t) => {
  const shim = await fakeOp(t);
  const noCli = await mkdtemp(path.join(tmpdir(), "no-op-"));
  t.after(() => rm(noCli, { recursive: true, force: true }));
  await assert.rejects(() => listVaults({ token: TOKEN, env: withPath({ ...process.env }, noCli) }), (error: unknown) => {
    assert.equal(statusOf(error), 503);
    assert.match(messageOf(error), /Install it from https:\/\/developer\.1password\.com/);
    assert.ok(messageOf(error).includes(ONEPASSWORD_CLI_URL));
    return true;
  });

  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("auth") }), (error: unknown) => {
    assert.equal(statusOf(error), 400);
    assert.match(messageOf(error), /rejected this service-account token/);
    return true;
  });

  await assert.rejects(() => pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env("ratelimit") }), (error: unknown) => {
    assert.equal(statusOf(error), 429);
    assert.match(messageOf(error), /read limit/);
    return true;
  });

  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("garbage") }), (error: unknown) => {
    assert.equal(statusOf(error), 502);
    assert.ok(!messageOf(error).includes("sideways"), "the CLI's own output is never echoed");
    return true;
  });

  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("slow"), timeoutMs: 300 }), (error: unknown) => {
    assert.equal(statusOf(error), 504);
    assert.match(messageOf(error), /didn't answer in time/);
    return true;
  });
});

test("nothing a failed call reports contains the token", async (t) => {
  const shim = await fakeOp(t);
  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("echo") }), (error: unknown) => {
    assert.ok(!messageOf(error).includes(TOKEN), "the token is redacted out of the CLI's stderr");
    assert.match(messageOf(error), /1Password CLI failed/);
    return true;
  });
});

test("a vault id that would read as an option is refused before anything runs", async (t) => {
  const shim = await fakeOp(t);
  for (const vaultId of ["-vault-work", "--help", "vault work", ""]) {
    await assert.rejects(() => pullVault({ token: TOKEN, vaultId, env: shim.env() }), (error: unknown) => {
      assert.equal(statusOf(error), 400);
      return true;
    });
  }
  assert.deepEqual(await shim.calls(), [], "no process is started for a bad vault id");
});

test("a pull lands in the Vault: dedupe on re-pull, a cleared password clears, Bots never read a pulled login", async (t) => {
  const shim = await fakeOp(t);
  const vault = await tempVault(t);
  // Saved before the first pull: the GitHub login is updated, the Acme login loses a password that was cleared.
  await vault.create({ type: "login", website: "https://github.com", username: "octo@example.com", password: "old-github-secret" });
  await vault.create({ type: "login", website: "https://acme.test", username: "ada", password: "stale-acme-secret" });

  const pull = async () => {
    const { items, ignored } = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
    const counts = await vault.importItems(items, { replacePasswords: true });
    return { ...counts, ignored };
  };

  assert.deepEqual(await pull(), { added: 1, updated: 2, skipped: 0, ignored: 2 });
  const logins = (await vault.list()).filter((item) => item.type === "login");
  assert.deepEqual(logins.map((login) => login.domain).sort(), ["acme.test", "api.acme.test", "github.com"], "the two saved logins were updated, the API key was added");
  for (const login of logins) assert.notEqual(login.botCanRead, true, "no pulled login is readable by a Bot");
  const acme = logins.find((login) => login.domain === "acme.test")!;
  assert.deepEqual(acme.websites, ["https://acme.test", "https://app.acme.test", "https://admin.acme.test"]);
  assert.equal(acme.hasPassword, true);
  assert.equal((await vault.get(acme.id, { reveal: true }))!.password, "acme-secret", "the pull's password replaces the saved one");
  const github = logins.find((login) => login.domain === "github.com")!;
  assert.equal((await vault.get(github.id, { reveal: true }))!.password, "gh-website-secret");

  // Same fixtures again: nothing changes.
  assert.deepEqual(await pull(), { added: 0, updated: 0, skipped: 3, ignored: 2 });

  // 1Password drops the Acme password, so the Vault drops it too instead of keeping the old one.
  await shim.write("item-multi.json", { ...(ITEMS["item-multi"] as { fields: unknown[] }), fields: [{ id: "username", label: "username", purpose: "USERNAME", value: "ada" }, { id: "password", label: "password", purpose: "PASSWORD", value: "" }] });
  assert.deepEqual(await pull(), { added: 0, updated: 1, skipped: 2, ignored: 2 });
  const cleared = (await vault.list()).find((login) => login.domain === "acme.test")!;
  assert.equal(cleared.hasPassword, false, "a password cleared in 1Password clears in the Vault");
});

test("the service-account token never reaches the app, a Bot, a CSV export or the vault file", async (t) => {
  const shim = await fakeOp(t);
  const vault = await tempVault(t);
  const source = await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.deepEqual(source, { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null });

  const { items } = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
  await vault.importItems(items, { replacePasswords: true });
  await vault.setSource({ lastPullAt: "2026-12-19T10:00:00.000Z" });

  const sources = await vault.sources();
  assert.deepEqual(sources, { onepassword: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" } });
  assert.ok(!JSON.stringify(sources).includes(TOKEN), "GET /api/vault/sources never carries the token");

  const tools = createBotTools({
    vault,
    findBotByThread: async (id) => (id === "thread-1" ? { slug: "scout", name: "Scout", mainThreadId: "thread-1" } : null),
    listTabs: async () => [],
    typeIntoTab: async () => {},
    secretsDir: path.join(vault.dir, "t3-secrets"),
    tokenDir: path.join(vault.dir, "bot-secrets"),
  } as BotToolsDeps);
  t.after(() => (tools.ready as Promise<unknown>).catch(() => {}));
  const listed = textOf(await tools.callTool("vault_list", {}));
  assert.ok(!listed.includes(TOKEN), "vault_list never carries the token");
  assert.ok(!listed.includes("api-token-secret"), "vault_list never carries an item secret either");

  const csv = await vault.exportCsv("login");
  assert.ok(csv.includes("Acme"), "the export holds the pulled logins");
  assert.ok(!csv.includes(TOKEN), "a CSV export never carries the token");

  const stored = await readFile(path.join(vault.dir, "vault.enc"), "utf8");
  assert.ok(!stored.includes(TOKEN), "the token is not in the vault file in plain text");

  // A fresh instance (or a node-synced vault.enc) sees the connection without a restart.
  await vault.reload();
  assert.equal(await vault.sourceToken(), TOKEN);
  assert.deepEqual(await vault.sources(), { onepassword: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" } });
});
