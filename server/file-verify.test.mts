import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isPathWithinRoot, verifyWorkspaceFile, verifyWorkspaceFiles } from "./file-verify.mts";

async function withWorkspace(fn: (ctx: { root: string; workspace: string; outside: string }) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "file-verify-test-"));
  const workspace = path.join(root, "bot-workspace");
  const outside = path.join(root, "outside-secret");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  try {
    await fn({ root, workspace, outside });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("isPathWithinRoot guards containment including sibling prefix attacks and case differences", () => {
  assert.equal(isPathWithinRoot("/tmp/ws", "/tmp/ws/a/b.md"), true);
  assert.equal(isPathWithinRoot("/tmp/ws", "/tmp/ws"), false);
  assert.equal(isPathWithinRoot("/tmp/ws", "/tmp/ws-evil/a.md"), false);
  assert.equal(isPathWithinRoot("/tmp/ws", "/tmp/other.md"), false);

  assert.equal(isPathWithinRoot("C:\\Bots\\alpha", "c:\\bots\\ALPHA\\notes\\out.txt"), true);
  assert.equal(isPathWithinRoot("C:\\Bots\\alpha", "C:\\Bots\\alpha-2\\out.txt"), false);
  assert.equal(isPathWithinRoot("C:\\Bots\\alpha", "D:\\Bots\\alpha\\out.txt"), false);
});

test("verifyWorkspaceFiles verifies existing files, reports missing files and directories, and deduplicates", async () => {
  await withWorkspace(async ({ workspace }) => {
    await mkdir(path.join(workspace, "reports"), { recursive: true });
    await writeFile(path.join(workspace, "reports", "q3.md"), "hello world", "utf8");
    await writeFile(path.join(workspace, "empty.txt"), "", "utf8");

    const results = await verifyWorkspaceFiles(workspace, [
      "./reports/q3.md",
      "reports/q3.md",
      "empty.txt",
      "reports/missing.md",
      "reports",
      path.join(workspace, "reports", "q3.md"),
    ]);

    assert.deepEqual(results, [
      { path: "reports/q3.md", exists: true, size: 11 },
      { path: "empty.txt", exists: true, size: 0 },
      { path: "reports/missing.md", exists: false, size: 0 },
      { path: "reports", exists: false, size: 0 },
    ]);
  });
});

test("verifyWorkspaceFiles blocks path traversal, absolute outside paths, and control bytes", async () => {
  await withWorkspace(async ({ workspace, outside }) => {
    const secretFile = path.join(outside, "secret.txt");
    await writeFile(secretFile, "top-secret-contents", "utf8");

    const results = await verifyWorkspaceFiles(workspace, [
      "../outside-secret/secret.txt",
      secretFile,
      "valid\0evil.txt",
      ".",
    ]);

    assert.equal(results.length, 4);
    for (const result of results) {
      assert.equal(result.exists, false, `rejected path must not report exists=true: ${result.path}`);
      assert.equal(result.size, 0);
    }
  });
});

test("verifyWorkspaceFiles blocks symlink escapes out of workspace while allowing internal symlinks", async () => {
  await withWorkspace(async ({ workspace, outside }) => {
    await writeFile(path.join(outside, "credentials.env"), "TOKEN=secret", "utf8");
    await mkdir(path.join(workspace, "real-dir"), { recursive: true });
    await writeFile(path.join(workspace, "real-dir", "summary.md"), "internal-ok", "utf8");

    // Directory symlink / junction pointing outside workspace works on both POSIX and Windows without admin privileges.
    const escapedDirLink = path.join(workspace, "linked-outside");
    await symlink(outside, escapedDirLink, process.platform === "win32" ? "junction" : "dir");

    // Internal directory symlink / junction pointing inside workspace is allowed.
    const internalDirLink = path.join(workspace, "alias-dir");
    await symlink(path.join(workspace, "real-dir"), internalDirLink, process.platform === "win32" ? "junction" : "dir");

    const escapeRes = await verifyWorkspaceFile(workspace, "linked-outside/credentials.env");
    assert.deepEqual(escapeRes, { path: "linked-outside/credentials.env", exists: false, size: 0 });

    const internalRes = await verifyWorkspaceFile(workspace, "alias-dir/summary.md");
    assert.deepEqual(internalRes, { path: "alias-dir/summary.md", exists: true, size: 11 });

    // Also test direct file symlink escape where the OS permits file symlinks.
    const fileLink = path.join(workspace, "steal.env");
    let createdFileSymlink = false;
    try {
      await symlink(path.join(outside, "credentials.env"), fileLink, "file");
      createdFileSymlink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    if (createdFileSymlink) {
      assert.deepEqual(
        await verifyWorkspaceFile(workspace, "steal.env"),
        { path: "steal.env", exists: false, size: 0 },
      );
    }
  });
});

test("verifyWorkspaceFiles handles missing workspace root and respects maxPaths", async () => {
  const missingWs = path.join(tmpdir(), `nonexistent-threebot-ws-${Date.now()}`);
  const results = await verifyWorkspaceFiles(missingWs, ["a.txt", "b.txt", "c.txt"], { maxPaths: 2 });
  assert.deepEqual(results, [
    { path: "a.txt", exists: false, size: 0 },
    { path: "b.txt", exists: false, size: 0 },
  ]);
});
