// A Vault source (the opt-in 1Password connection) has to survive every other Vault write, clear on
// reload, and never hand its token to the app. The routes are driven directly here.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVault, type Vault } from "./vault.mts";
import { createVaultRoutes, type OnePasswordSource } from "./routes/vault.mts";

const TOKEN = "ops_SOURCETOKEN0123456789abcdefgh";
const VAULT_ID = "vault-work";
const SUMMARY = { id: "1password" as const, vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null };

type TempVault = Vault & { dir: string; reopen: () => Vault };

async function tempVault(t: TestContext): Promise<TempVault> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const open = () => createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") });
  // A second instance reads the same files, standing in for a node that synced vault.enc over.
  return Object.assign(open(), { dir, reopen: open });
}

type Call = { status: number; body: any; headers: Record<string, string>; handled: boolean };

function harness(vault: Vault, client?: OnePasswordSource) {
  const routes = createVaultRoutes({
    vault,
    onePassword: client,
    requireJson: () => {},
    readBody: async (req) => ((req as unknown as { body?: unknown }).body ?? {}) as Record<string, any>,
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });
  return async (method: string, target: string, body?: unknown): Promise<Call> => {
    const req = { method, headers: { "content-type": "application/json" }, body } as unknown as IncomingMessage;
    const res = {} as ServerResponse & Call;
    const handled = await routes.handle(req, res, new URL(`http://gateway${target}`));
    return { handled, status: res.status, body: res.body, headers: res.headers ?? {} };
  };
}

test("a connected source survives create, update, remove, saveLogin and importItems", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" });
  const expected = { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" };

  const login = await vault.create({ type: "login", website: "github.com", username: "octo", password: "pw" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "create keeps the source");
  await vault.update(login.id, { username: "octo2" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "update keeps the source");
  await vault.saveLogin({ website: "gitlab.com", username: "octo", password: "pw2" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "saveLogin keeps the source");
  await vault.importItems([{ type: "login", website: "example.com", username: "me", password: "pw3" }]);
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "importItems keeps the source");
  await vault.remove(login.id);
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "remove keeps the source");

  // Everything above is in the file, not just in memory.
  assert.deepEqual(await vault.reopen().sources(), { onepassword: expected });
  assert.equal(await vault.reopen().sourceToken(), TOKEN);
});

test("a partial update keeps the saved token, and disconnect wipes it from the vault file", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.deepEqual(await vault.setSource({ lastPullAt: "2026-12-19T11:00:00.000Z" }), { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T11:00:00.000Z" });
  assert.equal(await vault.sourceToken(), TOKEN, "a field left out keeps its saved value");

  await vault.create({ type: "login", website: "github.com", username: "octo", password: "pw" });
  assert.deepEqual(await vault.clearSource(), { ok: true });
  assert.deepEqual(await vault.sources(), { onepassword: null });
  assert.equal(await vault.sourceToken(), null);
  assert.deepEqual(await vault.reopen().sources(), { onepassword: null }, "the disconnection is saved");
  assert.equal((await vault.reopen().list()).length, 1, "the logins a source pulled stay after a disconnect");
  assert.ok(!(await readFile(path.join(vault.dir, "vault.enc"), "utf8")).includes(TOKEN));
});

test("reload picks up a vault.enc another node wrote, source included", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(await vault.sourceToken(), TOKEN);

  const elsewhere = vault.reopen();
  await elsewhere.setSource({ token: "ops_SYNCEDTOKEN0123456789abcdefgh", vaultId: "vault-synced", vaultName: "Synced" });
  assert.equal(await vault.sourceToken(), TOKEN, "the cached source is served until reload");

  await vault.reload();
  assert.deepEqual(await vault.sources(), { onepassword: { id: "1password", vaultId: "vault-synced", vaultName: "Synced", lastPullAt: null } });
  assert.equal(await vault.sourceToken(), "ops_SYNCEDTOKEN0123456789abcdefgh");
});

test("the source routes answer before the item routes and are never cached", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault);
  const empty = await call("GET", "/api/vault/sources");
  assert.equal(empty.status, 200, "\"sources\" is not read as an item id");
  assert.deepEqual(empty.body, { onepassword: null });
  assert.equal(empty.headers["cache-control"], "no-store");

  const connected = await call("PUT", "/api/vault/sources/1password", { token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(connected.status, 200);
  assert.deepEqual(connected.body, SUMMARY);
  assert.equal(connected.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(connected.body).includes(TOKEN));

  const listed = await call("GET", "/api/vault/sources");
  assert.equal(listed.headers["cache-control"], "no-store");
  assert.deepEqual(listed.body, { onepassword: SUMMARY });
  assert.ok(!JSON.stringify(listed.body).includes(TOKEN), "the app never gets the token back");

  const removed = await call("DELETE", "/api/vault/sources/1password");
  assert.equal(removed.status, 200);
  assert.equal(removed.headers["cache-control"], "no-store");
  assert.deepEqual(removed.body, { ok: true });
  assert.deepEqual((await call("GET", "/api/vault/sources")).body, { onepassword: null });
});

test("the vault picker and a pull use the pasted token, else the saved one", async (t) => {
  const vault = await tempVault(t);
  const used: { token: string; vaultId?: string }[] = [];
  const client: OnePasswordSource = {
    listVaults: async ({ token }) => {
      used.push({ token });
      return [{ id: VAULT_ID, name: "Work" }, { id: "vault-two", name: "Two" }];
    },
    pull: async ({ token, vaultId }) => {
      used.push({ token, vaultId });
      return { items: [{ type: "login", title: "GitHub", websites: ["https://github.com"], username: "octo", password: "gh-secret", hints: "work", botCanRead: false }], ignored: 3 };
    },
  };
  const call = harness(vault, client);

  const noToken = await call("POST", "/api/vault/1password/vaults", {});
  assert.equal(noToken.status, 400, "nothing to authenticate with yet");
  assert.match(noToken.body.error, /token/i);

  const picker = await call("POST", "/api/vault/1password/vaults", { token: TOKEN });
  assert.equal(picker.status, 200);
  assert.deepEqual(picker.body, { vaults: [{ id: VAULT_ID, name: "Work" }, { id: "vault-two", name: "Two" }] });
  assert.equal(picker.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(picker.body).includes(TOKEN), "the picker never echoes the token");

  const noVault = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: "" });
  assert.equal(noVault.status, 400);

  const pulled = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(pulled.status, 200);
  assert.deepEqual(pulled.body, { added: 1, updated: 0, skipped: 0, ignored: 3, source: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: pulled.body.source.lastPullAt } });
  assert.equal(pulled.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(pulled.body).includes(TOKEN), "a pull's result carries no token");
  assert.deepEqual(used, [{ token: TOKEN }, { token: TOKEN, vaultId: VAULT_ID }]);
  assert.equal((await vault.sources()).onepassword?.vaultName, "Work", "a pull saves the connection");
  assert.equal(await vault.sourceToken(), TOKEN);

  // A later pull with no token pasted reuses the saved one.
  const second = await call("POST", "/api/vault/1password/pull", {});
  assert.equal(second.status, 200);
  assert.deepEqual(used.at(-1), { token: TOKEN, vaultId: VAULT_ID }, "the saved token and vault are reused");
  assert.equal((await vault.list()).length, 1, "a second pull updates instead of adding");
});

test("a double-click cannot start two pulls at once", async (t) => {
  const vault = await tempVault(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pulls = 0;
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      pulls++;
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  const first = call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already running/);
  release();
  assert.equal((await first).status, 200);
  assert.equal(pulls, 1, "only one pull ran");
});
