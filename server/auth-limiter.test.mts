import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createLoginLimiter,
  hasProxyHeaders,
  isDirectLocalRequest,
  isLoopbackAddress,
  isLoopbackHostHeader,
  isTrustedLocalRequest,
  trustLocalEnabled,
} from "./auth-limiter.mts";
import { auditAccess, formatAuditReport, parseEnvFile } from "../scripts/check-access.mts";

function fakeReq({
  remoteAddress = "127.0.0.1",
  headers = {},
}: {
  remoteAddress?: string;
  headers?: Record<string, string | undefined>;
} = {}): Pick<IncomingMessage, "headers" | "socket"> {
  return {
    headers,
    socket: { remoteAddress } as IncomingMessage["socket"],
  };
}

test("createLoginLimiter applies capped exponential slowdown (0,0,0,500ms,1s,2s,4s,8s,15s) instead of hard 15m lockouts", () => {
  let clock = 10_000;
  const limiter = createLoginLimiter({ now: () => clock });

  const expected = [0, 0, 0, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000];
  for (let i = 0; i < expected.length; i++) {
    const result = limiter.recordFailure("client-a");
    assert.equal(result.failures, i + 1);
    assert.equal(result.delayMs, expected[i], `failure #${i + 1} delay`);
    if (expected[i] === 0) {
      assert.equal(limiter.check("client-a").allowed, true);
    } else {
      const blocked = limiter.check("client-a");
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.retryAfterMs, expected[i]);
      // Advancing by the capped delay immediately allows retrying — never a 15-minute lockout.
      clock += expected[i];
      assert.equal(limiter.check("client-a").allowed, true);
    }
  }

  // Another client key is completely unaffected.
  assert.equal(limiter.check("client-b").allowed, true);
  assert.equal(limiter.check("client-b").failures, 0);

  // Success resets backoff immediately.
  limiter.recordSuccess("client-a");
  assert.deepEqual(limiter.check("client-a"), {
    allowed: true,
    retryAfterMs: 0,
    retryAfterSeconds: 0,
    failures: 0,
    nextAllowedAt: 0,
  });
});

test("createLoginLimiter decays stale entries, bounds maxKeys, and supports waitIfNeeded", async () => {
  let clock = 50_000;
  const sleeps: number[] = [];
  const limiter = createLoginLimiter({
    now: () => clock,
    decayMs: 60_000,
    maxKeys: 2,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });

  // Reach 500ms backoff on key-1.
  for (let i = 0; i < 4; i++) limiter.recordFailure("key-1");
  assert.equal(await limiter.waitIfNeeded("key-1"), 500);
  assert.deepEqual(sleeps, [500]);
  assert.equal(limiter.check("key-1").allowed, true);

  // Inactivity past decayMs resets failure counter.
  clock += 60_000;
  assert.equal(limiter.check("key-1").failures, 0);

  // Bounded maxKeys evicts oldest key.
  limiter.recordFailure("k1");
  limiter.recordFailure("k2");
  limiter.recordFailure("k3");
  assert.equal(limiter.size(), 2);
  assert.equal(limiter.inspect("k1").failures, 0);
  assert.equal(limiter.inspect("k2").failures, 1);
  assert.equal(limiter.inspect("k3").failures, 1);
});

test("THREEBOT_TRUST_LOCAL policy only trusts direct unproxied loopback requests when explicitly enabled", () => {
  assert.equal(trustLocalEnabled({}), false);
  assert.equal(trustLocalEnabled({ THREEBOT_TRUST_LOCAL: "0" }), false);
  assert.equal(trustLocalEnabled({ THREEBOT_TRUST_LOCAL: "false" }), false);
  assert.equal(trustLocalEnabled({ THREEBOT_TRUST_LOCAL: "1" }), true);
  assert.equal(trustLocalEnabled({ THREEBOT_TRUST_LOCAL: "TRUE" }), true);

  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("192.168.1.10"), false);

  assert.equal(isLoopbackHostHeader("127.0.0.1:3780"), true);
  assert.equal(isLoopbackHostHeader("localhost:3780"), true);
  assert.equal(isLoopbackHostHeader("[::1]:3780"), true);
  assert.equal(isLoopbackHostHeader("evil.example:3780"), false);

  const direct = fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:3780" } });
  assert.equal(isDirectLocalRequest(direct), true);
  assert.equal(isTrustedLocalRequest(direct, { env: {} }), false);
  assert.equal(isTrustedLocalRequest(direct, { env: { THREEBOT_TRUST_LOCAL: "1" } }), true);

  // Proxied requests from 127.0.0.1 (cloudflared, tailscale serve, nginx) must NEVER be trusted.
  for (const header of [
    { "x-forwarded-for": "203.0.113.5" },
    { "cf-ray": "abc123" },
    { "cf-connecting-ip": "203.0.113.5" },
    { "cf-access-jwt-assertion": "eyJ.eyJ.sig" },
    { "tailscale-user-login": "user@example.com" },
    { forwarded: "for=203.0.113.5" },
  ]) {
    const proxied = fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "localhost:3780", ...header } });
    assert.equal(hasProxyHeaders(proxied.headers), true);
    assert.equal(isTrustedLocalRequest(proxied, { trustLocal: true }), false);
  }

  // DNS rebinding Host header rejected.
  const rebound = fakeReq({ remoteAddress: "127.0.0.1", headers: { host: "attacker.test:3780" } });
  assert.equal(isTrustedLocalRequest(rebound, { trustLocal: true }), false);

  // Remote peer rejected.
  const remote = fakeReq({ remoteAddress: "10.0.0.5", headers: { host: "127.0.0.1:3780" } });
  assert.equal(isTrustedLocalRequest(remote, { trustLocal: true }), false);
});

test("scripts/check-access.mts detects critical exposure and file permission failures", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-audit-"));
  const botsRoot = path.join(dir, "bots");
  const appDir = path.join(botsRoot, ".botapp");
  try {
    await mkdir(appDir, { recursive: true });
    const vaultKey = path.join(dir, ".vault-key");
    const mcpToken = path.join(dir, ".bot-mcp-token");
    await writeFile(vaultKey, "0123456789abcdef0123456789abcdef", { mode: 0o600 });
    await writeFile(mcpToken, "mcp-token-secret-value\n", { mode: 0o600 });

    // 1. Clean loopback + password + private POSIX perms => ok=true (0 fails).
    const clean = await auditAccess({
      home: dir,
      envFile: null,
      platform: "linux",
      env: {
        HOST: "127.0.0.1",
        BOT_PASSWORD: "a-strong-passphrase",
        THREEBOT_HOME: dir,
      },
      lstatImpl: async (filePath) => {
        if (filePath === path.resolve(vaultKey) || filePath === path.resolve(mcpToken)) {
          return { mode: 0o100600, isSymbolicLink: () => false, isFile: () => true };
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    assert.equal(clean.ok, true);
    assert.equal(clean.summary.fail, 0);
    assert.match(formatAuditReport(clean), /\[PASS\] bind-host:/);

    // 2. Non-loopback bind without auth + partial CF Access + world-readable vault key + tailnet without users => fails!
    const broken = await auditAccess({
      home: dir,
      envFile: null,
      platform: "linux",
      env: {
        HOST: "0.0.0.0",
        THREEBOT_HOME: dir,
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        TAILNET_PORT: "3781",
        THREEBOT_TRUST_LOCAL: "1",
      },
      lstatImpl: async (filePath) => {
        if (filePath === path.resolve(vaultKey)) {
          return { mode: 0o100644, isSymbolicLink: () => false, isFile: () => true };
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    assert.equal(broken.ok, false);
    const failedIds = new Set(broken.checks.filter((c) => c.level === "fail").map((c) => c.id));
    assert.ok(failedIds.has("bind-host"));
    assert.ok(failedIds.has("cf-access"));
    assert.ok(failedIds.has("tailnet-users"));
    assert.ok(failedIds.has("file-perm:vault-key"));
    const warnIds = new Set(broken.checks.filter((c) => c.level === "warn").map((c) => c.id));
    assert.ok(warnIds.has("trust-local"));

    // 3. CLI execution exits non-zero on critical misconfiguration and 0 when clean.
    const envPath = path.join(dir, ".env");
    await writeFile(envPath, "HOST=0.0.0.0\n", { mode: 0o600 });
    const scriptPath = fileURLToPath(new URL("../scripts/check-access.mts", import.meta.url));
    const failRun = spawnSync(process.execPath, [scriptPath, "--home", dir, "--env-file", envPath], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    assert.equal(failRun.status, 1, `expected exit 1 on 0.0.0.0 without auth; stdout=${failRun.stdout}`);
    assert.match(failRun.stdout, /\[FAIL\] bind-host:/);

    await writeFile(envPath, 'HOST=127.0.0.1\nBOT_PASSWORD="strong-test-password"\n', { mode: 0o600 });
    const passRun = spawnSync(process.execPath, [scriptPath, "--home", dir, "--env-file", envPath, "--json"], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    assert.equal(passRun.status, 0, `expected exit 0 on secure config; stdout=${passRun.stdout} stderr=${passRun.stderr}`);
    assert.equal(JSON.parse(passRun.stdout).ok, true);

    assert.deepEqual(parseEnvFile('# comment\nexport FOO="bar"\nBAZ=qux\n'), { FOO: "bar", BAZ: "qux" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
