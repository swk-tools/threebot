// Read-only discovery of Hermes gateways on this machine: ~/.hermes and ~/.hermes/profiles/*.
//
// Only three small files are read per home: gateway_state.json (the running gateway's own status
// snapshot: pid, api_server host/port, served profiles), .env (API_SERVER_KEY/HOST/PORT) and nothing
// else. state.db is never opened, and nothing is ever started: Threebot talks to a profile only
// through the gateway that is already running for it.
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { HermesDiscovered } from "../../shared/hermes.mts";

export type DiscoveredGateway = Omit<HermesDiscovered, "added"> & {
  /** The profile's API key. Server-only: never sent to a browser. */
  apiKey: string | null;
  /** Multiplexed under the main gateway at /p/<profile>/ (vs. its own port). */
  multiplexed: boolean;
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8642;
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_FILE = 256 * 1024;

async function readSmall(file: string): Promise<string | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_FILE) return null;
    return await fs.readFile(file, "utf8");
  } catch { return null; }
}

/** KEY=value lines; quotes stripped, comments and `export ` ignored. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[key] = value;
  }
  return out;
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function hostForUrl(host: string): string {
  const h = !host || host === "0.0.0.0" || host === "::" ? DEFAULT_HOST : host;
  return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
}

type GatewayState = {
  pid?: number;
  served_profiles?: unknown;
  platforms?: { api_server?: { state?: string; metrics?: { host?: string; port?: number } } };
};

async function readHome(home: string) {
  const stateText = await readSmall(path.join(home, "gateway_state.json"));
  let state: GatewayState | null = null;
  try { state = stateText ? JSON.parse(stateText) as GatewayState : null; } catch { state = null; }
  const env = parseDotenv((await readSmall(path.join(home, ".env"))) ?? "");
  const api = state?.platforms?.api_server;
  const host = String(api?.metrics?.host ?? env.API_SERVER_HOST ?? DEFAULT_HOST);
  const portRaw = Number(api?.metrics?.port ?? env.API_SERVER_PORT ?? DEFAULT_PORT);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65536 ? portRaw : DEFAULT_PORT;
  const key = env.API_SERVER_KEY && env.API_SERVER_KEY.length >= 16 ? env.API_SERVER_KEY : null;
  const running = Boolean(state && alive(state.pid) && (api?.state ?? "connected") !== "disconnected");
  const served = Array.isArray(state?.served_profiles) ? (state!.served_profiles as unknown[]).filter((p): p is string => typeof p === "string") : [];
  return { url: `http://${hostForUrl(host)}:${port}`, key, running, hasState: Boolean(state), hasEnv: Object.keys(env).length > 0, served };
}

/** Every Hermes home under `root` (default ~/.hermes) that looks like a gateway. */
export async function discoverHermes(root = path.join(homedir(), ".hermes")): Promise<DiscoveredGateway[]> {
  const found: DiscoveredGateway[] = [];
  const main = await readHome(root);
  if (main.hasState || main.key) {
    found.push({ key: "default", name: "Hermes", profile: null, url: main.url, hasKey: Boolean(main.key), running: main.running, apiKey: main.key, multiplexed: false });
  }
  let names: string[] = [];
  try {
    names = (await fs.readdir(path.join(root, "profiles"), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { names = []; }
  for (const name of names.sort()) {
    if (!PROFILE_NAME.test(name)) continue;
    const home = await readHome(path.join(root, "profiles", name));
    const multiplexed = main.served.includes(name);
    if (!multiplexed && !home.hasState && !home.key) continue;
    found.push({
      key: `profile:${name}`, name: `Hermes · ${name}`, profile: name,
      url: multiplexed ? main.url : home.url,
      hasKey: Boolean(home.key), running: multiplexed ? main.running : home.running,
      apiKey: home.key, multiplexed,
    });
  }
  return found;
}
