import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { run } from "./release.mts";
import { findOnPath } from "./remote-access.mts";
import { findT3 } from "./t3-setup.mts";

const BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;
const HEALTHY_RESET_MS = 30_000;
const quoteCmdToken = (value: string) => `"${String(value).replace(/"/g, '""')}"`;

export type ManagedT3Status = {
  running: boolean;
  lastError: string | null;
};

/** Locate the `t3` CLI binary, honoring `THREEBOT_T3_BIN` first. Delegates discovery to `findT3()` (t3-setup.mts). */
export function findT3Binary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.THREEBOT_T3_BIN?.trim();
  if (override) {
    if (existsSync(override)) return override;
    if (!override.includes(path.sep) && !override.includes("/")) {
      return findOnPath(override, env.PATH ?? "");
    }
    return null;
  }

  return findT3({ env, home: env.HOME || env.USERPROFILE });
}

export function spawnCommand(
  t3Bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (/\.(?:mjs|cjs|js|mts)$/i.test(t3Bin)) {
    return { command: process.execPath, args: [t3Bin, ...args] };
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(t3Bin)) {
    const line = `"${[t3Bin, ...args].map(quoteCmdToken).join(" ")}"`;
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", line],
      windowsVerbatimArguments: true,
    };
  }
  return { command: t3Bin, args };
}

export async function pickManagedT3Port(avoidPorts: Set<number> = new Set()): Promise<number> {
  const canBind = (port: number) => new Promise<boolean>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    probe.listen(port, "127.0.0.1", () => {
      probe.close((error) => (error ? reject(error) : resolve(true)));
    });
  });

  let candidate = 4774;
  for (let tried = 0; tried < 200; tried++, candidate++) {
    if (candidate > 65535) break;
    if (avoidPorts.has(candidate)) continue;
    if (await canBind(candidate)) return candidate;
  }

  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForT3Environment(url: string, child: ChildProcess, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let exited: string | null = null;
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exited = `Managed T3 exited before becoming ready (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`;
  };
  child.once("exit", onExit);

  try {
    while (Date.now() < deadline) {
      if (exited) throw new Error(exited);
      try {
        const res = await fetch(`${url}/.well-known/t3/environment`, {
          signal: AbortSignal.timeout(1_000),
          redirect: "error",
        });
        if (res.ok) {
          const data = await res.json() as { environmentId?: unknown };
          if (typeof data?.environmentId === "string" && data.environmentId) {
            return data.environmentId;
          }
        }
      } catch {
        // Still starting up.
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Managed T3 did not become ready at ${url} within ${timeoutMs}ms`);
  } finally {
    child.off("exit", onExit);
  }
}

async function stopChildProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve();
    }, 2_000);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function parseIssuedToken(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("t3 auth session issue returned an empty token");
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { token?: unknown };
      if (typeof parsed.token === "string" && parsed.token.trim()) {
        return parsed.token.trim();
      }
    } catch {
      // Fall through to line parsing.
    }
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const token = lines[lines.length - 1];
  if (!token || /\s/.test(token)) throw new Error("Could not parse token from t3 auth session issue");
  return token;
}

/**
 * Provision a new managed local T3 Code environment under `profileDir/t3-data`,
 * issue an access token via `t3 auth session issue`, and return its connection details.
 * Call `stop()` before handing off to `createManagedT3Supervisor` so the port is freed cleanly.
 */
export async function provisionManagedT3({
  t3Bin,
  profileDir,
  port,
  avoidPorts,
  label = "Threebot Managed",
  readyTimeoutMs,
}: {
  t3Bin: string;
  profileDir: string;
  port?: number;
  avoidPorts?: Set<number>;
  label?: string;
  readyTimeoutMs?: number;
}): Promise<{
  port: number;
  t3Url: string;
  environmentId: string;
  token: string;
  dataDir: string;
  secretsDir: string;
  stop: () => Promise<void>;
}> {
  const dataDir = path.join(profileDir, "t3-data");
  const secretsDir = path.join(dataDir, "userdata", "secrets", "files");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(secretsDir, { recursive: true, mode: 0o700 });

  const t3Port = port ?? (await pickManagedT3Port(avoidPorts));
  const t3Url = `http://127.0.0.1:${t3Port}`;
  const serveCmd = spawnCommand(t3Bin, [
    "serve",
    "--base-dir", dataDir,
    "--host", "127.0.0.1",
    "--port", String(t3Port),
    "--no-browser",
  ]);
  const child = spawn(serveCmd.command, serveCmd.args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsVerbatimArguments: Boolean(serveCmd.windowsVerbatimArguments),
    env: process.env,
  });

  let stderrTail = "";
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2048);
  });

  try {
    const environmentId = await waitForT3Environment(t3Url, child, readyTimeoutMs);
    const issueCmd = spawnCommand(t3Bin, [
      "auth", "session", "issue",
      "--base-dir", dataDir,
      "--label", label,
      "--ttl", "365d",
      "--token-only",
    ]);
    const stdout = await run(issueCmd.command, issueCmd.args, {
      env: process.env,
      timeout: 10_000,
      ...(issueCmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const token = parseIssuedToken(stdout);
    return {
      port: t3Port,
      t3Url,
      environmentId,
      token,
      dataDir,
      secretsDir,
      stop: () => stopChildProcess(child),
    };
  } catch (error) {
    // Roll back: stop the child and remove partially initialized files so a retry starts clean.
    await stopChildProcess(child);
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
    const detail = stderrTail.trim();
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(detail ? `${msg}: ${detail}` : msg);
  }
}

/**
 * Supervise a managed `t3 serve` child process with exponential backoff (5s -> 10s -> 30s -> 60s),
 * resetting backoff after 30s of healthy uptime or an explicit `restart()`.
 */
export function createManagedT3Supervisor({
  t3Bin,
  profileId,
  profileDir,
  port,
  secretsDir,
  onReady,
}: {
  t3Bin: string;
  profileId: string;
  profileDir: string;
  port: number;
  secretsDir?: string;
  onReady?: () => void;
}) {
  const dataDir = path.join(profileDir, "t3-data");
  const resolvedSecretsDir = secretsDir ?? path.join(dataDir, "userdata", "secrets", "files");
  const t3Url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let healthyTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let restarting = false;
  let failures = 0;
  let lastError: string | null = null;
  let running = false;
  let stopPromise: Promise<void> | undefined;
  /** A start is under way: a second one would spawn a child nobody tracks on the same port. */
  let starting = false;

  function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = undefined; }
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    const delayMs = BACKOFF_MS[Math.min(Math.max(failures - 1, 0), BACKOFF_MS.length - 1)];
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void spawnT3();
    }, delayMs);
    retryTimer.unref();
  }

  async function spawnT3() {
    if (starting) return;
    starting = true;
    let proc: ChildProcess | undefined;
    try {
      if (stopped) return;
      if (stopPromise) await stopPromise;
      if (stopped) return;

      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await mkdir(resolvedSecretsDir, { recursive: true, mode: 0o700 });
      if (stopped || restarting) return;

      const cmd = spawnCommand(t3Bin, [
        "serve",
        "--base-dir", dataDir,
        "--host", "127.0.0.1",
        "--port", String(port),
        "--no-browser",
      ]);
      proc = spawn(cmd.command, cmd.args, {
        stdio: ["ignore", "inherit", "inherit"],
        windowsVerbatimArguments: Boolean(cmd.windowsVerbatimArguments),
        env: process.env,
      });
      child = proc;

      const handleExit = (reason: string) => {
        if (child !== proc) return;
        child = undefined;
        running = false;
        if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = undefined; }
        if (stopped) return;
        if (restarting) {
          // A startup is still settling this exit (it is awaiting readiness); leave the
          // respawn to that startup's finally, which runs once `starting` clears.
          if (starting) return;
          restarting = false;
          failures = 0;
          lastError = null;
          void spawnT3();
          return;
        }
        failures += 1;
        lastError = reason;
        scheduleRetry();
      };

      proc.once("exit", (code, signal) => {
        handleExit(signal ? `Managed T3 exited with signal ${signal}` : `Managed T3 exited with code ${code ?? 0}`);
      });
      proc.once("error", (error) => {
        console.error(`Threebot managed T3 (${profileId}):`, error.message);
        if (!proc?.pid) handleExit(error.message);
      });

      await waitForT3Environment(t3Url, proc);
      if (stopped || child !== proc) return;
      // A restart arrived during startup: its SIGTERM/exit already queued a fresh start
      // for this startup's finally; this (dying) child must not be marked ready.
      if (restarting) return;
      running = true;
      lastError = null;
      healthyTimer = setTimeout(() => {
        healthyTimer = undefined;
        failures = 0;
        lastError = null;
      }, HEALTHY_RESET_MS);
      healthyTimer.unref();
      onReady?.();
    } catch (error) {
      // A start that never spawned a child (or one replaced by a newer start) owns nothing here.
      if (!proc || child !== proc) return;
      if (stopped || restarting) return;
      running = false;
      // A start that never became ready may still have a live child holding the port; stop it before retrying.
      if (proc.exitCode === null && proc.signalCode === null) {
        if (child === proc) child = undefined;
        await stopChildProcess(proc);
      }
      failures += 1;
      lastError = error instanceof Error ? error.message : String(error);
      console.error(`Threebot managed T3 (${profileId}):`, lastError);
      scheduleRetry();
    } finally {
      starting = false;
      // A restart that arrived while this start was under way: its exit handler queues the
      // respawn when the child is still live; with no live child, start fresh here.
      if (restarting && !stopped && !child) {
        restarting = false;
        failures = 0;
        lastError = null;
        void spawnT3();
      }
    }
  }

  function start() {
    stopped = false;
    void spawnT3();
  }

  async function stop() {
    stopped = true;
    clearTimers();
    const proc = child;
    child = undefined;
    running = false;
    if (!proc) return;
    stopPromise = stopChildProcess(proc).finally(() => {
      stopPromise = undefined;
    });
    await stopPromise;
  }

  function restart() {
    if (stopped) return;
    clearTimers();
    failures = 0;
    lastError = null;
    // A startup is already under way: queue the restart for when it settles instead of
    // spawning a second `t3 serve` on the same port.
    if (starting) {
      restarting = true;
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      return;
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      restarting = true;
      child.kill("SIGTERM");
    } else {
      void spawnT3();
    }
  }

  function status(): ManagedT3Status {
    return { running, lastError };
  }

  /** Synchronous best-effort kill for parent-exit paths, where awaiting `stop()` may never complete. */
  function terminate(): void {
    stopped = true;
    clearTimers();
    const proc = child;
    child = undefined;
    running = false;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      const escalation = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill("SIGKILL"); } catch { /* already gone */ }
        }
      }, 250);
      escalation.unref();
    }
  }

  return { start, stop, restart, status, terminate };
}
