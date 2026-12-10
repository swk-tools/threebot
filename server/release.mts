// Installed Threebot lives in $THREEBOT_HOME/runtime, laid out like T3 Code's: one folder per
// version, a `current` link the service runs, and the version before it kept for a rollback.
// Releases are GitHub release assets checked against the release's SHA256SUMS.
import { createHash } from "node:crypto";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = "swk-tools/threebot";

/** Supported release channels. Legacy `"preview"` is normalized to `"nightly"`. */
export type ReleaseChannel = "stable" | "nightly";
/** Accepted channel inputs, including legacy `"preview"` alias. */
export type ReleaseChannelInput = ReleaseChannel | "preview";
/** Backwards-compatible alias for `ReleaseChannel`. */
export type Channel = ReleaseChannel;

/** Normalize a configured or user-supplied release channel, mapping legacy `"preview"` to `"nightly"`. */
export function normalizeReleaseChannel(value: unknown, fallback: ReleaseChannel = "stable"): ReleaseChannel {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "nightly" || normalized === "preview") return "nightly";
  if (normalized === "stable") return "stable";
  return fallback;
}

/** Parse an explicit channel input, rejecting unknown channel names. */
export function parseReleaseChannel(value: unknown): ReleaseChannel {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "stable") return "stable";
    if (normalized === "nightly" || normalized === "preview") return "nightly";
  }
  throw new Error(`Unknown release channel: ${String(value)}. Expected "stable" or "nightly".`);
}
type HeaderRecord = Headers | Record<string, string | undefined> | undefined;
type Reply<Body> = ({ ok: true; status: number; headers?: HeaderRecord } & Body) | { ok: false; status: number; headers?: HeaderRecord };
/** The parts of `fetch` this file uses, so a mirror or a test can stand in for it. */
export type FetchJson = (url: string, init?: RequestInit) => Promise<Reply<{ json(): Promise<unknown> }>>;
export type FetchBytes = (url: string, init?: RequestInit) => Promise<Reply<{ arrayBuffer(): Promise<ArrayBuffer> }>>;
/** The fields of a GitHub release (from the releases API) this file reads. */
interface GitHubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string | null;
  html_url?: string | null;
  published_at?: string | null;
  assets?: { name: string; browser_download_url: string }[];
}
/** A release found by findRelease: its version, channel, download links and what GitHub says about it. */
export interface Release {
  version: string;
  channel: ReleaseChannel;
  prerelease: boolean;
  archive: string;
  sums: string;
  notes: string;
  url: string;
  publishedAt: string | null;
}

export const packageRoot = path.resolve(here, "..");
export function currentVersion(root: string = packageRoot): string {
  // server/package.json carries the same version (pack-release writes both), for when only server/ is readable.
  for (const file of [path.join(root, "package.json"), path.join(root, "server", "package.json")]) {
    try { const version = JSON.parse(readFileSync(file, "utf8")).version; if (version) return version; } catch {}
  }
  return "0.0.0";
}

export function homeDir(env = process.env) {
  return env.THREEBOT_HOME || path.join(homedir(), ".threebot");
}
export function runtimePaths(home: string = homeDir()) {
  const runtime = path.join(home, "runtime");
  return { home, runtime, versions: path.join(runtime, "versions"), current: path.join(runtime, "current"), previous: path.join(runtime, "previous") };
}

/** True when this copy runs from an installed runtime, so it can update itself. */
export function installedRuntime(root: string = packageRoot, home: string = homeDir()): boolean {
  // Compare real paths: Node resolves the running file's links (/tmp is /private/tmp on macOS).
  const real = (p: string) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  return path.dirname(real(root)) === real(runtimePaths(home).versions);
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NUMERIC_IDENTIFIER = /^\d+$/;
const NIGHTLY_PRERELEASE = /^nightly\.(\d{8})\.(\d+)$/;

export interface ParsedNightly {
  baseVersion: string;
  date: string;
  runNumber: number;
}

/** Parse a nightly prerelease version (`X.Y.Z-nightly.YYYYMMDD.N`, with optional leading `v`). */
export function parseNightlyVersion(version: string): ParsedNightly | null {
  const m = SEMVER.exec(String(version).replace(/^v/, ""));
  if (!m?.[4]) return null;
  const nightly = NIGHTLY_PRERELEASE.exec(m[4]);
  if (!nightly) return null;
  return { baseVersion: `${m[1]}.${m[2]}.${m[3]}`, date: nightly[1], runNumber: Number(nightly[2]) };
}

export const isNightlyVersion = (version: string): boolean => parseNightlyVersion(version) !== null;

export function isPrereleaseVersion(version: string): boolean {
  const m = SEMVER.exec(String(version).replace(/^v/, ""));
  return Boolean(m?.[4]);
}

function comparePrerelease(a: string, b: string): number {
  const pa = a.split("."), pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ia = pa[i], ib = pb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = NUMERIC_IDENTIFIER.test(ia), nb = NUMERIC_IDENTIFIER.test(ib);
    if (na && nb) {
      const diff = BigInt(ia) - BigInt(ib);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      continue;
    }
    if (na !== nb) return na ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(String(a).replace(/^v/, "")), y = SEMVER.exec(String(b).replace(/^v/, ""));
  if (!x || !y) throw new Error(`Not a version: ${!x ? a : b}`);
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  // Prereleases (e.g. 0.2.0-nightly.20261210.1 or 1.0.0-preview.1) come before their final release.
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  return comparePrerelease(x[4], y[4]);
}

export const assetName = (version: string) => `threebot-${version}.tar.gz`;

function getHeader(headers: HeaderRecord, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return null;
}

interface ListReleasesOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchJson;
  etag?: string | null;
  cached?: GitHubRelease[];
}

interface ListReleasesResult {
  releases: GitHubRelease[];
  etag: string | null;
}

/** GitHub's newest releases, drafts left out. Supports Conditional Requests via If-None-Match ETag to avoid rate limits. */
async function listReleases({ env = process.env, fetchImpl = fetch, etag, cached }: ListReleasesOptions = {}): Promise<ListReleasesResult> {
  const api = env.THREEBOT_RELEASES_URL || `https://api.github.com/repos/${REPO}/releases?per_page=50`;
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "threebot-updater" };
  if (etag) headers["if-none-match"] = etag;
  const res = await fetchImpl(api, { headers });
  if (res.status === 304) {
    return { releases: cached ?? [], etag: etag ?? null };
  }
  if (!res.ok) {
    // GitHub answers an exhausted rate limit with 403 (and remaining 0) or 429; other 403s are not that.
    if (res.status === 429 || (res.status === 403 && getHeader(res.headers, "x-ratelimit-remaining") === "0")) {
      const reset = Number(getHeader(res.headers, "x-ratelimit-reset"));
      throw new Error(reset > 0 ? `GitHub API rate limit exceeded (resets at ${new Date(reset * 1000).toISOString()})` : `GitHub API rate limit exceeded (HTTP ${res.status})`);
    }
    throw new Error(`Couldn't list releases (HTTP ${res.status})`);
  }
  const newEtag = getHeader(res.headers, "etag"); // a list without one can't be revalidated
  const list = await res.json();
  const releases = Array.isArray(list) ? (list as GitHubRelease[]).filter((r) => r && typeof r.tag_name === "string" && !r.draft) : [];
  return { releases, etag: newEtag };
}

const releaseUrl = (r: GitHubRelease) => r.html_url ?? `https://github.com/${REPO}/releases/tag/v${r.tag_name.replace(/^v/, "")}`;

/** Pick the release to install from a listing: the newest on the channel, or an exact version. THREEBOT_RELEASE_BASE_URL swaps the download host. */
function pickRelease(all: GitHubRelease[], { version, channel = "stable", env = process.env }: { version?: string; channel?: ReleaseChannelInput; env?: NodeJS.ProcessEnv }): Release | null {
  const normalizedChannel = normalizeReleaseChannel(channel, "stable");
  const isStableCandidate = (r: GitHubRelease) => !r.prerelease && !isPrereleaseVersion(r.tag_name);
  const releases = all.filter((r) => normalizedChannel === "nightly" || isStableCandidate(r));
  const toRelease = (item: GitHubRelease): Release | null => {
    const v = item.tag_name.replace(/^v/, "");
    const base = env.THREEBOT_RELEASE_BASE_URL ? `${env.THREEBOT_RELEASE_BASE_URL.replace(/\/$/, "")}/v${v}` : null;
    const asset = (name: string) => base ? `${base}/${name}` : item.assets?.find((a) => a.name === name)?.browser_download_url;
    const archive = asset(assetName(v)), sums = asset("SHA256SUMS");
    if (!archive || !sums) return null;
    const prerelease = Boolean(item.prerelease || isPrereleaseVersion(v));
    return {
      version: v,
      channel: prerelease ? "nightly" : "stable",
      prerelease,
      archive,
      sums,
      notes: item.body ?? "",
      url: releaseUrl(item),
      publishedAt: item.published_at ?? null,
    };
  };
  if (version) {
    const target = String(version).replace(/^v/, "");
    const wanted = releases.find((r) => r.tag_name.replace(/^v/, "") === target);
    return wanted ? toRelease(wanted) : null;
  }
  const candidates = releases
    .filter((r) => SEMVER.test(r.tag_name.replace(/^v/, "")))
    .map(toRelease)
    .filter((r): r is Release => r !== null)
    .sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0] ?? null;
}

/** The release to install: the newest on the requested channel (`stable` or `nightly`, with legacy `preview` mapped to `nightly`), or an exact version. */
export async function findRelease({ version, channel = "stable", env = process.env, fetchImpl = fetch }: { version?: string; channel?: ReleaseChannelInput; env?: NodeJS.ProcessEnv; fetchImpl?: FetchJson } = {}): Promise<Release | null> {
  const { releases } = await listReleases({ env, fetchImpl });
  return pickRelease(releases, { version, channel, env });
}

export function expectedSum(sumsText: string, name: string): string | null {
  for (const line of String(sumsText).split("\n")) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return null;
}

async function download(url: string, fetchImpl: FetchBytes): Promise<Buffer> {
  const res = await fetchImpl(url, { headers: { "user-agent": "threebot-updater" }, redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed: ${url} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

/** What run() rejects with when the command fails: its exit code and output come along. */
export type RunError = Error & { code?: number | string | null; stdout?: string; stderr?: string };
const quoteCmdToken = (value: string) => `"${String(value).replace(/"/g, '""')}"`;

export function run(command: string, args: string[], options: SpawnOptions = {}): Promise<string> {
  // Windows only starts .cmd/.bat scripts through cmd.exe; spawn() rejects them with EINVAL.
  // `/d /s /c` with every token quoted keeps paths with spaces (C:\Users\Some Name) working.
  const viaCmd = process.platform === "win32" && !options.shell && /\.(cmd|bat)$/i.test(command);
  if (viaCmd) {
    // The outer pair is what `/s` strips, leaving the inner quoting untouched (npm does the same).
    const line = `"${[command, ...args].map(quoteCmdToken).join(" ")}"`;
    command = process.env.ComSpec || "cmd.exe";
    args = ["/d", "/s", "/c", line];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: viaCmd, ...options });
    let out = "", err = "";
    child.stdout?.on("data", (d) => { out += d; });
    child.stderr?.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(out) : reject(Object.assign(new Error(`${command} ${args.join(" ")} failed (${code}): ${(err || out).trim().slice(-800)}`), { code, stdout: out, stderr: err })));
  });
}

/** Download, verify and unpack a release into versions/<version>, with its server dependencies installed. */
export async function installRelease(release: Pick<Release, "version" | "archive" | "sums">, { home = homeDir(), fetchImpl = fetch, log = () => {}, npm = "npm" }: { home?: string; fetchImpl?: FetchBytes; log?: (line: string) => void; npm?: string } = {}): Promise<string> {
  const paths = runtimePaths(home);
  const target = path.join(paths.versions, release.version);
  if (existsSync(path.join(target, ".install-complete"))) return target;
  await fs.mkdir(paths.versions, { recursive: true });
  log(`Downloading Threebot ${release.version}`);
  const [archive, sums] = await Promise.all([download(release.archive, fetchImpl), download(release.sums, fetchImpl)]);
  const expected = expectedSum(sums.toString("utf8"), assetName(release.version));
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${assetName(release.version)}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`Checksum mismatch for ${assetName(release.version)}: expected ${expected}, got ${actual}`);
  log(`Checksum OK (${actual.slice(0, 12)}…)`);
  const staging = await fs.mkdtemp(path.join(paths.versions, ".staging-"));
  try {
    const file = path.join(staging, assetName(release.version));
    await fs.writeFile(file, archive);
    await run("tar", ["-xzf", file, "-C", staging, "--strip-components=1"]);
    await fs.rm(file);
    const unpacked = currentVersion(staging);
    if (unpacked !== release.version) throw new Error(`The archive holds version ${unpacked}, not ${release.version}`);
    log("Installing server dependencies");
    await run(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: path.join(staging, "server"), shell: process.platform === "win32" });
    await fs.writeFile(path.join(staging, ".install-complete"), new Date().toISOString() + "\n");
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staging, target);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
}

/**
 * logs/update.log. Every update writes its steps here, each line with the time, whoever started it:
 * `threebot update` in a terminal, Settings → Updates, or the automatic update. `print` also shows the
 * line (the terminal); pass null to only write it down.
 */
export const updateLogFile = (home: string = homeDir()) => path.join(home, "logs", "update.log");
export function updateLogger(home: string = homeDir(), { print = (line: string) => void process.stdout.write(line + "\n"), now = () => new Date() }: { print?: ((line: string) => void) | null; now?: () => Date } = {}) {
  const file = updateLogFile(home);
  return (line: string) => {
    print?.(line);
    // Written at once, so a line is down even when the process exits right after.
    try { mkdirSync(path.dirname(file), { recursive: true }); appendFileSync(file, `${now().toISOString()} ${line}\n`); } catch {}
  };
}

/**
 * Start `threebot update --yes <version>` in the background, the way Settings → Updates and the automatic
 * update do. It writes update.log itself (see updateLogger): on Linux systemd-run runs it with no
 * output of ours to write to, because systemd stops every process in the service's cgroup on restart,
 * so the updater has to run outside it. systemd-run also starts it with a clean environment, so pass
 * on what the updater needs.
 */
export function startUpdater(
  version: string,
  {
    channel,
    preview = false,
    allowDowngrade = false,
    cli = path.join(here, "cli.mjs"),
    env = process.env,
    platform = process.platform,
  }: {
    channel?: ReleaseChannelInput;
    preview?: boolean;
    allowDowngrade?: boolean;
    cli?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): ChildProcess {
  const resolvedChannel = channel !== undefined
    ? normalizeReleaseChannel(channel)
    : (preview ? "nightly" : undefined);
  const args = [
    process.execPath,
    cli,
    "update",
    "--yes",
    ...(resolvedChannel ? ["--channel", resolvedChannel] : []),
    ...(allowDowngrade ? ["--allow-downgrade"] : []),
    version,
  ];
  const keep = ["PATH", "HOME", "THREEBOT_HOME", "THREEBOT_RELEASES_URL", "THREEBOT_RELEASE_BASE_URL"].filter((k) => env[k]).map((k) => `--setenv=${k}=${env[k]}`);
  const command = platform === "linux" ? ["systemd-run", "--user", "--collect", "--quiet", ...keep, ...args] : args;
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", env });
  child.unref();
  return child;
}

async function swapLink(link: string, target: string) {
  const temp = `${link}.${process.pid}.tmp`;
  await fs.rm(temp, { force: true });
  if (process.platform === "win32") await fs.symlink(target, temp, "junction");
  else await fs.symlink(target, temp);
  if (process.platform === "win32") {
    await fs.rm(link, { force: true, recursive: true });
    await fs.rename(temp, link);
  } else {
    await fs.rename(temp, link); // rename over a link is never missing.
  }
}
export async function readLink(link: string): Promise<string | null> {
  try { return path.resolve(path.dirname(link), await fs.readlink(link)); } catch { return null; }
}

/** Point `current` at a version and remember the one it replaces. Returns that previous folder. */
export async function activate(versionDir: string, home: string = homeDir()): Promise<string | null> {
  const paths = runtimePaths(home);
  await fs.mkdir(paths.runtime, { recursive: true });
  const before = await readLink(paths.current);
  if (before && path.resolve(before) !== path.resolve(versionDir)) await swapLink(paths.previous, before);
  await swapLink(paths.current, versionDir);
  return before;
}

/** Undo the last activate. */
export async function rollback(home: string = homeDir()): Promise<string> {
  const paths = runtimePaths(home);
  const previous = await readLink(paths.previous);
  if (!previous || !existsSync(previous)) throw new Error("There is no earlier version to go back to.");
  await swapLink(paths.current, previous);
  await fs.rm(paths.previous, { force: true });
  return previous;
}

/** Remove versions other than current and previous. */
export async function prune(home: string = homeDir()): Promise<string[]> {
  const paths = runtimePaths(home);
  const keep = new Set([await readLink(paths.current), await readLink(paths.previous)].filter(Boolean).map((p) => path.resolve(p!)));
  const removed: string[] = [];
  for (const name of await fs.readdir(paths.versions).catch(() => [])) {
    const dir = path.resolve(paths.versions, name);
    if (keep.has(dir)) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export const channelFor = (version: string): ReleaseChannel =>
  isPrereleaseVersion(version) || String(version).includes("-") ? "nightly" : "stable";

/**
 * What the app shows in Settings → Updates, and the footer's update button. The answer is stored and
 * reused until it is `ttlMs` old, so any number of tabs costs one GitHub call per period; concurrent
 * callers share one request. A failed check keeps the last good answer and waits longer each time
 * (up to `maxBackoffMs`) before trying again. A nightly install follows nightly releases by default.
 */
/** A release as the app shows it. `notes` is the raw release body, which the app parses as untrusted text. */
export interface ReleaseInfo { version: string; url: string; notes: string; publishedAt: string | null }
// Enough for the full changelog of a big release; the app shows at most 100 of its changes.
const MAX_NOTES = 60_000;
const releaseInfo = (r: { version: string; url: string; notes: string; publishedAt: string | null }): ReleaseInfo => ({ version: r.version, url: r.url, notes: r.notes.slice(0, MAX_NOTES), publishedAt: r.publishedAt });
export interface UpdateStatus {
  channel: ReleaseChannel;
  latest: ReleaseInfo | null;
  /** The release this copy runs, for "what changed" after an update. Null when GitHub doesn't list it (a dev build). */
  current: ReleaseInfo | null;
  updateAvailable: boolean;
  error: string | null;
  checkedAt: string | null;
}
/** How often the gateway looks for a release. With an ETag an unchanged list costs no rate limit. */
export const DEFAULT_UPDATE_INTERVAL_MS = 15 * 60 * 1000;
/** ±15% on each wait, so gateways started together don't keep asking GitHub at the same moment. */
export const DEFAULT_UPDATE_JITTER_RATIO = 0.15;

export function createUpdateChecker({
  env = process.env,
  fetchImpl = fetch,
  ttlMs = DEFAULT_UPDATE_INTERVAL_MS,
  maxBackoffMs = 2 * 60 * 60 * 1000,
  version = currentVersion(),
  channel: configuredChannel,
  now = Date.now,
  jitterRatio = 0,
  random = Math.random,
}: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchJson;
  ttlMs?: number;
  maxBackoffMs?: number;
  version?: string;
  channel?: ReleaseChannelInput | (() => ReleaseChannelInput);
  now?: () => number;
  jitterRatio?: number;
  random?: () => number;
} = {}) {
  const versionChannel = channelFor(version);
  const resolveChannel = (): ReleaseChannel => configuredChannel !== undefined
    ? normalizeReleaseChannel(typeof configuredChannel === "function" ? configuredChannel() : configuredChannel, versionChannel)
    : versionChannel;
  let value: UpdateStatus = { channel: resolveChannel(), latest: null, current: null, updateAvailable: false, error: null, checkedAt: null };
  let nextAt = 0, failures = 0, inflight: Promise<UpdateStatus> | null = null, inflightForced = false;
  let lastEtag: string | null = null, cachedReleases: GitHubRelease[] = [];

  const intervalWithJitter = (baseMs: number) => {
    if (jitterRatio <= 0) return baseMs;
    const factor = 1 + (random() * 2 - 1) * jitterRatio;
    return Math.round(baseMs * factor);
  };

  // A forced check ("Check now") asks for the whole list: no If-None-Match, so nothing cached answers it.
  const refresh = async (force: boolean): Promise<UpdateStatus> => {
    const at = now();
    const channel = resolveChannel();
    try {
      const { releases: all, etag } = await listReleases({ env, fetchImpl, etag: force ? null : lastEtag, cached: cachedReleases });
      lastEtag = etag;
      cachedReleases = all;
      const latest = pickRelease(all, { channel, env });
      // The running release needs no download links, only its notes.
      const mine = all.find((r) => r.tag_name.replace(/^v/, "") === version);
      const current = mine ? releaseInfo({ version, url: releaseUrl(mine), notes: mine.body ?? "", publishedAt: mine.published_at ?? null }) : null;
      const updateAvailable = Boolean(latest && (compareVersions(latest.version, version) > 0 || (channel !== versionChannel && latest.version !== version)));
      value = { channel, latest: latest && releaseInfo(latest), current, updateAvailable, error: null, checkedAt: new Date(at).toISOString() };
      failures = 0;
      nextAt = at + intervalWithJitter(ttlMs);
    } catch (error) {
      value = { ...value, channel, error: error instanceof Error ? error.message : String(error), checkedAt: new Date(at).toISOString() };
      const backoff = Math.min(ttlMs * 2 ** failures++, maxBackoffMs);
      nextAt = at + intervalWithJitter(backoff);
    }
    return value;
  };
  return async function check({ force = false }: { force?: boolean } = {}): Promise<UpdateStatus> {
    const channelChanged = resolveChannel() !== value.channel;
    if (!force && !channelChanged && now() < nextAt) return value;
    if (inflight && (inflightForced || (!force && !channelChanged))) return inflight;
    // A forced check doesn't take a conditional check's (possibly 304) answer: it runs after it.
    const run: Promise<UpdateStatus> = (inflight ?? Promise.resolve()).then(() => refresh(force)).finally(() => {
      if (inflight === run) { inflight = null; inflightForced = false; }
    });
    inflight = run;
    inflightForced = force;
    return run;
  };
}

/**
 * Keep a checker's stored answer fresh with nobody asking: look now, then every `everyMs`. Each look
 * only reaches GitHub when the checker says a check is due. Returns a function that stops it.
 */
export function startUpdateChecks(check: () => unknown, { everyMs = 60 * 1000 }: { everyMs?: number } = {}): () => void {
  const tick = () => void check();
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
