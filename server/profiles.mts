import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./file-lock.mts";
import { findT3, issueT3Token } from "./t3-setup.mts";
import { T3Client } from "./t3rpc.mts";

/**
 * Another user profile: its own gateway process, data folder and T3 Code environment. It never gets
 * the default profile's T3 token, Vault or sessions, and only answers on this device.
 */
/** "isolated" (the default) runs its own T3 Code environment. "shared-t3" is a workspace on the
 * primary profile's T3 Code environment: its own Bots, rooms, memory, settings and Vault, but the
 * primary's signed-in providers. */
export type ProfileIsolation = "isolated" | "shared-t3";
export type Profile = {
  id: string; name: string; port: number; color?: ProfileColor; avatar?: ProfileAvatar; archived?: boolean;
  t3Url: string; environmentId: string; t3SecretsDir?: string; isolation?: ProfileIsolation;
};
export type UserProfile = {
  id: string; name: string; url: string; port?: number; color?: ProfileColor; avatar?: ProfileAvatar;
  archived?: boolean; t3Url?: string; t3SecretsDir?: string; isolation?: ProfileIsolation;
};
const ID = /^[a-z][a-z0-9-]{0,31}$/;
export const PROFILE_COLORS = ["slate", "blue", "green", "purple", "rose", "amber"] as const;
type ProfileColor = typeof PROFILE_COLORS[number];
const PROFILE_AVATARS = ["initials", "person", "work", "book", "code", "star"] as const;
type ProfileAvatar = typeof PROFILE_AVATARS[number];
const BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;
const HEALTHY_RESET_MS = 30_000;
function profileStyle(value: { name?: unknown; color?: unknown; avatar?: unknown }) {
  if (typeof value.name !== "string" || !value.name.trim() || value.name.trim().length > 40) throw new Error("Profile names must be 1–40 characters");
  if (value.color !== undefined && !PROFILE_COLORS.includes(value.color as ProfileColor)) throw new Error("Choose a profile color");
  if (value.avatar !== undefined && !PROFILE_AVATARS.includes(value.avatar as ProfileAvatar)) throw new Error("Choose a profile avatar");
  return { name: value.name.trim(), color: (value.color ?? "slate") as ProfileColor, avatar: (value.avatar ?? "initials") as ProfileAvatar };
}

const primary = { id: "personal", name: "Personal" };
/** The default profile's Tailscale listener, when none is configured (remote-access.mts). Profiles keep off it. */
const tailnetDefault = (primaryPort: number) => primaryPort + 1;
const profileFile = (home: string) => path.join(home, "profiles.json");
const personalFile = (home: string) => path.join(home, "personal-profile.json");
export function personalProfile(home: string) {
  const file = personalFile(home);
  return existsSync(file) ? { ...primary, ...profileStyle(JSON.parse(readFileSync(file, "utf8"))) } : primary;
}
const profileHome = (home: string, id: string) => path.join(home, "profiles", id);
const profileHost = (id: string) => `${id}.threebot.localhost`;
export const profileUrl = (p: { id: string; port: number }) => `http://${p.id === primary.id ? "127.0.0.1" : profileHost(p.id)}:${p.port}`;

/** Where the default profile's T3 Code leaves secret-card values, as the gateway works it out. */
export const defaultT3SecretsDir = (env: NodeJS.ProcessEnv = process.env) => env.T3_SECRETS_DIR ?? path.join(homedir(), ".t3", "userdata", "secrets", "files");
/** The real path, through symlinks (macOS's /tmp is /private/tmp), even for a folder that doesn't exist yet. */
function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try { return realpathSync(resolved); }
  catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
  }
}
/** A profile reading another profile's secrets folder (or one inside or around it) would take its Vault logins. */
function sharesSecrets(dir: string, other: string) {
  const a = canonical(dir), b = canonical(other);
  const within = (root: string, candidate: string) => { const rel = path.relative(root, candidate); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };
  return within(a, b) || within(b, a);
}

function effectiveSecretsDir(home: string, profile: Pick<Profile, "id" | "t3SecretsDir">): string {
  return profile.t3SecretsDir ?? path.join(profileHome(home, profile.id), "t3-secrets");
}

function assertNoSecretsOverlap(
  home: string,
  candidateDir: string,
  primaryT3SecretsDir: string,
  profiles: Profile[],
  excludeId?: string,
  ignorePrimary: boolean = false,
) {
  // A shared-t3 profile runs on the primary's T3 environment, so its (own-folder) secrets
  // directory is checked only against other profiles, never against the primary's.
  if (!ignorePrimary && [candidateDir, ...(excludeId ? [profileHome(home, excludeId)] : [])].some(dir => sharesSecrets(dir, primaryT3SecretsDir))) {
    throw new Error("Choose the secrets directory of this profile's own T3 Code environment");
  }
  for (const other of profiles) {
    if (other.id === excludeId) continue;
    // Removing a profile deletes its folder, so no secrets directory may sit in or around another's.
    const theirs = [profileHome(home, other.id), ...(other.t3SecretsDir ? [other.t3SecretsDir] : [])];
    const ours = excludeId ? [candidateDir, profileHome(home, excludeId)] : [candidateDir];
    if (theirs.some(dir => ours.some(mine => sharesSecrets(mine, dir)))) {
      throw new Error("Choose a secrets directory that does not overlap with another profile's T3 secrets directory");
    }
  }
}

export function normalizeT3Url(input: string) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("T3 URL must be an HTTP origin, such as http://127.0.0.1:4773");
  }
  return url.origin;
}

export function readProfiles(home: string, primaryPort: number): Profile[] {
  const file = profileFile(home);
  if (!existsSync(file)) return [];
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(value)) throw new Error("profiles.json must contain an array");
  const ids = new Set([primary.id]);
  const ports = new Set([primaryPort]);
  // Who owns each T3 URL / environment. Isolated profiles each need their own; shared-t3
  // profiles reuse the primary's environment, so a collision is only refused across that boundary.
  const t3Owners = new Map<string, ProfileIsolation>();
  const environmentOwners = new Map<string, ProfileIsolation>();
  for (const profile of value as Profile[]) {
    if (!profile || typeof profile.id !== "string" || !ID.test(profile.id) || ids.has(profile.id)) throw new Error("Invalid or duplicate profile ID");
    profileStyle(profile);
    if (profile.archived !== undefined && typeof profile.archived !== "boolean") throw new Error("Invalid archived flag");
    if (!Number.isInteger(profile.port) || profile.port < 1024 || profile.port > 65535 || ports.has(profile.port)) throw new Error("Each profile needs its own port between 1024 and 65535");
    ids.add(profile.id);
    ports.add(profile.port);
    if (typeof profile.t3Url !== "string") throw new Error("Each profile needs a T3 URL");
    profile.t3Url = normalizeT3Url(profile.t3Url);
    if (profile.isolation !== undefined && profile.isolation !== "isolated" && profile.isolation !== "shared-t3") throw new Error("Invalid profile isolation mode");
    const isolation: ProfileIsolation = profile.isolation ?? "isolated";
    if (typeof profile.environmentId !== "string" || !profile.environmentId) throw new Error("Each profile needs its own T3 Code environment");
    const collides = (owner: ProfileIsolation | undefined) => owner !== undefined && !(owner === "shared-t3" && isolation === "shared-t3");
    if (collides(t3Owners.get(profile.t3Url)) || collides(environmentOwners.get(profile.environmentId))) throw new Error("Each profile needs its own T3 Code environment");
    if (profile.t3SecretsDir !== undefined && (typeof profile.t3SecretsDir !== "string" || !path.isAbsolute(profile.t3SecretsDir))) throw new Error("T3 secrets directory must be an absolute path");
    if (!t3Owners.has(profile.t3Url)) t3Owners.set(profile.t3Url, isolation);
    if (!environmentOwners.has(profile.environmentId)) environmentOwners.set(profile.environmentId, isolation);
  }
  return value as Profile[];
}

async function readEnvironment(url: string, signal = AbortSignal.timeout(3000)) {
  const response = await fetch(`${url}/.well-known/t3/environment`, { signal, redirect: "error" });
  if (!response.ok) throw new Error(`T3 Code at ${url} returned HTTP ${response.status}`);
  const descriptor = await response.json();
  if (typeof descriptor?.environmentId !== "string" || !descriptor.environmentId) throw new Error(`T3 Code at ${url} did not give an environment ID`);
  return descriptor;
}

async function environmentDescriptor(url: string, signal?: AbortSignal) {
  const descriptor = await readEnvironment(url, signal);
  return {
    id: descriptor.environmentId as string,
    label: typeof descriptor.label === "string" ? descriptor.label.slice(0, 120) : null,
    version: typeof descriptor.serverVersion === "string" ? descriptor.serverVersion.slice(0, 80) : null,
  };
}

export function createProfileT3Guard(url: string, expected: string) {
  if (!expected) throw new Error("Missing T3 Code environment identity for this profile");
  let pending: Promise<Awaited<ReturnType<typeof readEnvironment>>> | undefined;
  return () => {
    // Coalesce only overlapping reads; a finished check cannot authorize a later connection.
    pending ??= readEnvironment(url)
      .catch(() => { throw Object.assign(new Error("This profile's T3 Code environment is unavailable"), { status: 503 }); })
      .then(descriptor => {
        if (descriptor.environmentId !== expected) throw Object.assign(new Error("This address now points to a different T3 Code environment"), { status: 409 });
        return descriptor;
      })
      .finally(() => { pending = undefined; });
    return pending;
  };
}
const environmentId = async (url: string) => (await environmentDescriptor(url)).id;

export type ProfileGatewayDiagnostic = {
  gatewayError: string | null;
  retryInMs: number | null;
};

type ProfileConnection = {
  url: string; label?: string | null; version?: string | null;
  status: "connected" | "offline" | "different-environment" | "token-required" | "unchecked" | "archived";
  gateway?: "available" | "unavailable" | "archived";
  gatewayError?: string | null;
  retryInMs?: number | null;
  /** Enabled providers whose status is not "ready" on this T3 (a sign-in is usually missing). */
  unreadyProviders?: Array<{ id: string; name: string; status: string; message?: string | null }>;
};

/** Enabled providers that are not ready on the target T3 (a sign-in is usually missing). Best-effort: any failure reads as none. */
async function unreadyProvidersFor(url: string, token: string): Promise<Array<{ id: string; name: string; status: string; message?: string | null }>> {
  const client = new T3Client({ baseUrl: url, token, clientLabel: "threebot profile diagnostics", timeoutMs: 2000 });
  try {
    await client.connect();
    const config = await client.call("server.getConfig", {}, 1500);
    const providers = Array.isArray(config?.providers) ? config.providers : [];
    const unready: Array<{ id: string; name: string; status: string; message?: string | null }> = [];
    for (const provider of providers as Array<Record<string, unknown>>) {
      if (!provider || typeof provider !== "object" || provider.enabled === false) continue;
      const id = typeof provider.instanceId === "string" && provider.instanceId ? provider.instanceId : typeof provider.id === "string" ? provider.id : "";
      if (!id) continue;
      const status = typeof provider.status === "string" && provider.status ? provider.status : "unknown";
      if (status === "ready") continue;
      const name = typeof provider.displayName === "string" && provider.displayName ? provider.displayName : typeof provider.name === "string" && provider.name ? provider.name : id;
      const message = [provider.message, provider.error, provider.detail, provider.statusMessage].find((value: unknown): value is string => typeof value === "string" && value.length > 0) ?? null;
      unready.push({ id, name, status, message: message ? message.slice(0, 200) : null });
    }
    return unready;
  } catch {
    return [];
  } finally {
    client.close();
  }
}

async function inspectProfileConnection(url: string, token: string, expected?: string): Promise<ProfileConnection> {
  const signal = AbortSignal.timeout(2000);
  let descriptor;
  try { descriptor = await environmentDescriptor(url, signal); }
  catch { return { url, status: "offline" }; }
  const info = { url, label: descriptor.label, version: descriptor.version };
  // The credential stays with its original T3 environment even if the configured address is reused.
  if (expected && descriptor.id !== expected) return { ...info, status: "different-environment" };
  if (!token) return { ...info, status: "token-required" };
  try {
    const response = await fetch(`${url}/api/auth/session`, {
      signal, redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (response.status === 401 || response.status === 403) return { ...info, status: "token-required" };
    if (response.ok) {
      const session = await response.json();
      if (typeof session?.authenticated === "boolean") {
        if (!session.authenticated) return { ...info, status: "token-required" };
        return { ...info, status: "connected", unreadyProviders: await unreadyProvidersFor(url, token) };
      }
    }
  } catch { /* Older or unreachable auth endpoints leave the descriptor independently verified. */ }
  return { ...info, status: "unchecked", unreadyProviders: await unreadyProvidersFor(url, token) };
}

const profileTokenFile = (home: string, id: string) => path.join(profileHome(home, id), "t3-token");

function reservedProfilePorts(
  profiles: Profile[],
  primaryPort: number,
  reservedPorts: number[] = [],
  excludeId?: string,
): Set<number> {
  const ports = new Set<number>([
    primaryPort,
    tailnetDefault(primaryPort),
    ...reservedPorts,
  ]);
  for (const other of profiles) {
    if (other.id === excludeId) continue;
    ports.add(other.port);
  }
  return ports;
}

export async function profileConnections({
  home, profiles, current, t3Url, token, gatewayStatus,
}: {
  home: string; profiles: Profile[]; current: string; t3Url: string; token: string;
  gatewayStatus?: Record<string, ProfileGatewayDiagnostic>;
}) {
  const own = profiles.find(profile => profile.id === current);
  const targets = current === primary.id
    ? [{ id: current, t3Url }, ...profiles]
    : [{ id: current, t3Url, environmentId: own?.environmentId }];
  const results = await Promise.all(targets.map(async (target: { id: string; t3Url: string; environmentId?: string; archived?: boolean; port?: number }): Promise<[string, ProfileConnection]> => {
    const url = normalizeT3Url(target.t3Url);
    if (target.archived) return [target.id, { url, status: "archived", gateway: "archived" }];
    // Each profile is checked with its own token; the default one's never goes to another environment.
    const credential = target.id === current ? token : await readFile(profileTokenFile(home, target.id), "utf8").then(text => text.trim()).catch(() => "");
    const [connection, available] = await Promise.all([
      inspectProfileConnection(url, credential, target.environmentId),
      target.id === current || (target.port !== undefined && profileGatewayAvailable({ id: target.id, port: target.port })),
    ]);
    const diag = target.id !== current ? gatewayStatus?.[target.id] : undefined;
    return [target.id, {
      ...connection,
      gateway: available ? "available" : "unavailable",
      ...(diag ? {
        gatewayError: available ? null : diag.gatewayError,
        retryInMs: available ? null : diag.retryInMs,
      } : {}),
    }];
  }));
  return Object.fromEntries(results);
}

function profileGatewayAvailable(profile: { id: string; port: number }) {
  return new Promise<boolean>(resolve => {
    // Keep the probe on IPv4 loopback and preserve the profile's Host, even where *.localhost
    // only resolves in the browser. The worker's identity distinguishes it from a port collision.
    const req = get({ hostname: "127.0.0.1", port: profile.port, path: "/api/health",
      headers: { host: new URL(profileUrl(profile)).host }, signal: AbortSignal.timeout(700),
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(false); return; }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        body += chunk;
        if (body.length > 4096) { resolve(false); res.destroy(); }
      });
      res.once("end", () => {
        try {
          const health = JSON.parse(body);
          resolve(health?.ok === true && health.profile === profile.id);
        } catch { resolve(false); }
      });
      res.once("error", () => resolve(false));
    });
    req.once("error", () => resolve(false));
  });
}

async function writeTokenAtomically(file: string, token: string) {
  const temporary = file + `.${process.pid}.tmp`;
  try {
    await writeFile(temporary, token + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function renewProfileToken(home: string, primaryPort: number, id: string, input: unknown, primaryToken?: string) {
  if (typeof input !== "string" || !input.trim() || /\s/.test(input.trim())) throw new Error("Enter one T3 Code access token");
  const token = input.trim();
  if (primaryToken && token === primaryToken.trim()) throw new Error("Use a token from this profile's own T3 Code environment");
  const profile = readProfiles(home, primaryPort).find(p => p.id === id && !p.archived);
  if (!profile) throw new Error("Choose an active additional profile");
  const connection = await inspectProfileConnection(profile.t3Url, token, profile.environmentId);
  if (connection.status === "different-environment") throw new Error("This address now points to a different T3 Code environment");
  if (connection.status === "offline") throw new Error("Start this profile's T3 Code environment first");
  if (connection.status !== "connected") throw new Error("T3 Code could not verify this access token");
  await updateProfiles(home, primaryPort, async profiles => {
    const latest = profiles.find(p => p.id === id && !p.archived);
    if (!latest || latest.t3Url !== profile.t3Url || latest.environmentId !== profile.environmentId) throw new Error("The profile connection changed. Try again");
    await writeTokenAtomically(profileTokenFile(home, id), token);
  });
}

export async function addProfile({ home, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken, reservedPorts = [], id, name, port, t3Url, token, t3SecretsDir, color, avatar, isolation, t3Path }: {
  home: string; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; primaryToken?: string; reservedPorts?: number[];
  id: string; name: string; port: number; t3Url?: string; token?: string; t3SecretsDir?: string; color?: unknown; avatar?: unknown;
  isolation?: unknown;
  /** The `t3` CLI to mint a shared profile's token with: undefined finds it, null means unavailable (tests). */
  t3Path?: string | null;
}) {
  let mode: ProfileIsolation = "isolated";
  if (isolation !== undefined) {
    if (isolation !== "isolated" && isolation !== "shared-t3") throw new Error("Choose a profile isolation mode");
    mode = isolation;
  }
  const shared = mode === "shared-t3";
  if (!ID.test(id) || id === primary.id) throw new Error("Choose a profile ID such as work. Personal is the existing profile");
  const style = profileStyle({ name, color, avatar });
  if (!shared && !t3Url) throw new Error("Enter a T3 Code URL");
  const url = shared ? normalizeT3Url(primaryT3Url) : normalizeT3Url(t3Url ?? "");
  // A shared profile gets its own revocable token: an explicit one wins, otherwise mint one with
  // the local `t3` CLI, falling back to the primary's token where there is no CLI (tests, headless).
  let profileToken: string;
  if (shared) {
    if (token !== undefined) {
      if (!token.trim() || /\s/.test(token.trim())) throw new Error("Enter one T3 Code access token");
      profileToken = token.trim();
    } else {
      profileToken = "";
      const cli = t3Path === null ? null : (t3Path ?? findT3());
      if (cli) {
        const scratch = path.join(home, `.t3-mint-${process.pid}-${randomBytes(6).toString("hex")}`);
        try { profileToken = await issueT3Token(cli, scratch); }
        catch { profileToken = ""; }
        finally { await unlink(scratch).catch(() => {}); }
      }
      if (!profileToken && primaryToken?.trim()) profileToken = primaryToken.trim();
      if (!profileToken) throw new Error("No T3 Code token is available for this shared profile. Pass a token, or install the t3 CLI to mint one");
    }
  } else {
    if (!token || /\s/.test(token)) throw new Error("Enter one T3 Code access token");
    // Personal's token is never sent to another environment, not even to be refused there.
    if (primaryToken && token === primaryToken.trim()) throw new Error("Use a token from this profile's own T3 Code environment");
    profileToken = token;
  }
  const existing = readProfiles(home, primaryPort);
  if (existing.some(p => p.id === id)) throw new Error(`Profile ${id} already exists`);
  if (!shared && t3SecretsDir !== undefined && !path.isAbsolute(t3SecretsDir)) throw new Error("T3 secrets directory must be an absolute path");
  // A shared profile keeps secrets in its own folder, on the primary's environment but never its directory.
  const candidateSecrets = shared ? path.join(profileHome(home, id), "t3-secrets") : (t3SecretsDir ?? path.join(profileHome(home, id), "t3-secrets"));
  assertNoSecretsOverlap(home, candidateSecrets, primaryT3SecretsDir, existing, id, shared);
  const reserved = reservedProfilePorts(existing, primaryPort, reservedPorts);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || reserved.has(port)) throw new Error("Choose an unused profile port between 1024 and 65535");
  const targetEnvironment = shared
    ? await environmentId(url)
    : await (async (): Promise<string> => {
        const [personalEnvironment, target] = await Promise.all([environmentId(normalizeT3Url(primaryT3Url)), environmentId(url)]);
        if (target === personalEnvironment || existing.some(p => p.environmentId === target || p.t3Url === url)) throw new Error("Choose a different T3 Code environment for this profile");
        return target;
      })();
  const client = new T3Client({ baseUrl: url, token: profileToken, clientLabel: "threebot profile setup", beforeRequest: createProfileT3Guard(url, targetEnvironment) });
  try { await client.connect(); }
  catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
  finally { client.close(); }

  return updateProfiles(home, primaryPort, async (latest, save) => {
    const latestReserved = reservedProfilePorts(latest, primaryPort, reservedPorts);
    const clash = latest.some(p => p.id === id
      || (!shared && (p.environmentId === targetEnvironment || p.t3Url === url))
      || (shared && (p.isolation ?? "isolated") === "isolated" && (p.environmentId === targetEnvironment || p.t3Url === url)));
    if (clash || latestReserved.has(port)) {
      throw new Error("That profile ID, port, or T3 environment is already in use");
    }
    assertNoSecretsOverlap(home, candidateSecrets, primaryT3SecretsDir, latest, id, shared);
    const dir = profileHome(home, id);
    const tokenFile = path.join(dir, "t3-token");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tokenFile, profileToken + "\n", { flag: "wx", mode: 0o600 });
    const profile: Profile = { id, ...style, port, t3Url: url, environmentId: targetEnvironment, isolation: mode, ...(!shared && t3SecretsDir ? { t3SecretsDir } : {}) };
    try { await save([...latest, profile]); }
    catch (error) { await unlink(tokenFile).catch(() => {}); throw error; }
    return profile;
  });
}

async function isStaleLock(lockPath: string): Promise<boolean> {
  try {
    const [raw, info] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, 0);
          return false;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ESRCH") return true;
          if (code === "EPERM") return false;
        }
      }
    } catch { /* Legacy empty or truncated lock falls back to mtime age. */ }
    return Date.now() - info.mtimeMs > 30_000;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }
}

async function updateProfiles<T>(home: string, port: number, update: (current: Profile[], save: (profiles: Profile[]) => Promise<void>) => Promise<T>) {
  return withFileLock(profileFile(home), async () => {
    const lock = profileFile(home) + ".lock";
    const temp = profileFile(home) + `.${process.pid}.tmp`;
    await mkdir(home, { recursive: true, mode: 0o700 });
    const lockBody = () => JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n";
    try { await writeFile(lock, lockBody(), { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await isStaleLock(lock))) throw new Error("Another profile change is being saved. Try again");
      await unlink(lock).catch(() => {});
      try { await writeFile(lock, lockBody(), { flag: "wx", mode: 0o600 }); }
      catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another profile change is being saved. Try again");
        throw retryError;
      }
    }
    try {
      return await update(readProfiles(home, port), async profiles => {
        await writeFile(temp, JSON.stringify(profiles, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temp, profileFile(home));
      });
    } finally {
      await unlink(temp).catch(() => {});
      await unlink(lock).catch(() => {});
    }
  });
}

export async function editProfile(
  home: string,
  primaryPort: number,
  id: string,
  patch: {
    name?: unknown; color?: unknown; avatar?: unknown; archived?: boolean;
    port?: unknown; t3Url?: unknown; t3SecretsDir?: unknown; t3Token?: unknown; isolation?: unknown;
  },
  context: {
    primaryT3Url?: string;
    primaryT3SecretsDir?: string;
    primaryToken?: string;
    reservedPorts?: number[];
  } = {},
) {
  const { primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken, reservedPorts = [] } = context;

  // Isolation is chosen at creation: restating the same mode is fine, changing it never is.
  if (patch.isolation !== undefined) {
    if (id === primary.id) throw new Error("Profile isolation mode cannot be changed after creation");
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (!existing) throw new Error("Choose an additional profile to edit");
    if (patch.isolation !== (existing.isolation ?? "isolated")) throw new Error("Profile isolation mode cannot be changed after creation");
  }

  // Validate pre-lock async T3 connection / token changes.
  let nextT3Url: string | undefined;
  let nextEnvironmentId: string | undefined;
  let nextToken: string | undefined;
  let checkedExistingConnection: { t3Url: string; environmentId: string } | undefined;

  if (patch.t3Token !== undefined) {
    if (id === primary.id) throw new Error("Cannot edit connection settings on the default profile");
    if (typeof patch.t3Token !== "string" || !patch.t3Token.trim() || /\s/.test(patch.t3Token.trim())) {
      throw new Error("Enter one T3 Code access token");
    }
    nextToken = patch.t3Token.trim();
    if (primaryToken && nextToken === primaryToken.trim()) {
      throw new Error("Use a token from this profile's own T3 Code environment");
    }
  }

  if (patch.t3Url !== undefined) {
    if (id === primary.id) throw new Error("Cannot edit connection settings on the default profile");
    if (typeof patch.t3Url !== "string" || !patch.t3Url.trim()) throw new Error("Enter a valid T3 Code URL");
    nextT3Url = normalizeT3Url(patch.t3Url.trim());
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (!existing) throw new Error("Choose an additional profile to edit");
    checkedExistingConnection = { t3Url: existing.t3Url, environmentId: existing.environmentId };
    // The same address is no connection change.
    if (nextT3Url === existing.t3Url) nextT3Url = undefined;
    // A token belongs to one environment: never send the old one to a new address.
    else if (!nextToken) throw new Error("Enter this environment's T3 Code access token to change its URL");
  }
  // A shared-t3 profile's T3 URL and secrets directory are bound to the primary's environment.
  if (patch.t3Url !== undefined || patch.t3SecretsDir !== undefined) {
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (existing && (existing.isolation ?? "isolated") === "shared-t3") {
      if (nextT3Url) throw new Error("A shared T3 profile reuses the primary T3 Code environment and cannot change its T3 URL");
      if (patch.t3SecretsDir !== undefined && (typeof patch.t3SecretsDir !== "string" || canonical(patch.t3SecretsDir) !== canonical(path.join(profileHome(home, id), "t3-secrets")))) {
        throw new Error("A shared T3 profile cannot change its T3 secrets directory");
      }
    }
  }
  if (nextT3Url) {
    if (primaryT3Url && nextT3Url === normalizeT3Url(primaryT3Url)) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }
    const [personalEnv, targetEnv] = await Promise.all([
      primaryT3Url ? environmentId(normalizeT3Url(primaryT3Url)).catch(() => null) : Promise.resolve(null),
      environmentId(nextT3Url),
    ]);
    if (personalEnv && targetEnv === personalEnv) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }
    nextEnvironmentId = targetEnv;
    // Another profile's environment is never signed in to from here, not even to be refused.
    if (readProfiles(home, primaryPort).some(p => p.id !== id && (p.t3Url === nextT3Url || p.environmentId === targetEnv))) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }

    const client = new T3Client({
      baseUrl: nextT3Url,
      token: nextToken!,
      clientLabel: "threebot profile edit",
      beforeRequest: createProfileT3Guard(nextT3Url, nextEnvironmentId),
    });
    try { await client.connect(); }
    catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
    finally { client.close(); }
  } else if (nextToken) {
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (!existing) throw new Error("Choose an additional profile to edit");
    checkedExistingConnection = { t3Url: existing.t3Url, environmentId: existing.environmentId };
    const client = new T3Client({
      baseUrl: existing.t3Url,
      token: nextToken,
      clientLabel: "threebot profile edit",
      beforeRequest: createProfileT3Guard(existing.t3Url, existing.environmentId),
    });
    try { await client.connect(); }
    catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
    finally { client.close(); }
  }

  return updateProfiles(home, primaryPort, async (profiles, save) => {
    if (id === primary.id) {
      if (patch.archived !== undefined) throw new Error("The default profile stays available");
      if (patch.port !== undefined || patch.t3Url !== undefined || patch.t3SecretsDir !== undefined || patch.t3Token !== undefined) {
        throw new Error("Cannot edit connection settings on the default profile");
      }
      const current = personalProfile(home);
      const style = profileStyle({ name: patch.name ?? current.name, color: patch.color ?? ("color" in current ? current.color : undefined), avatar: patch.avatar ?? ("avatar" in current ? current.avatar : undefined) });
      const file = personalFile(home);
      const temp = `${file}.${process.pid}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(style) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally { await unlink(temp).catch(() => {}); }
      return;
    }
    const profile = profiles.find(p => p.id === id);
    if (!profile) throw new Error("Choose an additional profile to edit");
    if (checkedExistingConnection && (profile.t3Url !== checkedExistingConnection.t3Url || profile.environmentId !== checkedExistingConnection.environmentId)) {
      throw new Error("The profile connection changed. Try again");
    }
    // The same shared lock as pre-lock, in case the profile changed while the T3 checks ran.
    if ((profile.isolation ?? "isolated") === "shared-t3") {
      if (nextT3Url) throw new Error("A shared T3 profile reuses the primary T3 Code environment and cannot change its T3 URL");
      if (patch.t3SecretsDir !== undefined && (typeof patch.t3SecretsDir !== "string" || canonical(patch.t3SecretsDir) !== canonical(path.join(profileHome(home, id), "t3-secrets")))) {
        throw new Error("A shared T3 profile cannot change its T3 secrets directory");
      }
    }

    const reserved = reservedProfilePorts(profiles, primaryPort, reservedPorts, id);
    let nextPort = profile.port;
    if (patch.port !== undefined) {
      if (typeof patch.port !== "number" || !Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535) {
        throw new Error("Choose a profile port between 1024 and 65535");
      }
      if (reserved.has(patch.port)) {
        throw new Error("Choose an unused profile port between 1024 and 65535");
      }
      nextPort = patch.port;
    }

    if (nextT3Url && nextEnvironmentId) {
      if (profiles.some(p => p.id !== id && (p.t3Url === nextT3Url || p.environmentId === nextEnvironmentId))) {
        throw new Error("Choose a different T3 Code environment for this profile");
      }
    }

    let nextSecretsDir = profile.t3SecretsDir;
    if (patch.t3SecretsDir !== undefined) {
      if (patch.t3SecretsDir === null || patch.t3SecretsDir === "") {
        nextSecretsDir = undefined;
        assertNoSecretsOverlap(home, effectiveSecretsDir(home, { id }), primaryT3SecretsDir, profiles, id);
      } else {
        if (typeof patch.t3SecretsDir !== "string" || !path.isAbsolute(patch.t3SecretsDir)) {
          throw new Error("T3 secrets directory must be an absolute path");
        }
        assertNoSecretsOverlap(home, patch.t3SecretsDir, primaryT3SecretsDir, profiles, id);
        nextSecretsDir = patch.t3SecretsDir;
      }
    }

    const updated: Profile = {
      ...profile,
      ...profileStyle({ name: patch.name ?? profile.name, color: patch.color ?? profile.color, avatar: patch.avatar ?? profile.avatar }),
      port: nextPort,
      ...(nextT3Url ? { t3Url: nextT3Url } : {}),
      ...(nextEnvironmentId ? { environmentId: nextEnvironmentId } : {}),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
    };
    if (nextSecretsDir) updated.t3SecretsDir = nextSecretsDir;
    else delete updated.t3SecretsDir;
    // Last, so a rejected edit never leaves a new environment's token beside the old URL.
    if (nextToken) await writeTokenAtomically(profileTokenFile(home, id), nextToken);

    await save(profiles.map(p => p.id === id ? updated : p));
    return updated;
  });
}

/**
 * Forget an archived additional profile and delete its own folder (profiles/<id>), nothing else: a
 * custom T3 secrets directory belongs to that profile's T3 Code environment and stays.
 */
export async function removeProfile(home: string, primaryPort: number, id: string): Promise<Profile> {
  if (id === primary.id) throw new Error("The default profile cannot be removed");
  if (!ID.test(id)) throw new Error("Profile not found");
  let doomed: string | undefined;
  const removed = await updateProfiles(home, primaryPort, async (profiles, save) => {
    const target = profiles.find(p => p.id === id);
    if (!target) throw new Error("Profile not found");
    if (!target.archived) throw new Error("Archive this profile before deleting it");
    // A gateway that never heard of the archive (Windows has no SIGHUP) still has the folder open.
    if (await profileGatewayAvailable(target)) throw new Error("This profile's gateway is still running. Restart Threebot, then delete it");
    // Move the folder aside while the lock is held, so a profile added again under this ID right
    // after can't lose its new folder to the delete below.
    const dir = profileHome(home, id);
    if (existsSync(dir)) {
      doomed = path.join(home, "profiles", `.removed-${id}-${randomBytes(6).toString("hex")}`);
      await rename(dir, doomed);
    }
    try { await save(profiles.filter(p => p.id !== id)); }
    catch (error) {
      if (doomed) await rename(doomed, dir).catch(() => {});
      doomed = undefined;
      throw error;
    }
    return target;
  });
  if (doomed) await rm(doomed, { recursive: true, force: true });
  return removed;
}

/**
 * Listeners bound to a new profile's port, held until its gateway takes them over (see `startOnce`), so
 * nothing else can take the port between picking it and the gateway listening on it.
 */
const heldListeners = new Map<string, Server>();
function releaseHeldListener(id: string) {
  const held = heldListeners.get(id);
  heldListeners.delete(id);
  held?.close();
}

/** Binds a free port for a new profile and returns the listener, still open. */
async function bindProfilePort(primaryPort: number, avoidPorts: Set<number>): Promise<Server> {
  const bind = (port: number) => new Promise<Server | null>((resolve, reject) => {
    // Nothing serves the port until the gateway takes it over: refuse early connections instead of leaving them hanging.
    const listener = createServer(socket => socket.destroy());
    listener.once("error", (error: NodeJS.ErrnoException) => {
      if (port !== 0 && (error.code === "EADDRINUSE" || error.code === "EACCES")) resolve(null);
      else reject(error);
    });
    listener.listen(port, "127.0.0.1", () => resolve(listener.unref()));
  });
  let candidate = primaryPort + 1;
  for (let tried = 0; tried < 200; tried++, candidate++) {
    if (candidate > 65535) candidate = 3781;
    if (avoidPorts.has(candidate)) continue;
    const listener = await bind(candidate);
    if (listener) return listener;
  }
  return (await bind(0))!;
}

/** A free profile port without holding it: the CLI's `profile add` validates it again under the lock. */
export async function findFreeProfilePort(primaryPort: number, reservedPorts: number[] = []): Promise<number> {
  const listener = await bindProfilePort(primaryPort, reservedProfilePorts([], primaryPort, reservedPorts));
  const port = (listener.address() as AddressInfo).port;
  listener.close();
  return port;
}

export async function addLocalProfile({ home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts = [], name, color, avatar, t3Url, token, t3SecretsDir, isolation, t3Path }: {
  home: string; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; primaryToken?: string;
  /** Ports the default profile may still listen on, such as a Tailscale listener. */
  reservedPorts?: number[]; name: unknown; color: unknown; avatar: unknown;
  t3Url?: unknown; token?: unknown; t3SecretsDir?: unknown; isolation?: unknown;
  /** The `t3` CLI to mint a shared profile's token with: undefined finds it, null means unavailable (tests). */
  t3Path?: string | null;
}) {
  const style = profileStyle({ name, color, avatar });
  let mode: ProfileIsolation = "isolated";
  if (isolation !== undefined) {
    if (isolation !== "isolated" && isolation !== "shared-t3") throw new Error("Choose a profile isolation mode");
    mode = isolation;
  }
  const shared = mode === "shared-t3";
  let connection: { t3Url?: string; token?: string; t3SecretsDir?: string };
  if (shared) {
    // The primary's URL is bound in addProfile and any secrets directory sent here is ignored:
    // a shared profile's secrets live in its own folder.
    connection = {};
  } else {
    if (typeof token !== "string" || typeof t3Url !== "string") throw new Error("Enter a T3 Code URL and access token");
    if (t3SecretsDir != null && typeof t3SecretsDir !== "string") throw new Error("T3 secrets directory must be an absolute path");
    const url = new URL(normalizeT3Url(t3Url.trim()));
    if (url.hostname !== "127.0.0.1") throw new Error("Enter a local T3 Code URL using 127.0.0.1");
    connection = { t3Url: url.origin, token: token.trim(), ...(t3SecretsDir?.trim() ? { t3SecretsDir: t3SecretsDir.trim() } : {}) };
  }
  const existing = readProfiles(home, primaryPort);
  const base = style.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  const prefix = /^[a-z]/.test(base) && base !== primary.id ? base : "profile";
  let id = prefix;
  for (let n = 2; existing.some(p => p.id === id) || existsSync(profileHome(home, id)); n++) id = `${prefix}-${n}`;
  const avoidPorts = reservedProfilePorts(existing, primaryPort, reservedPorts);
  for (const rawUrl of [primaryT3Url, connection.t3Url]) {
    if (!rawUrl) continue;
    try {
      const parsedPort = Number(new URL(rawUrl).port);
      if (Number.isInteger(parsedPort) && parsedPort > 0) avoidPorts.add(parsedPort);
    } catch { /* ignore */ }
  }
  const listener = await bindProfilePort(primaryPort, avoidPorts);
  const port = (listener.address() as AddressInfo).port;
  try {
    const profile = await addProfile({ home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts, id, ...style, port, ...connection, isolation: mode, t3Path });
    releaseHeldListener(profile.id);
    heldListeners.set(profile.id, listener);
    return profile;
  } catch (error) {
    listener.close();
    throw error;
  }
}


export function isLocalProfileRequest(req: IncomingMessage, id: string, port: number, { allowLoopbackHost = false }: { allowLoopbackHost?: boolean } = {}) {
  const host = req.headers.host;
  const address = req.socket.remoteAddress;
  const loopbackHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "")
    && !["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-ray", "tailscale-user-login"].some(key => key in req.headers)
    && (id === primary.id
      ? loopbackHosts.includes(host ?? "")
      : host === `${profileHost(id)}:${port}` || (allowLoopbackHost && loopbackHosts.includes(host ?? "")));
}

export function profileDirectory(
  profiles: Profile[],
  rootPort: number,
  current: string,
  home?: string,
  options: { includeConnectionDetails?: boolean } = {},
) {
  const { includeConnectionDetails = false } = options;
  const entries: UserProfile[] = [{ ...(home ? personalProfile(home) : primary), port: rootPort }, ...profiles].map((p) => {
    const full = p as Partial<Profile>;
    return {
      id: p.id,
      name: p.name,
      url: profileUrl(p),
      port: p.port,
      ...(full.color && full.color !== "slate" ? { color: full.color } : {}),
      ...(full.avatar && full.avatar !== "initials" ? { avatar: full.avatar } : {}),
      ...(full.archived ? { archived: true } : {}),
      ...(p.id !== primary.id ? { isolation: full.isolation === "shared-t3" ? "shared-t3" : "isolated" } : {}),
      ...(includeConnectionDetails && p.id !== primary.id
        ? { t3Url: full.t3Url, ...(full.t3SecretsDir ? { t3SecretsDir: full.t3SecretsDir } : {}) }
        : {}),
    };
  });
  return {
    current,
    entries,
  };
}

function profileConfigChanged(a: Profile, b: Profile): boolean {
  return a.port !== b.port
    || a.t3Url !== b.t3Url
    || a.environmentId !== b.environmentId
    || (a.isolation ?? "isolated") !== (b.isolation ?? "isolated")
    || a.t3SecretsDir !== b.t3SecretsDir;
}

/** Run each extra gateway in its own process, with only its own data and T3 credentials. */
export function startProfileGateways({ home, profiles, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), staticDir }: {
  home: string; profiles: Profile[]; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; staticDir: string;
}) {
  type Entry = {
    profile: Profile;
    child?: ChildProcess;
    timer?: ReturnType<typeof setTimeout>;
    healthyTimer?: ReturnType<typeof setTimeout>;
    restart?: boolean;
    /** A start is under way: a second one would spawn a child nobody tracks. */
    starting?: boolean;
    /** The T3 token this gateway started with: it reads its token file only once. */
    token?: string;
    failures: number;
    lastError: string | null;
    nextRetryAt: number | null;
  };
  const running = new Map<string, Entry>();
  const stopping = new Map<string, Promise<void>>();
  let stopped = false;
  const gateway = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USER|LOGNAME|LANG|LC_.*|TZ|TMP(DIR)?|TEMP|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_RUNTIME_DIR|NODE_EXTRA_CA_CERTS|THREEBOT_SANDBOX_.*|THREEBOT_TELEMETRY|DO_NOT_TRACK)$/i.test(key)));
  const wanted = (entry: Entry) => !stopped && running.get(entry.profile.id) === entry;
  const currentToken = (id: string) => { try { return readFileSync(profileTokenFile(home, id), "utf8").trim(); } catch { return undefined; } };

  function clearEntryTimers(entry: Entry) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    if (entry.healthyTimer) { clearTimeout(entry.healthyTimer); entry.healthyTimer = undefined; }
    entry.nextRetryAt = null;
  }

  function schedule(entry: Entry) {
    if (!wanted(entry)) return;
    const idx = Math.min(Math.max(entry.failures - 1, 0), BACKOFF_MS.length - 1);
    const delayMs = BACKOFF_MS[idx];
    entry.nextRetryAt = Date.now() + delayMs;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.nextRetryAt = null;
      void start(entry);
    }, delayMs);
    entry.timer.unref();
  }

  async function start(entry: Entry) {
    if (entry.starting) return;
    entry.starting = true;
    try { await startOnce(entry); } finally { entry.starting = false; }
  }
  async function startOnce(entry: Entry) {
    const { profile } = entry;
    try {
      const pendingStop = stopping.get(profile.id);
      if (pendingStop) await pendingStop;
      if (!wanted(entry)) return;
      // The default server can be offline while this profile starts.
      const personal = await environmentId(primaryT3Url).catch(() => null);
      if (!wanted(entry)) return;
      // A shared-t3 profile must still point at the primary's environment; an isolated one must not.
      const normalizedPrimaryT3Url = normalizeT3Url(primaryT3Url);
      if ((profile.isolation ?? "isolated") === "shared-t3") {
        if (profile.t3Url !== normalizedPrimaryT3Url || personal !== profile.environmentId) throw new Error("Could not verify this shared profile uses the primary T3 Code environment");
      } else if (profile.t3Url === normalizedPrimaryT3Url || personal === profile.environmentId) throw new Error("The profile and default gateway point to the same T3 environment");
      const activeProfiles = [...running.values()].map(e => e.profile);
      assertNoSecretsOverlap(home, effectiveSecretsDir(home, profile), primaryT3SecretsDir, activeProfiles, profile.id, (profile.isolation ?? "isolated") === "shared-t3");
      const dir = profileHome(home, profile.id);
      const t3 = {
        T3_URL: profile.t3Url, T3_TOKEN_FILE: path.join(dir, "t3-token"),
        THREEBOT_PROFILE_ENVIRONMENT: profile.environmentId, T3_SECRETS_DIR: effectiveSecretsDir(home, profile),
        THREEBOT_PROFILE_ISOLATION: profile.isolation ?? "isolated",
      };
      entry.token = currentToken(profile.id);
      // A new profile's port is still held here: the gateway asks for the listener and takes it over.
      let held = heldListeners.get(profile.id);
      if (held && (held.address() as AddressInfo | null)?.port !== profile.port) { releaseHeldListener(profile.id); held = undefined; }
      const child = spawn(process.execPath, [gateway], { stdio: ["ignore", "inherit", "inherit", "ipc"], env: {
        ...inherited, ...(held ? { THREEBOT_LISTENER: "parent" } : {}), THREEBOT_HOME: dir, THREEBOT_PROFILE_ROOT: home, THREEBOT_PROFILE_ID: profile.id,
        THREEBOT_PROFILE_ROOT_PORT: String(primaryPort), HOST: "127.0.0.1", PORT: String(profile.port),
        ...t3, STATIC_DIR: staticDir,
        APP_URL: profileUrl(profile), BOT_MCP_URL: `http://127.0.0.1:${profile.port}/mcp/bot`,
      } });
      entry.child = child;
      if (held) {
        const listener = held;
        heldListeners.delete(profile.id);
        const release = () => { if (listener.listening) listener.close(); };
        child.on("message", (message: { type?: unknown } | null) => {
          // Close this copy only once the gateway has the handle: closing it while in flight can lose it.
          if (message?.type === "threebot:listener!") return release();
          if (message?.type !== "threebot:listener?" || !listener.listening) return;
          child.send({ type: "threebot:listener" }, listener, error => {
            if (!error) return;
            release();
            child.kill();
          });
        });
        // The gateway never took it (it failed first, or never started): free the port for the next start.
        child.once("exit", release);
        child.once("error", release);
      }
      entry.healthyTimer = setTimeout(() => {
        entry.healthyTimer = undefined;
        if (entry.child === child && wanted(entry)) {
          entry.failures = 0;
          entry.lastError = null;
        }
      }, HEALTHY_RESET_MS);
      entry.healthyTimer.unref();

      const onExit = (code?: number | null, signal?: NodeJS.Signals | null) => {
        if (entry.child !== child) return;
        entry.child = undefined;
        if (entry.healthyTimer) { clearTimeout(entry.healthyTimer); entry.healthyTimer = undefined; }
        if (!wanted(entry)) return;
        if (entry.restart) {
          entry.restart = false;
          entry.failures = 0;
          entry.lastError = null;
          entry.nextRetryAt = null;
          void start(entry);
        } else {
          entry.failures += 1;
          entry.lastError = signal
            ? `Profile gateway exited with signal ${signal}`
            : `Profile gateway exited with code ${code ?? 1}`;
          schedule(entry);
        }
      };
      child.once("exit", (code, signal) => onExit(code, signal));
      child.once("error", error => {
        console.error(`Threebot profile ${profile.id}:`, error.message);
        if (!child.pid) {
          onExit(1, null);
          entry.lastError = error.message;
        }
      });
    } catch (error) {
      if (!wanted(entry)) return;
      entry.failures += 1;
      entry.lastError = error instanceof Error ? error.message : String(error);
      console.error(`Threebot profile ${profile.id}:`, entry.lastError);
      schedule(entry);
    }
  }

  function stopEntry(id: string, entry: Entry) {
    running.delete(id);
    releaseHeldListener(id);
    clearEntryTimers(entry);
    const child = entry.child;
    if (child && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const done = new Promise<void>(resolve => {
        const fallback = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }, 2000);
        fallback.unref();
        child.once("exit", () => {
          clearTimeout(fallback);
          resolve();
        });
      }).finally(() => {
        if (stopping.get(id) === done) stopping.delete(id);
      });
      stopping.set(id, done);
      if (child.connected) child.disconnect();
      else child.kill();
    }
  }

  function sync(nextProfiles: Profile[]) {
    const active = nextProfiles.filter(p => !p.archived);
    const byId = new Map(active.map(p => [p.id, p]));
    for (const [id, entry] of running) {
      const next = byId.get(id);
      if (!next || profileConfigChanged(entry.profile, next)) stopEntry(id, entry);
      // A token renewed from the CLI reaches a running gateway only through this sync (SIGHUP).
      else if (entry.child && entry.token !== currentToken(id)) reload(id);
    }
    for (const profile of active) {
      if (running.has(profile.id)) continue;
      const entry: Entry = { profile, failures: 0, lastError: null, nextRetryAt: null };
      running.set(profile.id, entry);
      void start(entry);
    }
  }
  sync(profiles);
  function reload(id: string) {
    const entry = running.get(id);
    if (!entry) return;
    if (entry.child) {
      entry.restart = true;
      if (entry.child.connected) entry.child.disconnect();
    } else if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.nextRetryAt = null;
      void start(entry);
    }
  }
  function restart(id: string) {
    const entry = running.get(id);
    if (!entry) return;
    clearEntryTimers(entry);
    entry.failures = 0;
    entry.lastError = null;
    if (entry.child) {
      entry.restart = true;
      if (entry.child.connected) entry.child.disconnect();
      else entry.child.kill();
    } else {
      void start(entry);
    }
  }
  function status(): Record<string, ProfileGatewayDiagnostic> {
    const now = Date.now();
    const out: Record<string, ProfileGatewayDiagnostic> = {};
    for (const [id, entry] of running) {
      out[id] = {
        gatewayError: entry.lastError,
        retryInMs: entry.nextRetryAt !== null ? Math.max(0, entry.nextRetryAt - now) : null,
      };
    }
    return out;
  }
  async function stopAndWait(id: string): Promise<void> {
    const entry = running.get(id);
    if (entry) stopEntry(id, entry);
    const pending = stopping.get(id);
    if (pending) await pending;
  }
  return { sync, reload, restart, status, stopAndWait, stop: () => { stopped = true; sync([]); } };
}
