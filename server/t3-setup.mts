// On-demand T3 Code discovery, headless installation, service startup, and token issuance.
// Reuses T3 Code's official standalone installer (https://t3.codes/install.sh | install.ps1),
// which unpacks into ~/.t3/runtime/versions/<version> with no Node/npm dependency.
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { run } from "./release.mts";

export const T3_INSTALL_SH_URL = "https://t3.codes/install.sh";
export const T3_INSTALL_PS1_URL = "https://t3.codes/install.ps1";

export type T3ProbeResult =
  | { reachable: true; environmentId: string | null; label: string | null; version: string | null }
  | { reachable: false; environmentId: null; label: null; version: null };

export type T3SetupStep = "checking" | "installing" | "starting" | "token" | "ready";

export type T3SetupDeps = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (file: string) => boolean;
  fetchImpl?: typeof fetch;
  runImpl?: typeof run;
  sleep?: (ms: number) => Promise<void>;
  /** Override for tests or mirrors. */
  installScriptUrl?: string;
};

export type T3ProviderSummary = {
  instanceId?: unknown;
  enabled?: unknown;
  status?: unknown;
  models?: Array<{ slug?: unknown; isDefault?: unknown }>;
};

export type ModelSelection = {
  instanceId: string;
  model: string;
  options?: Array<{ id: string; value: string | boolean }>;
};

const PREFERRED_MODELS: ModelSelection[] = [
  { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] },
  { instanceId: "codex", model: "gpt-6.1-sol" },
];

/** Pick a working model from T3's configured providers, preferring Opus 5.5, then Sol, then the first ready provider. */
export function pickReadyModel(providers: readonly T3ProviderSummary[] | null | undefined): ModelSelection | null {
  if (!Array.isArray(providers) || providers.length === 0) return null;
  const ready = providers.filter(
    (provider): provider is { instanceId: string; enabled: true; status: "ready"; models: Array<{ slug?: unknown; isDefault?: unknown }> } =>
      Boolean(provider)
      && typeof provider.instanceId === "string"
      && provider.instanceId.length > 0
      && provider.enabled === true
      && provider.status === "ready"
      && Array.isArray(provider.models)
      && provider.models.some((model: { slug?: unknown } | null | undefined) => typeof model?.slug === "string" && model.slug.length > 0),
  );
  if (ready.length === 0) return null;
  for (const preferred of PREFERRED_MODELS) {
    const match = ready.find((provider) =>
      provider.instanceId === preferred.instanceId
      && provider.models.some((model) => model?.slug === preferred.model),
    );
    if (match) return preferred;
  }
  const first = ready[0];
  const validModels = first.models.filter((model): model is { slug: string; isDefault?: unknown } => typeof model?.slug === "string" && model.slug.length > 0);
  const chosen = validModels.find((model) => model.isDefault === true) ?? validModels[0];
  return chosen ? { instanceId: first.instanceId, model: chosen.slug } : null;
}

/** True when t3Url points at this machine (loopback), where local install and service start make sense. */
export function isLoopbackT3Url(t3Url: string): boolean {
  try {
    const parsed = new URL(t3Url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Locate the `t3` CLI on PATH, in T3 Desktop's ~/.t3/bin, or in the standalone installer's ~/.local/bin. */
export function findT3({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
}: Pick<T3SetupDeps, "platform" | "env" | "home" | "exists"> = {}): string | null {
  const names = platform === "win32" ? ["t3.cmd", "t3.exe", "t3.ps1", "t3"] : ["t3"];
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const delimiter = platform === "win32" ? ";" : ":";
  const pathDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const fallbackDirs = [
    ...(env.T3CODE_INSTALL_BIN_DIR ? [env.T3CODE_INSTALL_BIN_DIR] : []),
    pathApi.join(env.T3CODE_HOME || pathApi.join(home, ".t3"), "bin"),
    pathApi.join(home, ".local", "bin"),
  ];
  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      try {
        if (exists(candidate)) return candidate;
      } catch {
        // Sandboxed or restricted PATH directories must not break discovery.
      }
    }
  }
  return null;
}

/** Check whether a T3 Code server answers at `t3Url` (unauthenticated discovery endpoint). */
export async function probeT3(
  t3Url: string,
  { fetchImpl = fetch, timeoutMs = 3_000 }: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<T3ProbeResult> {
  const base = t3Url.replace(/\/$/, "");
  try {
    const res = await fetchImpl(`${base}/.well-known/t3/environment`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { reachable: false, environmentId: null, label: null, version: null };
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return {
      reachable: true,
      environmentId: typeof body?.environmentId === "string" ? body.environmentId : null,
      label: typeof body?.label === "string" ? body.label : null,
      version: typeof body?.serverVersion === "string" ? body.serverVersion : null,
    };
  } catch {
    return { reachable: false, environmentId: null, label: null, version: null };
  }
}

/** Download and run T3 Code's official standalone CLI installer, returning the installed `t3` binary path. */
export async function installT3(deps: T3SetupDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const exists = deps.exists ?? existsSync;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runImpl = deps.runImpl ?? run;

  const scriptUrl = deps.installScriptUrl ?? (platform === "win32" ? T3_INSTALL_PS1_URL : T3_INSTALL_SH_URL);
  const res = await fetchImpl(scriptUrl, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Couldn't download the T3 Code installer (HTTP ${res.status}).`);
  const script = await res.text();
  if (!script.trim()) throw new Error("The T3 Code installer download was empty.");

  const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-t3-install-"));
  const file = path.join(dir, platform === "win32" ? "install-t3.ps1" : "install-t3.sh");
  const childEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1", TERM: "dumb" };
  try {
    await fs.writeFile(file, script, { mode: 0o700 });
    if (platform === "win32") {
      await runImpl("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { env: childEnv });
    } else {
      await runImpl("sh", [file], { env: childEnv });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const installed = findT3({ platform, env, home, exists });
  if (!installed) {
    throw new Error("T3 Code finished installing, but the `t3` command wasn't found. Add ~/.local/bin to your PATH and try again.");
  }
  return installed;
}

/** Ensure T3 Code is running locally; installs its user background service if not already reachable. */
export async function startT3Service(
  t3Path: string,
  t3Url: string,
  {
    runImpl = run,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    waitMs = 25_000,
    pollMs = 1_000,
    env = process.env,
  }: Pick<T3SetupDeps, "runImpl" | "fetchImpl" | "sleep" | "env"> & { waitMs?: number; pollMs?: number } = {},
): Promise<T3ProbeResult & { started: boolean }> {
  const initial = await probeT3(t3Url, { fetchImpl });
  if (initial.reachable) return { ...initial, started: false };

  let serviceError: unknown = null;
  try {
    await runImpl(t3Path, ["service", "install"], { env: { ...env, NO_COLOR: "1", TERM: "dumb" } });
  } catch (error) {
    serviceError = error;
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const probed = await probeT3(t3Url, { fetchImpl });
    if (probed.reachable) return { ...probed, started: true };
    if (serviceError) break;
    await sleep(pollMs);
  }

  const reason = serviceError instanceof Error ? ` (${serviceError.message})` : "";
  throw new Error(`T3 Code was installed, but didn't start at ${t3Url}${reason}. Start it with \`t3 serve\` or open the T3 Code desktop app, then retry.`);
}

/** Ask the local `t3` CLI for a long-lived Threebot session token and write it with 0600 permissions. */
export async function issueT3Token(
  t3Path: string,
  tokenFile: string,
  { runImpl = run, env = process.env }: Pick<T3SetupDeps, "runImpl" | "env"> = {},
): Promise<string> {
  const raw = await runImpl(t3Path, ["auth", "session", "issue", "--ttl", "365d", "--label", "threebot", "--token-only"], {
    env: { ...env, NO_COLOR: "1", TERM: "dumb" },
  });
  const token = raw.trim();
  if (!token) throw new Error("`t3` didn't return a session token.");
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, token + "\n", { mode: 0o600 });
  return token;
}

export type SetupT3Result = {
  t3Path: string;
  token: string;
  installed: boolean;
  started: boolean;
  version: string | null;
};

/**
 * Full guided setup for a local T3 Code backend:
 * 1. Find `t3` (or download & install it if missing and `installIfMissing` is true)
 * 2. Start T3's background service if `t3Url` is local and not already answering
 * 3. Issue a Threebot session token and save it to `tokenFile`
 */
export async function setupT3({
  t3Url,
  tokenFile,
  installIfMissing = true,
  onProgress = () => {},
  deps = {},
}: {
  t3Url: string;
  tokenFile: string;
  installIfMissing?: boolean;
  onProgress?: (step: T3SetupStep, message: string) => void;
  deps?: T3SetupDeps;
}): Promise<SetupT3Result> {
  onProgress("checking", "Checking for T3 Code…");
  let t3Path = findT3(deps);
  let installed = false;
  if (!t3Path) {
    if (!installIfMissing) {
      throw new Error("T3 Code isn't installed. Install it from https://t3.codes or rerun without --no-install-t3.");
    }
    if (!isLoopbackT3Url(t3Url)) {
      throw new Error(`T3 Code isn't installed locally and T3_URL (${t3Url}) is remote. Set T3_TOKEN_FILE or point T3_URL at this machine.`);
    }
    onProgress("installing", "Downloading and installing T3 Code…");
    t3Path = await installT3(deps);
    installed = true;
  }

  let started = false;
  let version: string | null = null;
  if (isLoopbackT3Url(t3Url)) {
    const probed = await probeT3(t3Url, { fetchImpl: deps.fetchImpl });
    if (probed.reachable) {
      version = probed.version;
    } else {
      onProgress("starting", "Starting the T3 Code background service…");
      const result = await startT3Service(t3Path, t3Url, deps);
      started = result.started;
      version = result.version;
    }
  } else {
    const probed = await probeT3(t3Url, { fetchImpl: deps.fetchImpl });
    version = probed.version;
  }

  onProgress("token", "Connecting Threebot to T3 Code…");
  const token = await issueT3Token(t3Path, tokenFile, deps);
  onProgress("ready", "Connected to T3 Code.");
  return { t3Path, token, installed, started, version };
}
