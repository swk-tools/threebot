import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  activate,
  channelFor,
  compareVersions,
  createUpdateChecker,
  expectedSum,
  findRelease,
  installRelease,
  installedRuntime,
  isNightlyVersion,
  normalizeReleaseChannel,
  parseNightlyVersion,
  parseReleaseChannel,
  prune,
  readLink,
  rollback,
  runtimePaths,
  startUpdateChecks,
  type FetchBytes,
  type FetchJson,
  type ReleaseChannel,
} from "./release.mts";

// A Buffer stands in for the ArrayBuffer a real response gives: download() copies either with Buffer.from.
const json = (value: unknown) => ({ ok: true, status: 200, json: async () => value, arrayBuffer: async () => Buffer.from(JSON.stringify(value)) as unknown as ArrayBuffer });
const release = (tag: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: `notes ${tag}`, html_url: `https://example.test/${tag}`, assets: [
  { name: `threebot-${tag.slice(1)}.tar.gz`, browser_download_url: `https://dl.test/${tag}/threebot-${tag.slice(1)}.tar.gz` },
  { name: "SHA256SUMS", browser_download_url: `https://dl.test/${tag}/SHA256SUMS` },
], ...extra });

test("versions compare by number, and a preview comes before its release", () => {
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareVersions("v1.2.3", "1.2.3") === 0);
  assert.ok(compareVersions("1.0.0-preview.2", "1.0.0") < 0);
  assert.ok(compareVersions("1.0.0-preview.10", "1.0.0-preview.9") > 0);
  assert.throws(() => compareVersions("latest", "1.0.0"));
});

test("the newest stable release is picked, previews only on the preview channel", async () => {
  const list = [release("v0.2.0-preview.1", { prerelease: true }), release("v0.1.10"), release("v0.1.9"), release("v0.3.0", { draft: true })];
  const fetchImpl = async () => json(list);
  assert.equal((await findRelease({ fetchImpl, env: {} }))!.version, "0.1.10");
  assert.equal((await findRelease({ fetchImpl, env: {}, channel: "preview" }))!.version, "0.2.0-preview.1");
  const exact = await findRelease({ fetchImpl, env: {}, version: "v0.1.9" });
  assert.equal(exact!.archive, "https://dl.test/v0.1.9/threebot-0.1.9.tar.gz");
  assert.equal(await findRelease({ fetchImpl, env: {}, version: "9.9.9" }), null);
  const mirrored = await findRelease({ fetchImpl, env: { THREEBOT_RELEASE_BASE_URL: "http://mirror.test/" } });
  assert.equal(mirrored!.sums, "http://mirror.test/v0.1.10/SHA256SUMS");
});

test("SHA256SUMS lines are read in both text and binary form", () => {
  const sums = "aa".repeat(32) + "  threebot-1.0.0.tar.gz\n" + "bb".repeat(32) + " *other.tar.gz\n";
  assert.equal(expectedSum(sums, "threebot-1.0.0.tar.gz"), "aa".repeat(32));
  assert.equal(expectedSum(sums, "other.tar.gz"), "bb".repeat(32));
  assert.equal(expectedSum(sums, "missing.tar.gz"), null);
});

function fakeArchive(version: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-pack-"));
  const root = path.join(dir, `threebot-${version}`);
  mkdirSync(path.join(root, "server"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "threebot", version }));
  writeFileSync(path.join(root, "server", "package.json"), JSON.stringify({ name: "bot-gateway", version }));
  const file = path.join(dir, "a.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", file, "-C", dir, `threebot-${version}`], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status, 0);
  return readFileSync(file);
}
const serveFiles = (files: Record<string, Buffer>): FetchBytes => async (url) => {
  const body = files[url];
  return body ? { ok: true, status: 200, arrayBuffer: async () => body as unknown as ArrayBuffer } : { ok: false, status: 404 };
};

test("a release installs only when its checksum matches, then activates, rolls back and prunes", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-home-"));
  const make = (version: string, tamper = false) => {
    const archive = fakeArchive(version);
    const sum = createHash("sha256").update(archive).digest("hex");
    return { release: { version, archive: `https://dl.test/${version}.tgz`, sums: `https://dl.test/${version}.sums` }, files: { [`https://dl.test/${version}.tgz`]: tamper ? Buffer.concat([archive, Buffer.from("x")]) : archive, [`https://dl.test/${version}.sums`]: Buffer.from(`${sum}  threebot-${version}.tar.gz\n`) } };
  };
  // A no-op stand-in for npm: installRelease runs `npm ci`, which we don't need here.
  const npm = path.join(tmpdir(), `noop-npm-${process.pid}${process.platform === "win32" ? ".cmd" : ""}`);
  writeFileSync(npm, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(npm, 0o755);

  const bad = make("1.0.1", true);
  await assert.rejects(installRelease(bad.release, { home, fetchImpl: serveFiles(bad.files), npm }), /Checksum mismatch/);
  assert.equal(existsSync(path.join(runtimePaths(home).versions, "1.0.1")), false, "nothing is left behind");

  const paths = runtimePaths(home);
  const dirs: Record<string, string> = {};
  for (const version of ["1.0.0", "1.0.2", "1.0.3"]) {
    const ok = make(version);
    dirs[version] = await installRelease(ok.release, { home, fetchImpl: serveFiles(ok.files), npm });
    assert.ok(existsSync(path.join(dirs[version], ".install-complete")));
  }
  await activate(dirs["1.0.0"], home);
  await activate(dirs["1.0.2"], home);
  await activate(dirs["1.0.3"], home);
  assert.equal(await readLink(paths.current), dirs["1.0.3"]);
  assert.equal(await readLink(paths.previous), dirs["1.0.2"]);
  assert.deepEqual(await prune(home), ["1.0.0"]);
  assert.equal(await rollback(home), dirs["1.0.2"]);
  assert.equal(await readLink(paths.current), dirs["1.0.2"]);
  await assert.rejects(rollback(home), /no earlier version/);
});

test("an installed copy is recognised through linked folders such as /tmp on macOS", () => {
  const real = realpathSync(mkdtempSync(path.join(tmpdir(), "tb-real-")));
  mkdirSync(path.join(real, "runtime", "versions", "1.0.0"), { recursive: true });
  const linked = path.join(mkdtempSync(path.join(tmpdir(), "tb-link-")), "home");
  symlinkSync(real, linked, process.platform === "win32" ? "junction" : undefined);
  assert.equal(installedRuntime(path.join(real, "runtime", "versions", "1.0.0"), linked), true);
  assert.equal(installedRuntime(path.join(real, "elsewhere"), linked), false);
});

test("the update check caches its answer and reports a failure instead of throwing", async () => {
  let calls = 0;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", fetchImpl: async () => { calls++; return json([release("v0.2.0")]); } });
  assert.equal((await check()).updateAvailable, true);
  await check();
  assert.equal(calls, 1);
  await check({ force: true });
  assert.equal(calls, 2);
  const broken = createUpdateChecker({ env: {}, fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.match((await broken()).error!, /503/);
});

test("the stored answer serves every tab until a check is due, and failures back off keeping the last answer", async () => {
  let t = 0, calls = 0, fail = false;
  const minute = 60 * 1000;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", now: () => t, fetchImpl: async () => { calls++; return fail ? { ok: false, status: 403 } : json([release("v0.1.2")]); } });
  await Promise.all([check(), check(), check()]);
  assert.equal(calls, 1);
  for (t = 0; t < 60 * minute; t += minute) await check();
  assert.equal(calls, 4); // one call each 15 minutes over the hour
  t = 60 * minute; fail = true;
  const failed = await check();
  assert.deepEqual([failed.updateAvailable, failed.latest?.version, failed.checkedAt], [true, "0.1.2", new Date(t).toISOString()]);
  assert.match(failed.error!, /403/);
  t += 14 * minute; await check(); assert.equal(calls, 5); // waits the full period after the first failure
  t += minute; await check(); assert.equal(calls, 6);
  t += 29 * minute; await check(); assert.equal(calls, 6); // then twice as long
  t += minute; fail = false; assert.equal((await check()).error, null);
  assert.equal(calls, 7);
});

test("background checks look straight away, then on every tick until stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let looks = 0;
  const stop = startUpdateChecks(async () => { looks++; }, { everyMs: 1000 });
  assert.equal(looks, 1);
  t.mock.timers.tick(3000);
  assert.equal(looks, 4);
  stop();
  t.mock.timers.tick(3000);
  assert.equal(looks, 4);
});

test("a preview install is offered newer previews, a stable install only stable releases", async () => {
  const list = async () => json([release("v0.2.0-preview.2", { prerelease: true }), release("v0.1.9")]);
  const preview = await createUpdateChecker({ env: {}, version: "0.2.0-preview.1", fetchImpl: list })();
  assert.deepEqual([preview.updateAvailable, preview.latest?.version], [true, "0.2.0-preview.2"]);
  const stable = await createUpdateChecker({ env: {}, version: "0.1.9", fetchImpl: list })();
  assert.deepEqual([stable.updateAvailable, stable.latest?.version], [false, "0.1.9"]);
});

test("the update check also carries the running release's notes, whole, for what changed after an update", async () => {
  const long = "x".repeat(20_000);
  const list = async () => json([release("v0.1.7", { body: `notes v0.1.7 ${long}` }), release("v0.1.6", { assets: [] })]);
  const status = await createUpdateChecker({ env: {}, version: "0.1.6", fetchImpl: list })();
  assert.equal(status.latest?.version, "0.1.7");
  assert.equal(status.latest?.notes.length, `notes v0.1.7 ${long}`.length, "a full changelog isn't cut at 4,000 characters");
  // The running release needs no download assets to show its notes.
  assert.deepEqual(status.current, { version: "0.1.6", url: "https://example.test/v0.1.6", notes: "notes v0.1.6", publishedAt: null });
  const dev = await createUpdateChecker({ env: {}, version: "0.1.8", fetchImpl: list })();
  assert.equal(dev.current, null);
});

test("createUpdateChecker passes ETag and reuses cache on HTTP 304 Not Modified", async () => {
  let calls = 0;
  let receivedHeaders: Record<string, string> | undefined;
  const mockFetch: FetchJson = async (_url, init) => {
    calls++;
    receivedHeaders = (init?.headers as Record<string, string>) || {};
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: { etag: '"v1-etag"' },
        json: async () => [release("v0.2.0")],
      };
    }
    if (receivedHeaders["if-none-match"] === '"v1-etag"') {
      return {
        ok: false,
        status: 304,
        headers: { etag: '"v1-etag"' },
      } as any;
    }
    return {
      ok: true,
      status: 200,
      headers: { etag: '"v2-etag"' },
      json: async () => [release("v0.3.0")],
    };
  };

  let t = 0;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", fetchImpl: mockFetch, now: () => t });
  const first = await check();
  assert.equal(first.updateAvailable, true);
  assert.equal(first.latest?.version, "0.2.0");
  assert.equal(calls, 1);
  assert.equal(receivedHeaders!["if-none-match"], undefined);

  t = 16 * 60 * 1000; // the next scheduled check
  const second = await check();
  assert.equal(second.updateAvailable, true);
  assert.equal(second.latest?.version, "0.2.0");
  assert.equal(second.error, null);
  assert.equal(calls, 2);
  assert.equal(receivedHeaders!["if-none-match"], '"v1-etag"');

  // "Check now" bypasses the cache: no If-None-Match, so GitHub sends the whole, newer list.
  const forced = await check({ force: true });
  assert.equal(calls, 3);
  assert.equal(receivedHeaders!["if-none-match"], undefined);
  assert.equal(forced.latest?.version, "0.3.0");
});

test("createUpdateChecker reports rate limit reset time on HTTP 403 with x-ratelimit-reset", async () => {
  const resetEpoch = Math.floor(Date.now() / 1000) + 3600;
  const mockFetch: FetchJson = async () => ({
    ok: false,
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) },
  });
  const check = createUpdateChecker({ env: {}, fetchImpl: mockFetch });
  const status = await check();
  assert.match(status.error!, /rate limit exceeded/i);
  assert.match(status.error!, /resets at/i);

  // A 403 with requests left is some other refusal, not the rate limit.
  const forbidden = await createUpdateChecker({ env: {}, fetchImpl: async () => ({ ok: false, status: 403, headers: { "x-ratelimit-remaining": "42" } }) })();
  assert.equal(forbidden.error, "Couldn't list releases (HTTP 403)");
});

test("createUpdateChecker applies jitter within the jitterRatio bounds", async () => {
  let t = 0;
  const minute = 60 * 1000;
  let minCalls = 0;
  const minCheck = createUpdateChecker({
    env: {}, version: "0.1.0", now: () => t,
    ttlMs: 15 * minute, jitterRatio: 0.15, random: () => 0,
    fetchImpl: async () => { minCalls++; return json([release("v0.1.2")]); },
  });
  await minCheck();
  t = 764 * 1000;
  await minCheck();
  assert.equal(minCalls, 1);
  t = 766 * 1000;
  await minCheck();
  assert.equal(minCalls, 2);

  let maxCalls = 0;
  t = 0;
  const maxCheck = createUpdateChecker({
    env: {}, version: "0.1.0", now: () => t,
    ttlMs: 15 * minute, jitterRatio: 0.15, random: () => 1,
    fetchImpl: async () => { maxCalls++; return json([release("v0.1.2")]); },
  });
  await maxCheck();
  t = 1034 * 1000;
  await maxCheck();
  assert.equal(maxCalls, 1);
  t = 1036 * 1000;
  await maxCheck();
  assert.equal(maxCalls, 2);
});

test("a forced check waits out a background conditional check instead of taking its 304", async () => {
  const sent: (string | undefined)[] = [];
  let release304: () => void = () => {};
  const mockFetch: FetchJson = async (_url, init) => {
    const conditional = (init?.headers as Record<string, string>)["if-none-match"];
    sent.push(conditional);
    if (sent.length === 1) return { ok: true, status: 200, headers: { etag: '"v1"' }, json: async () => [release("v0.2.0")] };
    if (conditional) {
      await new Promise<void>((resolve) => { release304 = resolve; });
      return { ok: false, status: 304, headers: {} };
    }
    return { ok: true, status: 200, headers: { etag: '"v2"' }, json: async () => [release("v0.3.0")] };
  };
  let t = 0;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", fetchImpl: mockFetch, now: () => t });
  await check();
  t = 16 * 60 * 1000;
  const background = check();
  const forced = check({ force: true });
  const forcedToo = check({ force: true });
  await new Promise((resolve) => setImmediate(resolve));
  release304();
  assert.equal((await background).latest?.version, "0.2.0");
  assert.equal((await forced).latest?.version, "0.3.0");
  assert.equal(await forcedToo, await forced);
  assert.deepEqual(sent, [undefined, '"v1"', undefined]);
});

test("release channel normalization maps legacy preview to nightly and validates explicit inputs", () => {
  assert.equal(normalizeReleaseChannel("stable"), "stable");
  assert.equal(normalizeReleaseChannel("nightly"), "nightly");
  assert.equal(normalizeReleaseChannel("preview"), "nightly");
  assert.equal(normalizeReleaseChannel("  PREVIEW "), "nightly");
  assert.equal(normalizeReleaseChannel(undefined), "stable");
  assert.equal(normalizeReleaseChannel("unknown", "nightly"), "nightly");

  assert.equal(parseReleaseChannel("stable"), "stable");
  assert.equal(parseReleaseChannel("nightly"), "nightly");
  assert.equal(parseReleaseChannel("preview"), "nightly");
  assert.throws(() => parseReleaseChannel("canary"), /Unknown release channel/);
  assert.throws(() => parseReleaseChannel(undefined), /Unknown release channel/);

  assert.equal(channelFor("0.1.40"), "stable");
  assert.equal(channelFor("0.1.41-nightly.20261210.42"), "nightly");
  assert.equal(channelFor("0.2.0-preview.1"), "nightly");
  assert.equal(isNightlyVersion("v0.1.41-nightly.20261210.42"), true);
  assert.equal(isNightlyVersion("0.2.0-preview.1"), false);
  assert.equal(isNightlyVersion("0.1.40"), false);
  assert.deepEqual(parseNightlyVersion("v0.2.0-nightly.20261210.7"), {
    baseVersion: "0.2.0",
    date: "20261210",
    runNumber: 7,
  });
});

test("nightly semver comparison handles dates, numeric run numbers, and stable precedence", () => {
  assert.ok(compareVersions("0.2.0-nightly.20261210.10", "0.2.0-nightly.20261210.2") > 0);
  assert.ok(compareVersions("0.2.0-nightly.20261211.1", "0.2.0-nightly.20261210.99") > 0);
  assert.ok(compareVersions("0.2.0-nightly.20261210.1", "0.2.0") < 0);
  assert.ok(compareVersions("0.2.0-nightly.20261210.1", "0.1.40") > 0);
  assert.ok(compareVersions("0.1.41-nightly.20261210.1", "0.1.40") > 0);
  assert.ok(compareVersions("0.2.0", "0.1.41-nightly.20261210.99") > 0);
  assert.equal(compareVersions("v0.2.0-nightly.20261210.5", "0.2.0-nightly.20261210.5"), 0);
  assert.throws(() => compareVersions("0.2.0-", "0.2.0"));
  assert.throws(() => compareVersions("0.2.0-nightly..1", "0.2.0"));
});

test("findRelease discovers nightly releases, honors channel boundaries, and skips incomplete uploads", async () => {
  const list = [
    // Incomplete nightly (missing SHA256SUMS) must be skipped instead of breaking discovery.
    release("v0.1.41-nightly.20261210.12", { prerelease: true, assets: [{ name: "threebot-0.1.41-nightly.20261210.12.tar.gz", browser_download_url: "https://dl.test/incomplete.tar.gz" }] }),
    release("v0.1.41-nightly.20261210.10", { prerelease: true }),
    release("v0.1.41-nightly.20261210.2", { prerelease: true }),
    // Even if a nightly tag accidentally omits prerelease=true on GitHub, stable must never select it.
    release("v0.1.41-nightly.20261209.99", { prerelease: false }),
    release("v0.1.40"),
    release("v0.1.39"),
  ];
  const fetchImpl = async () => json(list);

  const stable = await findRelease({ fetchImpl, env: {}, channel: "stable" });
  assert.equal(stable!.version, "0.1.40");
  assert.equal(stable!.channel, "stable");
  assert.equal(stable!.prerelease, false);

  const nightly = await findRelease({ fetchImpl, env: {}, channel: "nightly" });
  assert.equal(nightly!.version, "0.1.41-nightly.20261210.10");
  assert.equal(nightly!.channel, "nightly");
  assert.equal(nightly!.prerelease, true);

  const legacyPreview = await findRelease({ fetchImpl, env: {}, channel: "preview" });
  assert.equal(legacyPreview!.version, "0.1.41-nightly.20261210.10");
  assert.equal(legacyPreview!.channel, "nightly");

  // Once stable 0.2.0 ships, nightly follows it until 0.2.1-nightly.* arrives.
  const withStable020 = async () => json([
    release("v0.2.0"),
    release("v0.2.0-nightly.20261210.10", { prerelease: true }),
  ]);
  assert.equal((await findRelease({ fetchImpl: withStable020, env: {}, channel: "nightly" }))!.version, "0.2.0");
});

test("createUpdateChecker tracks nightly channel, supports legacy preview, and switches back to stable", async () => {
  const list = async () => json([
    release("v0.1.41-nightly.20261210.10", { prerelease: true }),
    release("v0.1.41-nightly.20261210.2", { prerelease: true }),
    release("v0.1.40"),
  ]);

  const onNightly = await createUpdateChecker({ env: {}, version: "0.1.41-nightly.20261210.2", fetchImpl: list })();
  assert.equal(onNightly.channel, "nightly");
  assert.equal(onNightly.updateAvailable, true);
  assert.equal(onNightly.latest?.version, "0.1.41-nightly.20261210.10");

  // Dynamic channel switch from stable -> nightly -> stable invalidates cache cleanly.
  let activeChannel: ReleaseChannel = "stable";
  const checker = createUpdateChecker({ env: {}, version: "0.1.40", channel: () => activeChannel, fetchImpl: list });
  const initial = await checker();
  assert.equal(initial.channel, "stable");
  assert.equal(initial.updateAvailable, false);
  assert.equal(initial.latest?.version, "0.1.40");

  activeChannel = "nightly";
  const switchedToNightly = await checker();
  assert.equal(switchedToNightly.channel, "nightly");
  assert.equal(switchedToNightly.updateAvailable, true);
  assert.equal(switchedToNightly.latest?.version, "0.1.41-nightly.20261210.10");

  // Switching a nightly install back to stable marks the latest stable release as available.
  const backToStable = await createUpdateChecker({ env: {}, version: "0.1.41-nightly.20261210.10", channel: "stable", fetchImpl: list })();
  assert.equal(backToStable.channel, "stable");
  assert.equal(backToStable.updateAvailable, true);
  assert.equal(backToStable.latest?.version, "0.1.40");
});

test("nightly releases verify SHA-256 checksums and preserve rollback to the previous stable version", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-nightly-"));
  const make = (version: string, tamper = false) => {
    const archive = fakeArchive(version);
    const sum = createHash("sha256").update(archive).digest("hex");
    return {
      release: { version, archive: `https://dl.test/${version}.tgz`, sums: `https://dl.test/${version}.sums` },
      files: {
        [`https://dl.test/${version}.tgz`]: tamper ? Buffer.concat([archive, Buffer.from("!")]) : archive,
        [`https://dl.test/${version}.sums`]: Buffer.from(`${sum}  threebot-${version}.tar.gz\n`),
      },
    };
  };
  const npm = path.join(tmpdir(), `noop-npm-nightly-${process.pid}${process.platform === "win32" ? ".cmd" : ""}`);
  writeFileSync(npm, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(npm, 0o755);

  const stablePkg = make("0.1.40");
  const stableDir = await installRelease(stablePkg.release, { home, fetchImpl: serveFiles(stablePkg.files), npm });
  await activate(stableDir, home);

  const tamperedNightly = make("0.1.41-nightly.20261210.7", true);
  await assert.rejects(
    installRelease(tamperedNightly.release, { home, fetchImpl: serveFiles(tamperedNightly.files), npm }),
    /Checksum mismatch/,
  );
  assert.equal(existsSync(path.join(runtimePaths(home).versions, "0.1.41-nightly.20261210.7")), false);

  const goodNightly = make("0.1.41-nightly.20261210.7");
  const nightlyDir = await installRelease(goodNightly.release, { home, fetchImpl: serveFiles(goodNightly.files), npm });
  await activate(nightlyDir, home);
  assert.equal(await readLink(runtimePaths(home).current), nightlyDir);
  assert.equal(await readLink(runtimePaths(home).previous), stableDir);

  // Simulated startup failure rolls back to stable 0.1.40.
  assert.equal(await rollback(home), stableDir);
  assert.equal(await readLink(runtimePaths(home).current), stableDir);
});
