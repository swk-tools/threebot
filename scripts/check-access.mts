#!/usr/bin/env node
// Security & exposure audit CLI for Threebot.
// Checks bind host, password / Cloudflare Access config, token file permissions,
// and remote exposure settings, printing clear [PASS] / [WARN] / [FAIL] lines
// and exiting non-zero on critical misconfigurations.
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopbackAddress, trustLocalEnabled } from "../server/auth-limiter.mts";
import { exposureConfig } from "../server/exposure.mts";
import { MIN_PASSWORD, type AccessState } from "../server/remote-access.mts";

export type AuditLevel = "pass" | "warn" | "fail";

export interface AuditCheck {
  id: string;
  level: AuditLevel;
  message: string;
  remediation?: string;
}

export interface AccessAuditReport {
  checks: AuditCheck[];
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
  ok: boolean;
}

export interface FileStatLike {
  mode: number;
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

export interface AuditAccessOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  cwd?: string;
  envFile?: string | null;
  platform?: NodeJS.Platform;
  /** Override lstat for deterministic cross-platform permission tests. */
  lstatImpl?: (filePath: string) => Promise<FileStatLike>;
  /** Override file reader for tests. */
  readFileImpl?: (filePath: string) => Promise<string>;
}

/** Parse a simple KEY=VALUE .env file without mutating process.env. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || isLoopbackAddress(normalized);
}

export async function auditAccess(options: AuditAccessOptions = {}): Promise<AccessAuditReport> {
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const lstatImpl = options.lstatImpl ?? ((filePath: string) => fs.lstat(filePath));
  const readFileImpl = options.readFileImpl ?? ((filePath: string) => fs.readFile(filePath, "utf8"));

  const envFilePath = options.envFile === undefined ? path.join(cwd, ".env") : options.envFile;
  let fileEnv: Record<string, string> = {};
  if (envFilePath) {
    try {
      fileEnv = parseEnvFile(await readFileImpl(envFilePath));
    } catch {
      // Missing .env is fine.
    }
  }

  // Caller env overrides .env file (same precedence as Node --env-file-if-exists=.env).
  const env: Record<string, string | undefined> = { ...fileEnv, ...(options.env ?? process.env) };
  const dataRoot = options.home ?? env.THREEBOT_HOME?.trim() ?? path.join(homedir(), ".threebot");
  const botsRoot = env.BOTS_ROOT?.trim() || path.join(dataRoot, "bots");
  const appDir = path.join(botsRoot, ".botapp");
  const accessJsonPath = path.join(appDir, "access.json");

  let accessState: AccessState = {};
  try {
    const raw = await readFileImpl(accessJsonPath);
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      accessState = parsed as AccessState;
    }
  } catch {
    // Missing or unreadable access.json treated as empty state.
  }

  const checks: AuditCheck[] = [];
  const add = (id: string, level: AuditLevel, message: string, remediation?: string) => {
    checks.push({ id, level, message, ...(remediation ? { remediation } : {}) });
  };

  // 1. Auth configuration: password & Cloudflare Access
  const envPassword = (env.BOT_PASSWORD ?? "").trim();
  const hasSavedPassword = Boolean(accessState.password?.hash && accessState.password?.salt);
  const hasPassword = Boolean(envPassword) || hasSavedPassword;

  const cfDomain = (env.CF_ACCESS_TEAM_DOMAIN ?? "").trim();
  const cfAud = (env.CF_ACCESS_AUD ?? "").trim();
  const cfEmails = (env.CF_ACCESS_EMAILS ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  const cfPartsSet = [Boolean(cfDomain), Boolean(cfAud), cfEmails.length > 0].filter(Boolean).length;
  const cfComplete = cfPartsSet === 3;
  const cfPartial = cfPartsSet > 0 && cfPartsSet < 3;

  const exposure = exposureConfig(env);
  const tailscaleSaved = accessState.tailscale?.enabled === true;
  const tunnelEnabled = accessState.tunnel?.enabled === true;
  const host = (env.HOST ?? "127.0.0.1").trim() || "127.0.0.1";
  const loopbackBind = isLoopbackBindHost(host);
  const hasPublicAuth = hasPassword || cfComplete;

  // Bind host check
  if (loopbackBind) {
    add("bind-host", "pass", `Gateway binds to loopback only (${host}).`);
  } else if (!hasPublicAuth && !exposure.landingOnly) {
    add(
      "bind-host",
      "fail",
      `Gateway binds to non-loopback address (${host}) with no password or Cloudflare Access configured.`,
      "Set HOST=127.0.0.1, or configure BOT_PASSWORD / Cloudflare Access before binding to a network interface.",
    );
  } else {
    add(
      "bind-host",
      "warn",
      `Gateway binds to non-loopback address (${host}); ensure TLS termination protects credentials in transit.`,
      "Prefer HOST=127.0.0.1 behind Tailscale Serve or a TLS reverse proxy.",
    );
  }

  // Cloudflare Access completeness
  if (cfPartial) {
    const missing = [
      !cfDomain ? "CF_ACCESS_TEAM_DOMAIN" : null,
      !cfAud ? "CF_ACCESS_AUD" : null,
      cfEmails.length === 0 ? "CF_ACCESS_EMAILS" : null,
    ].filter(Boolean);
    add(
      "cf-access",
      "fail",
      `Incomplete Cloudflare Access configuration (missing: ${missing.join(", ")}); Access verification is inactive.`,
      "Set all three of CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, and CF_ACCESS_EMAILS, or clear them all.",
    );
  } else if (cfComplete) {
    add("cf-access", "pass", `Cloudflare Access configured for ${cfDomain} (${cfEmails.length} allowed email${cfEmails.length === 1 ? "" : "s"}).`);
  }

  // Password check
  if (envPassword && envPassword.length < MIN_PASSWORD) {
    add(
      "password-strength",
      loopbackBind && !tunnelEnabled ? "warn" : "fail",
      `BOT_PASSWORD is shorter than ${MIN_PASSWORD} characters.`,
      `Use a strong password of at least ${MIN_PASSWORD} characters.`,
    );
  } else if (hasPassword) {
    add(
      "auth-password",
      "pass",
      envPassword ? "App password is set via BOT_PASSWORD." : "App password is saved in access.json (scrypt).",
    );
  } else if (!cfComplete) {
    add(
      "auth-mode",
      loopbackBind && !tunnelEnabled ? "warn" : "fail",
      loopbackBind && !tunnelEnabled
        ? "No password or Cloudflare Access configured; local-only access is open without sign-in."
        : "No password or Cloudflare Access configured while remotely reachable.",
      "Set BOT_PASSWORD (or configure a password in Settings) or enable Cloudflare Access.",
    );
  }

  // 2. Remote exposure settings
  if (tunnelEnabled && !hasPassword) {
    add(
      "cloudflare-tunnel",
      "fail",
      "Cloudflare quick tunnel is enabled in access.json without an app password.",
      "Disable the quick tunnel or set an app password immediately.",
    );
  } else if (tunnelEnabled) {
    add("cloudflare-tunnel", "pass", "Cloudflare quick tunnel is protected by an app password.");
  }

  if (exposure.tailnetPort > 0 && exposure.tailnetUsers.size === 0) {
    add(
      "tailnet-users",
      "fail",
      `TAILNET_PORT (${exposure.tailnetPort}) is set without any TAILNET_USERS.`,
      "Set TAILNET_USERS to a comma-separated list of allowed Tailscale login emails.",
    );
  } else if (exposure.tailnetPort > 0) {
    add("tailnet-exposure", "pass", `Tailnet listener configured on port ${exposure.tailnetPort} for ${exposure.tailnetUsers.size} user(s).`);
  } else if (tailscaleSaved) {
    const savedUsers = accessState.tailscale?.users ?? [];
    if (savedUsers.length === 0) {
      add("tailnet-users", "fail", "Tailscale Serve is enabled in access.json with no allowed users.", "Re-enable Tailscale in Settings or configure TAILNET_USERS.");
    } else {
      add("tailnet-exposure", "pass", `Tailscale Serve enabled in access.json for ${savedUsers.length} user(s).`);
    }
  }

  if (exposure.landingOnly && exposure.tailnetPort <= 0 && !tailscaleSaved) {
    add(
      "landing-only",
      "warn",
      "PUBLIC_LANDING_ONLY=true is set without a configured Tailscale listener; the app UI may be unreachable.",
    );
  }

  if (trustLocalEnabled(env)) {
    add(
      "trust-local",
      "warn",
      "THREEBOT_TRUST_LOCAL is enabled (direct unproxied loopback requests bypass sign-in).",
      "Ensure no local reverse proxy strips forwarding headers before reaching Threebot.",
    );
  } else {
    add("trust-local", "pass", "THREEBOT_TRUST_LOCAL is disabled (explicit authentication required).");
  }

  // 3. Executor secret handling
  if ((env.EXECUTOR_TOKEN?.trim() || env.EXECUTOR_CLOUD_TOKEN?.trim()) && !(env.EXECUTOR_TOKEN_FILE?.trim() || env.EXECUTOR_CLOUD_TOKEN_FILE?.trim())) {
    add(
      "executor-token-storage",
      "warn",
      "Executor credential is supplied via environment variable instead of a private token file.",
      "Prefer EXECUTOR_TOKEN_FILE / EXECUTOR_CLOUD_TOKEN_FILE (chmod 600) and proxy bot calls through /mcp/executor.",
    );
  }

  // 4. Token & secret file permissions
  const vaultKeyFile = env.VAULT_KEY_FILE?.trim() || path.join(dataRoot, ".vault-key");
  const candidateSecretFiles: Array<{ id: string; label: string; file: string; strictNoSymlink?: boolean }> = [
    { id: "vault-key", label: "Vault key", file: vaultKeyFile },
    { id: "bot-mcp-token", label: "Bot MCP token", file: path.join(path.dirname(vaultKeyFile), ".bot-mcp-token") },
    { id: "session-secret", label: "Session secret", file: path.join(appDir, "session-secret") },
    { id: "access-state", label: "Access state (access.json)", file: accessJsonPath },
    { id: "t3-token", label: "T3 token", file: env.T3_TOKEN_FILE?.trim() || path.join(dataRoot, "t3-token") },
  ];
  if (env.EXECUTOR_TOKEN_FILE?.trim()) {
    candidateSecretFiles.push({
      id: "executor-token-file",
      label: "Executor token file",
      file: env.EXECUTOR_TOKEN_FILE.trim(),
      strictNoSymlink: true,
    });
  }
  if (env.EXECUTOR_CLOUD_TOKEN_FILE?.trim()) {
    candidateSecretFiles.push({
      id: "executor-cloud-token-file",
      label: "Executor Cloud token file",
      file: env.EXECUTOR_CLOUD_TOKEN_FILE.trim(),
      strictNoSymlink: true,
    });
  }
  if (envFilePath) {
    candidateSecretFiles.push({ id: "dotenv", label: ".env file", file: envFilePath });
  }

  const seenFiles = new Set<string>();
  for (const item of candidateSecretFiles) {
    const resolved = path.resolve(item.file);
    if (seenFiles.has(resolved)) continue;
    seenFiles.add(resolved);

    let stat: FileStatLike;
    try {
      stat = await lstatImpl(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      add(`file-perm:${item.id}`, "warn", `Could not inspect ${item.label} (${resolved}): ${(error as Error).message}`);
      continue;
    }

    if (stat.isSymbolicLink()) {
      add(
        `file-perm:${item.id}`,
        item.strictNoSymlink ? "fail" : "warn",
        `${item.label} (${resolved}) is a symbolic link.`,
        "Replace with a regular file owned by the current user (mode 0600).",
      );
      continue;
    }

    if (!stat.isFile()) {
      add(`file-perm:${item.id}`, "fail", `${item.label} (${resolved}) is not a regular file.`);
      continue;
    }

    if (platform === "win32") {
      add(`file-perm:${item.id}`, "pass", `${item.label} present (${resolved}; Windows NTFS ACLs apply).`);
      continue;
    }

    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      const octal = mode.toString(8).padStart(4, "0");
      add(
        `file-perm:${item.id}`,
        "fail",
        `${item.label} (${resolved}) has overly permissive mode ${octal} (group/other access enabled).`,
        `Run: chmod 600 ${JSON.stringify(resolved)}`,
      );
    } else {
      const octal = mode.toString(8).padStart(4, "0");
      add(`file-perm:${item.id}`, "pass", `${item.label} (${resolved}) permissions are private (${octal}).`);
    }
  }

  const summary = {
    pass: checks.filter((c) => c.level === "pass").length,
    warn: checks.filter((c) => c.level === "warn").length,
    fail: checks.filter((c) => c.level === "fail").length,
  };

  return { checks, summary, ok: summary.fail === 0 };
}

export function formatAuditReport(report: AccessAuditReport): string {
  const lines: string[] = [];
  for (const check of report.checks) {
    const tag = check.level === "pass" ? "[PASS]" : check.level === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`${tag} ${check.id}: ${check.message}`);
    if (check.remediation && check.level !== "pass") {
      lines.push(`       -> ${check.remediation}`);
    }
  }
  lines.push("");
  lines.push(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning${report.summary.warn === 1 ? "" : "s"}, ${report.summary.fail} failed`,
  );
  return lines.join("\n");
}

async function main(args: string[]): Promise<void> {
  let json = false;
  let envFile: string | undefined;
  let home: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/check-access.mts [--json] [--env-file PATH] [--home PATH]\n" +
          "Audits Threebot bind host, authentication, token file permissions, and remote exposure settings.\n" +
          "Exits 0 when no critical failures are found, or 1 on critical misconfigurations.",
      );
      return;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--env-file" && args[i + 1]) {
      envFile = args[++i];
      continue;
    }
    if (arg === "--home" && args[i + 1]) {
      home = args[++i];
      continue;
    }
    console.error(`Unknown or incomplete argument: ${arg}`);
    process.exitCode = 2;
    return;
  }

  const report = await auditAccess({
    ...(envFile !== undefined ? { envFile } : {}),
    ...(home !== undefined ? { home } : {}),
  });
  console.log(json ? JSON.stringify(report, null, 2) : formatAuditReport(report));
  if (!report.ok) process.exitCode = 1;
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main(process.argv.slice(2)).catch((error) => {
    console.error("Access audit failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
