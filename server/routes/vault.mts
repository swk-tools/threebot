import type { IncomingMessage } from "node:http";
import type { Vault, VaultInput } from "../vault.mts";
import { listVaults, pullVault, type OnePasswordVault, type PullResult } from "../vault-1password.mts";
import { createRouter, type SendFn } from "./router.mts";

/** The 1Password calls, so a test can answer them without the CLI. */
export type OnePasswordSource = {
  listVaults: (options: { token: string }) => Promise<OnePasswordVault[]>;
  pull: (options: { token: string; vaultId: string }) => Promise<PullResult>;
};

const defaultSource: OnePasswordSource = {
  listVaults: (options) => listVaults(options),
  pull: (options) => pullVault(options),
};

/** Nothing about a connected source is cacheable: it holds a credential's status and counts. */
const NO_STORE = { "cache-control": "no-store" };

export function createVaultRoutes({ vault, send, readBody, requireJson, onePassword = defaultSource }: {
  vault: Vault;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<VaultInput>;
  requireJson: (req: IncomingMessage) => void;
  onePassword?: OnePasswordSource;
}) {
  const router = createRouter();
  const itemPath = /^\/api\/vault\/([\w-]+)$/;
  // One pull at a time: a double-click must not spend the service account's read limit twice.
  let pulling = false;

  /** The token to use: the one just pasted, else the saved one. Never echoed back. */
  async function tokenFor(body: VaultInput): Promise<string | null> {
    const submitted = typeof body.token === "string" ? body.token.trim() : "";
    return submitted || (await vault.sourceToken());
  }

  // Sources come before the item routes: "sources" is not an item id.
  router.get("/api/vault/sources", async ({ res }) => send(res, 200, await vault.sources(), NO_STORE));
  router.put("/api/vault/sources/1password", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await vault.setSource(await readBody(req)), NO_STORE);
  });
  router.delete("/api/vault/sources/1password", async ({ res }) => send(res, 200, await vault.clearSource(), NO_STORE));

  router.post("/api/vault/1password/vaults", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const token = await tokenFor(body);
    if (!token) return send(res, 400, { error: "Paste a 1Password service-account token first." }, NO_STORE);
    const vaults = await onePassword.listVaults({ token });
    return send(res, 200, { vaults }, NO_STORE);
  });

  router.post("/api/vault/1password/pull", async ({ req, res }) => {
    requireJson(req);
    if (pulling) return send(res, 409, { error: "A pull from 1Password is already running. Wait for it to finish." }, NO_STORE);
    pulling = true;
    try {
      const body = await readBody(req);
      const token = await tokenFor(body);
      if (!token) return send(res, 400, { error: "Paste a 1Password service-account token first." }, NO_STORE);
      const saved = (await vault.sources()).onepassword;
      const vaultId = String(body.vaultId ?? saved?.vaultId ?? "").trim();
      if (!vaultId) return send(res, 400, { error: "Pick a 1Password vault first." }, NO_STORE);
      const { items, ignored } = await onePassword.pull({ token, vaultId });
      const counts = await vault.importItems(items, { replacePasswords: true });
      const vaultName = typeof body.vaultName === "string" ? body.vaultName : saved?.vaultName ?? "";
      const source = await vault.setSource({ token, vaultId, vaultName, lastPullAt: new Date().toISOString() });
      console.log(`vault: pulled 1Password vault ${vaultId}: ${counts.added} added, ${counts.updated} updated, ${counts.skipped} unchanged, ${ignored} ignored`);
      return send(res, 200, { ...counts, ignored, source }, NO_STORE);
    } finally {
      pulling = false;
    }
  });

  router.get("/api/vault", async ({ res }) => send(res, 200, { items: await vault.list() }, { "cache-control": "no-store" }));
  router.post("/api/vault", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await vault.create(await readBody(req)));
  });
  router.post("/api/vault/import", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req, 8 << 20);
    const result = await vault.importItems(body.items);
    console.log(`vault: imported ${result.added} added, ${result.updated} updated, ${result.skipped} skipped`);
    return send(res, 200, result);
  });
  router.get("/api/vault/export.csv", async ({ res, url }) => {
    const type = url.searchParams.get("type") === "contact" ? "contact" : "login";
    console.log(`vault: exported ${type}s as CSV`);
    const name = type === "contact" ? "bot-vault-contacts.csv" : "bot-vault-logins.csv";
    return send(res, 200, await vault.exportCsv(type), { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
  });
  router.get(itemPath, async ({ res, url, match }) => {
    const reveal = url.searchParams.get("reveal") === "1";
    const item = await vault.get(match![1], { reveal });
    if (!item) return send(res, 404, { error: "not found" });
    if (reveal) console.log(`vault: revealed item ${match![1]} in the app`);
    return send(res, 200, item, { "cache-control": "no-store" });
  });
  router.put(itemPath, async ({ req, res, match }) => {
    requireJson(req);
    return send(res, 200, await vault.update(match![1], await readBody(req)));
  });
  router.delete(itemPath, async ({ res, match }) => send(res, 200, await vault.remove(match![1])));
  router.any(/^\/api\/vault(?:\/|$)/, ({ res }) => send(res, 404, { error: "not found" }));
  return { handle: router.handle };
}
