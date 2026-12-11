// Hermes gateway connections: which `hermes gateway` instances this Threebot talks to.
//
// Two files under `<botsRoot>/.botapp/hermes/`:
//   connections.json  names, URLs, looks (no secrets; safe to back up and to show in the app)
//   tokens.json       the API key per connection, mode 600, never sent to a browser or a log
//
// Threebot is only a client here: it never starts a Hermes process and never opens a profile's
// state.db. A connection is a URL plus the key that gateway's API server was started with.
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type HermesConnection = {
  id: string;
  name: string;
  /** The gateway's API origin, e.g. http://nas.local:8642 (no trailing slash, no path). */
  url: string;
  color: string;
  shape: string;
  /** "manual": added in Settings. "discovered": found read-only under ~/.hermes and then saved. */
  source: "manual" | "discovered";
  /** The Hermes profile name, when the connection came from a profile. */
  profile?: string | null;
  /** Off: kept in the list but not connected. */
  enabled: boolean;
  section?: string | null;
  createdAt: string;
  updatedAt: string;
};

/** What a browser sees: everything but the token, plus whether one is saved. */
export type PublicHermesConnection = HermesConnection & { hasToken: boolean };

export type HermesConnectionInput = {
  name?: unknown; url?: unknown; token?: unknown; color?: unknown; shape?: unknown;
  enabled?: unknown; section?: unknown; profile?: unknown; source?: unknown;
};

const ID = /^hm_[a-z0-9]{10,32}$/;
const COLORS = ["purple", "teal", "orange", "blue", "green", "pink", "amber", "red"];
const NAMED = new Set([...COLORS, "black", "white", "brown", "gray"]);
const MAX_CONNECTIONS = 32;
const MAX_TOKEN = 4_096;

export class HermesInputError extends Error {
  status = 400;
  readonly code: string;
  constructor(message: string, code = "invalid_input") { super(message); this.code = code; }
}

/** Normalizes a gateway URL to its origin. Only http(s) to a host; credentials in the URL are refused. */
export function normalizeGatewayUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new HermesInputError("Enter the gateway's address.", "url_required");
  let raw = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let url: URL;
  try { url = new URL(raw); } catch { throw new HermesInputError("That address isn't a valid URL.", "url_invalid"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new HermesInputError("Use an http:// or https:// address.", "url_protocol");
  if (url.username || url.password) throw new HermesInputError("Put the key in the key field, not in the address.", "url_credentials");
  if (!url.hostname) throw new HermesInputError("That address has no host.", "url_invalid");
  return url.origin;
}

/** A multiplexed profile written into the address, as `http://nas:8642/p/<profile>`. */
export function gatewayProfileFromUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]+\/p\/([\w.-]{1,64})\/?(?:[?#].*)?$/i.exec(value.trim());
  return match ? match[1] : null;
}

function cleanName(value: unknown, fallback: string): string {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "";
  return name || fallback;
}

function cleanColor(value: unknown, fallback: string): string {
  return typeof value === "string" && (NAMED.has(value) || /^#[0-9a-f]{6}$/i.test(value)) ? value.toLowerCase() : fallback;
}

function cleanShape(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[a-z0-9:_-]{1,64}$/i.test(value) ? value : fallback;
}

function cleanToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token) return null;
  if (token.length > MAX_TOKEN || /[\s\u0000-\u001f\u007f]/.test(token)) throw new HermesInputError("That key has spaces or control characters.", "token_invalid");
  return token;
}

async function writeAtomic(file: string, text: string, mode: number) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await fs.open(temp, "w", mode);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally { await handle.close(); }
  await fs.rename(temp, file);
  await fs.chmod(file, mode).catch(() => {});
}

async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(file, "utf8")) as T; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

export function createHermesConnections({ dir, now = () => new Date() }: { dir: string; now?: () => Date }) {
  const listFile = path.join(dir, "connections.json");
  const tokenFile = path.join(dir, "tokens.json");
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  async function readAll(): Promise<HermesConnection[]> {
    const raw = await readJsonFile<{ connections?: unknown }>(listFile, {});
    const list = Array.isArray(raw.connections) ? raw.connections : [];
    return list.filter((c): c is HermesConnection => !!c && typeof c === "object" && ID.test((c as HermesConnection).id) && typeof (c as HermesConnection).url === "string");
  }
  async function readTokens(): Promise<Record<string, string>> {
    const raw = await readJsonFile<{ tokens?: unknown }>(tokenFile, {});
    const tokens = raw.tokens && typeof raw.tokens === "object" ? raw.tokens as Record<string, unknown> : {};
    return Object.fromEntries(Object.entries(tokens).filter(([id, value]) => ID.test(id) && typeof value === "string")) as Record<string, string>;
  }
  const writeAll = (connections: HermesConnection[]) => writeAtomic(listFile, JSON.stringify({ version: 1, connections }, null, 2) + "\n", 0o644);
  const writeTokens = (tokens: Record<string, string>) => writeAtomic(tokenFile, JSON.stringify({ version: 1, tokens }) + "\n", 0o600);

  async function list(): Promise<PublicHermesConnection[]> {
    const [connections, tokens] = await Promise.all([readAll(), readTokens()]);
    return connections.map((c) => ({ ...c, hasToken: typeof tokens[c.id] === "string" }));
  }

  async function get(id: string): Promise<HermesConnection | null> {
    return (await readAll()).find((c) => c.id === id) ?? null;
  }

  /** The secret, for the server's own requests only. */
  async function token(id: string): Promise<string | null> {
    return (await readTokens())[id] ?? null;
  }

  async function allTokens(): Promise<string[]> {
    return Object.values(await readTokens());
  }

  function create(input: HermesConnectionInput): Promise<PublicHermesConnection> {
    return serial(async () => {
      const connections = await readAll();
      if (connections.length >= MAX_CONNECTIONS) throw new HermesInputError(`At most ${MAX_CONNECTIONS} Hermes gateways.`, "too_many");
      const url = normalizeGatewayUrl(input.url);
      const profile = typeof input.profile === "string" && /^[\w.-]{1,64}$/.test(input.profile) ? input.profile : gatewayProfileFromUrl(input.url);
      if (connections.some((c) => c.url === url && (c.profile ?? null) === profile)) throw new HermesInputError("That gateway is already connected.", "duplicate");
      const at = now().toISOString();
      const color = COLORS[connections.length % COLORS.length];
      const connection: HermesConnection = {
        id: `hm_${randomBytes(8).toString("hex")}`,
        name: cleanName(input.name, profile ? `Hermes (${profile})` : "Hermes"),
        url,
        color: cleanColor(input.color, color),
        shape: cleanShape(input.shape, "ball"),
        source: input.source === "discovered" ? "discovered" : "manual",
        profile,
        enabled: input.enabled !== false,
        section: typeof input.section === "string" && input.section.trim() ? input.section.trim().slice(0, 40) : null,
        createdAt: at,
        updatedAt: at,
      };
      const secret = cleanToken(input.token);
      if (secret) {
        const tokens = await readTokens();
        tokens[connection.id] = secret;
        await writeTokens(tokens);
      }
      await writeAll([...connections, connection]);
      return { ...connection, hasToken: !!secret };
    });
  }

  /** `token`: a string replaces it, "" or null clears it, absent keeps it. */
  function update(id: string, input: HermesConnectionInput): Promise<PublicHermesConnection> {
    return serial(async () => {
      const connections = await readAll();
      const index = connections.findIndex((c) => c.id === id);
      if (index < 0) throw Object.assign(new HermesInputError("No such Hermes gateway.", "not_found"), { status: 404 });
      const current = connections[index];
      const next: HermesConnection = {
        ...current,
        name: input.name === undefined ? current.name : cleanName(input.name, current.name),
        url: input.url === undefined ? current.url : normalizeGatewayUrl(input.url),
        // A new address says which profile it serves (`/p/<profile>`), or none.
        profile: input.url === undefined ? current.profile ?? null : gatewayProfileFromUrl(input.url),
        color: input.color === undefined ? current.color : cleanColor(input.color, current.color),
        shape: input.shape === undefined ? current.shape : cleanShape(input.shape, current.shape),
        enabled: typeof input.enabled === "boolean" ? input.enabled : current.enabled,
        section: input.section === undefined ? current.section ?? null : typeof input.section === "string" && input.section.trim() ? input.section.trim().slice(0, 40) : null,
        updatedAt: now().toISOString(),
      };
      if ((next.url !== current.url || (next.profile ?? null) !== (current.profile ?? null)) && connections.some((c, i) => i !== index && c.url === next.url && (c.profile ?? null) === (next.profile ?? null))) {
        throw new HermesInputError("That gateway is already connected.", "duplicate");
      }
      const tokens = await readTokens();
      if (input.token !== undefined) {
        const secret = input.token === null ? null : cleanToken(input.token);
        if (secret) tokens[id] = secret; else delete tokens[id];
        await writeTokens(tokens);
      }
      connections[index] = next;
      await writeAll(connections);
      return { ...next, hasToken: typeof tokens[id] === "string" };
    });
  }

  function remove(id: string): Promise<boolean> {
    return serial(async () => {
      const connections = await readAll();
      const rest = connections.filter((c) => c.id !== id);
      if (rest.length === connections.length) return false;
      const tokens = await readTokens();
      if (id in tokens) { delete tokens[id]; await writeTokens(tokens); }
      await writeAll(rest);
      return true;
    });
  }

  return { list, get, token, allTokens, create, update, remove, files: { listFile, tokenFile } };
}

export type HermesConnections = ReturnType<typeof createHermesConnections>;
