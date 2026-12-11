import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BOT_DOCS_INSTRUCTIONS_SNIPPET,
  DOCS_MCP_TOOLS,
  createDocsExtraTools,
  createDocsTools,
  docsBotInstructionsSection,
} from "./docs-mcp.mts";
import { assertValidDocSlug, createDocsRegistry, isValidDocSlug } from "./docs-registry.mts";
import { createDocsRoutes } from "./routes/docs.mts";
import { createBotTools } from "./vault-mcp.mts";
import { checkDocsSync, syncDocs } from "../scripts/sync-docs.mts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

const TRAVERSAL_SLUGS = [
  "../package.json",
  "..\\package.json",
  "%2e%2e",
  "%2e%2e%2fpackage.json",
  "..%2fpackage.json",
  "mobile-ios/../../etc/passwd",
  "designs/mac-app",
  "mobile-ios.md",
  "MOBILE-IOS",
  "-leading-hyphen",
  "has space",
  "null\u0000byte",
  "",
];

async function httpFixture(t: TestContext, routes = createDocsRoutes()) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await routes.handle(req, res, url);
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unhandled" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, port };
}

/** Raw TCP HTTP request so Node's fetch/URL cannot normalize `../` before hitting the route handler. */
async function rawHttpRequest(port: number, method: string, rawPath: string, headers: Record<string, string> = {}) {
  return await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: rawPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("docs registry lists, searches, and reads canonical v0.2 docs offline", async () => {
  const registry = createDocsRegistry();
  const list = await registry.list();
  const slugs = new Set(list.map((doc) => doc.slug));

  for (const required of [
    "mobile-ios",
    "mobile-android",
    "troubleshooting",
    "routines",
    "themes",
    "catalog-templates",
    "self-hosting",
    "mcp",
    "harnesses",
    "architecture",
    "cloudflare-access",
    "sandbox",
    "migrate-from-hermes",
  ]) {
    assert.ok(slugs.has(required), `expected canonical doc "${required}" to be indexed`);
  }

  // Internal design memos under docs/designs/ are excluded from the public/agent docs registry.
  assert.equal(slugs.has("mac-app"), false);
  assert.equal(slugs.has("bot-usage"), false);

  const ios = await registry.read("mobile-ios");
  assert.ok(ios);
  assert.equal(ios.slug, "mobile-ios");
  assert.equal(ios.title, "Mobile Setup — iOS");
  assert.equal(ios.category, "Mobile");
  assert.ok(ios.summary.length > 20);
  assert.ok(ios.headings.length >= 4);
  assert.match(ios.content, /Add to Home Screen/u);
  assert.match(ios.content, /16\.4/u);
  assert.match(ios.content, /PKCE/u);

  const android = await registry.read("mobile-android");
  assert.ok(android);
  assert.match(android.content, /WebAPK/u);
  assert.match(android.content, /Share Target/u);

  const troubleshooting = await registry.read("troubleshooting");
  assert.ok(troubleshooting);
  assert.match(troubleshooting.content, /zstd/u);
  assert.match(troubleshooting.content, /PowerShell 5\.1/u);
  assert.match(troubleshooting.content, /launchd/u);

  const iosSearch = await registry.search("iOS 16.4 Web Push Safari");
  assert.ok(iosSearch.length > 0);
  assert.equal(iosSearch[0].slug, "mobile-ios");
  assert.ok(iosSearch[0].score > 0);
  assert.ok(iosSearch[0].snippet.length > 0);

  const androidSearch = await registry.search("Android Chrome WebAPK Share Target");
  assert.equal(androidSearch[0]?.slug, "mobile-android");

  const gateSearch = await registry.search("Zero-Token Gate Scripts Fallback Model Chains");
  assert.equal(gateSearch[0]?.slug, "routines");

  const themeSearch = await registry.search("Open VSX custom CSS typography");
  assert.equal(themeSearch[0]?.slug, "themes");

  const catalogSearch = await registry.search("threebot-template-v2 threebot-catalog OpenClaw");
  assert.equal(catalogSearch[0]?.slug, "catalog-templates");

  const hermesSearch = await registry.search("migrate from Hermes SOUL.md profiles");
  assert.equal(hermesSearch[0]?.slug, "migrate-from-hermes");
  const hermes = await registry.read("migrate-from-hermes");
  assert.equal(hermes?.category, "Getting Started");
  assert.match(hermes?.content ?? "", /request_secret/);

  const troubleSearch = await registry.search("zstd PowerShell 5.1 rollback");
  assert.equal(troubleSearch[0]?.slug, "troubleshooting");

  assert.equal(await registry.read("nonexistent-doc"), null);
});

test("docs registry rejects path traversal slugs and symlinks", async (t) => {
  const registry = createDocsRegistry();
  for (const badSlug of TRAVERSAL_SLUGS) {
    assert.equal(isValidDocSlug(badSlug), false, `expected slug "${badSlug}" to be rejected`);
    assert.throws(() => assertValidDocSlug(badSlug), /Invalid doc slug/u);
    await assert.rejects(registry.read(badSlug), /Invalid doc slug/u);
  }

  // Symlinks pointing outside docsDir must never be indexed or read.
  const root = await mkdtemp(path.join(tmpdir(), "threebot-docs-symlink-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const docsDir = path.join(root, "docs");
  const outside = path.join(root, "outside");
  await mkdir(docsDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(docsDir, "safe-guide.md"), "# Safe Guide\n\nSafe local content.\n");
  await writeFile(path.join(outside, "secret.md"), "# Secret\n\nTOP_SECRET_VALUE\n");
  // Directory junctions work without elevated privileges on Windows; verify directories/junctions are ignored too.
  await symlink(outside, path.join(docsDir, "linked-dir.md"), process.platform === "win32" ? "junction" : "dir");
  try {
    await symlink(path.join(outside, "secret.md"), path.join(docsDir, "escape.md"));
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }

  const customRegistry = createDocsRegistry({ docsDir });
  const docs = await customRegistry.list();
  assert.deepEqual(docs.map((doc) => doc.slug), ["safe-guide"]);
  assert.equal(await customRegistry.read("escape"), null);
  assert.equal(await customRegistry.read("linked-dir"), null);

  // Editing a doc on disk refreshes the registry automatically without restart.
  await new Promise((resolve) => setTimeout(resolve, 25));
  await writeFile(path.join(docsDir, "safe-guide.md"), "# Safe Guide\n\nUpdated offline content with unique-token-xyz.\n");
  const refreshed = await customRegistry.search("unique-token-xyz");
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].slug, "safe-guide");
});

test("gateway docs routes serve list, search, Markdown, JSON, and block traversal", async (t) => {
  const { baseUrl, port } = await httpFixture(t);

  const listRes = await fetch(`${baseUrl}/api/docs`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json() as { version: string; docs: Array<{ slug: string; title: string; summary: string; category: string; headings: string[] }> };
  assert.ok(listJson.version.length > 0);
  assert.ok(listJson.docs.some((doc) => doc.slug === "mobile-ios"));
  assert.ok(listJson.docs.some((doc) => doc.slug === "mobile-android"));
  assert.ok(listJson.docs.some((doc) => doc.slug === "troubleshooting"));

  const searchRes = await fetch(`${baseUrl}/api/docs?q=${encodeURIComponent("scheduledTaskGateScripts")}`);
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json() as { query: string; docs: Array<{ slug: string; score: number }> };
  assert.equal(searchJson.query, "scheduledTaskGateScripts");
  assert.equal(searchJson.docs[0]?.slug, "routines");
  assert.ok((searchJson.docs[0]?.score ?? 0) > 0);

  // Default GET /api/docs/:slug returns raw Markdown.
  const mdRes = await fetch(`${baseUrl}/api/docs/mobile-ios`, { headers: { accept: "*/*" } });
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get("content-type") ?? "", /^text\/markdown/u);
  assert.equal(mdRes.headers.get("x-content-type-options"), "nosniff");
  const mdBody = await mdRes.text();
  assert.match(mdBody, /^# Mobile Setup — iOS/u);

  // `?format=json` returns structured JSON.
  const formatJsonRes = await fetch(`${baseUrl}/api/docs/mobile-android?format=json`);
  assert.equal(formatJsonRes.status, 200);
  const formatJson = await formatJsonRes.json() as { slug: string; title: string; summary: string; content: string };
  assert.equal(formatJson.slug, "mobile-android");
  assert.equal(formatJson.title, "Mobile Setup — Android");
  assert.match(formatJson.content, /WebAPK/u);

  // `Accept: application/json` returns structured JSON.
  const acceptJsonRes = await fetch(`${baseUrl}/api/docs/troubleshooting`, { headers: { accept: "application/json" } });
  assert.equal(acceptJsonRes.status, 200);
  const acceptJson = await acceptJsonRes.json() as { slug: string; content: string };
  assert.equal(acceptJson.slug, "troubleshooting");
  assert.match(acceptJson.content, /Troubleshooting/u);

  // Unknown valid slug -> 404.
  const notFound = await fetch(`${baseUrl}/api/docs/no-such-guide`);
  assert.equal(notFound.status, 404);

  // Non-GET/HEAD -> 405.
  const postRes = await fetch(`${baseUrl}/api/docs`, { method: "POST" });
  assert.equal(postRes.status, 405);
  assert.match(postRes.headers.get("allow") ?? "", /GET/u);

  // Traversal & invalid slugs via raw HTTP paths -> 400 (never 200 and never leaking files).
  for (const rawPath of [
    "/api/docs/../package.json",
    "/api/docs/%2e%2e",
    "/api/docs/%2e%2e/package.json",
    "/api/docs/..%2fpackage.json",
    "/api/docs/mobile-ios/../../package.json",
    "/api/docs/MOBILE-IOS",
    "/api/docs/mobile-ios.md",
  ]) {
    const resp = await rawHttpRequest(port, "GET", rawPath);
    assert.equal(resp.status, 400, `expected 400 for ${rawPath}, got ${resp.status}: ${resp.body}`);
    assert.doesNotMatch(resp.body, /"dependencies"|"devDependencies"/u);
  }
});

test("threebot_docs MCP tool integrates with bot MCP server and enforces bounded read-only access", async () => {
  const logs: string[] = [];
  const extra = createDocsExtraTools({ log: (line) => logs.push(line) });
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async () => null,
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra,
  });

  const listedResp = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listed = (listedResp!.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
  const docsTool = listed.find((tool) => tool.name === "threebot_docs");
  assert.ok(docsTool);
  assert.equal(docsTool.annotations?.readOnlyHint, true);
  assert.equal(DOCS_MCP_TOOLS[0]?.name, "threebot_docs");

  const initResp = await tools.handleRpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} });
  const initInstructions = (initResp!.result as { instructions: string }).instructions;
  assert.match(initInstructions, /threebot_docs/u);

  const auth = { botSlug: "helper", legacy: false };
  const call = async (args: Record<string, unknown>) => {
    const resp = await tools.handleRpc(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "threebot_docs", arguments: args } },
      auth,
    );
    return resp!.result as ToolResult;
  };

  // action: list
  const listRes = await call({ action: "list" });
  assert.notEqual(listRes.isError, true);
  const listData = JSON.parse(textOf(listRes)) as { count: number; docs: Array<{ slug: string; title: string }> };
  assert.ok(listData.count >= 12);
  assert.ok(listData.docs.some((doc) => doc.slug === "mobile-ios"));
  assert.ok(listData.docs.some((doc) => doc.slug === "troubleshooting"));

  // action: search
  const searchRes = await call({ action: "search", query: "Safari Add to Home Screen iOS", limit: 3 });
  assert.notEqual(searchRes.isError, true);
  const searchData = JSON.parse(textOf(searchRes)) as { results: Array<{ slug: string; score: number }> };
  assert.ok(searchData.results.length >= 1 && searchData.results.length <= 3);
  assert.equal(searchData.results[0].slug, "mobile-ios");

  // action: read (full + bounded maxChars truncation)
  const readRes = await call({ action: "read", slug: "routines" });
  assert.notEqual(readRes.isError, true);
  const readData = JSON.parse(textOf(readRes)) as { slug: string; content: string; truncated: boolean };
  assert.equal(readData.slug, "routines");
  assert.equal(readData.truncated, false);
  assert.match(readData.content, /Zero-Token Gate Scripts/u);
  assert.doesNotMatch(readData.content, /T3_GATE_STATE_FILE is required/u);

  const clippedRes = await call({ action: "read", slug: "troubleshooting", maxChars: 600 });
  assert.notEqual(clippedRes.isError, true);
  const clippedData = JSON.parse(textOf(clippedRes)) as { content: string; truncated: boolean };
  assert.equal(clippedData.truncated, true);
  assert.ok(clippedData.content.length < 700);
  assert.match(clippedData.content, /\[truncated at 600 characters\]/u);

  // Unknown slug -> isError: true
  const unknownSlug = await call({ action: "read", slug: "does-not-exist" });
  assert.equal(unknownSlug.isError, true);
  assert.match(textOf(unknownSlug), /No guide found/u);

  // Traversal slugs -> isError: true
  for (const badSlug of ["../package.json", "%2e%2e", "designs/mac-app"]) {
    const rejected = await call({ action: "read", slug: badSlug });
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected), /Invalid doc slug/u);
  }

  // Bad action / missing query -> isError: true
  const badAction = await call({ action: "delete", slug: "mobile-ios" });
  assert.equal(badAction.isError, true);
  const missingQuery = await call({ action: "search", query: "   " });
  assert.equal(missingQuery.isError, true);

  // Unknown tool name directly on call handler
  const rawHandler = createDocsTools();
  const wrongTool = await rawHandler("other_tool", { action: "list" });
  assert.equal(wrongTool.isError, true);
  assert.match(textOf(wrongTool), /Unknown tool/u);

  // Bot instructions helper snippet documents threebot_docs cleanly
  assert.equal(docsBotInstructionsSection(), BOT_DOCS_INSTRUCTIONS_SNIPPET);
  assert.match(BOT_DOCS_INSTRUCTIONS_SNIPPET, /threebot_docs/u);
  assert.match(BOT_DOCS_INSTRUCTIONS_SNIPPET, /Zero-Token Gate Scripts/u);
  assert.doesNotMatch(BOT_DOCS_INSTRUCTIONS_SNIPPET, /T3_GATE_STATE_FILE/u);
  assert.ok(logs.length >= 3);
});

test("anti-drift: web/public/welcome/llms.txt, llms-full.txt, and docs/ stay in sync with canonical docs/", async (t) => {
  const status = await checkDocsSync();
  assert.equal(
    status.ok,
    true,
    `Generated docs drifted from canonical docs/: ${status.drifted.join(", ")}. Run \`node scripts/sync-docs.mts\`.`,
  );

  // Verify the synced llms.txt and llms-full.txt on disk contain all new v0.2 guides.
  const llmsTxt = await readFile(path.join(REPO_ROOT, "web", "public", "welcome", "llms.txt"), "utf8");
  const llmsFullTxt = await readFile(path.join(REPO_ROOT, "web", "public", "welcome", "llms-full.txt"), "utf8");
  for (const slug of ["mobile-ios", "mobile-android", "troubleshooting", "routines", "themes", "catalog-templates"]) {
    assert.match(llmsTxt, new RegExp(`/docs/${slug}/`, "u"));
    assert.match(llmsFullTxt, new RegExp(`Slug: \`${slug}\``, "u"));
  }

  // Prove the anti-drift check catches drift and syncDocs() heals it in an isolated temp fixture.
  const root = await mkdtemp(path.join(tmpdir(), "threebot-docs-sync-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const docsDir = path.join(root, "docs");
  const welcomeDir = path.join(root, "welcome");
  await mkdir(docsDir, { recursive: true });
  await writeFile(path.join(docsDir, "sample-guide.md"), "# Sample Guide\n\nInitial summary line.\n\n## Details\n\nBody text.\n");

  await syncDocs({ docsDir, welcomeDir, version: "0.2.0" });
  assert.deepEqual(await checkDocsSync({ docsDir, welcomeDir, version: "0.2.0" }), { ok: true, drifted: [] });

  // Mutate canonical doc without re-syncing -> drift is detected across llms-full.txt and docs/sample-guide/index.html.
  await writeFile(path.join(docsDir, "sample-guide.md"), "# Sample Guide\n\nUpdated summary line.\n\n## Details\n\nChanged body.\n");
  const drifted = await checkDocsSync({ docsDir, welcomeDir, version: "0.2.0" });
  assert.equal(drifted.ok, false);
  assert.ok(drifted.drifted.includes("llms.txt"));
  assert.ok(drifted.drifted.includes("llms-full.txt"));
  assert.ok(drifted.drifted.includes("docs/sample-guide/index.html"));

  // Re-sync restores clean state.
  await syncDocs({ docsDir, welcomeDir, version: "0.2.0" });
  assert.deepEqual(await checkDocsSync({ docsDir, welcomeDir, version: "0.2.0" }), { ok: true, drifted: [] });
});
