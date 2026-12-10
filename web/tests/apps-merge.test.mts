import assert from "node:assert/strict";
import { test } from "node:test";
import { appKey, connectedApps, installedServer, mergeCatalog, preferredSource } from "../src/lib/apps.ts";
import { getBundledCatalogFallback } from "../../shared/catalog.mts";
import type { CatalogEntry, ExecutorApp } from "../src/lib/executor.ts";

const connectors = getBundledCatalogFallback().connectors;
const connector = (id: string) => connectors.find((entry) => entry.id === id)!;
const entry = (id: string, name: string, category: string | null = "communication"): CatalogEntry => ({ id, name, description: `${name} by Executor`, icon: `https://cdn.test/${id}.png`, auth: ["oauth"], authLabels: [], category });
const hosted = (id: string, name: string): ExecutorApp => ({ id: `app_${id}`, slug: id, name, status: "connected", requirements: [] });
const HOSTED = [entry("gmail", "Gmail"), entry("slack", "Slack"), entry("google-drive", "Google Drive"), entry("github", "GitHub", "development")];
const card = (apps: ReturnType<typeof mergeCatalog>, name: string) => apps.filter((app) => app.name === name);

test("an app's key is its name in lower case with letters and digits only", () => {
  assert.equal(appKey("Google Drive"), "googledrive");
  assert.equal(appKey("PostgreSQL (Read-Only)"), "postgresqlreadonly");
  assert.equal(appKey("google-drive"), appKey("Google Drive"));
  assert.equal(appKey("日本語"), "日本語");
});

test("an installed MCP server is found by its URL under any name, or by its name", () => {
  assert.equal(installedServer(connector("notion"), { docs: { url: "https://MCP.notion.com/mcp/" } }), "docs");
  assert.equal(installedServer(connector("github"), { github: { url: "https://github.example.com/mcp" } }), "github");
  assert.equal(installedServer(connector("slack"), { slack: { command: "npx" } }), "slack");
  assert.equal(installedServer(connector("notion"), { other: { url: "https://other.test/mcp" } }), null);
});

test("the source chosen: connected first, then official MCP, then Executor, then a local command", () => {
  const github = connector("github"), slack = connector("slack"), gh = entry("github", "GitHub"), sl = entry("slack", "Slack");
  assert.equal(preferredSource({ mcp: github, executor: gh, executorOn: true }), "mcp");
  assert.equal(preferredSource({ mcp: github, executor: gh, executorConnected: true, executorOn: true }), "executor");
  assert.equal(preferredSource({ mcp: slack, executor: sl, executorOn: true }), "executor");
  assert.equal(preferredSource({ mcp: slack, executor: sl, mcpConnected: true, executorConnected: true, executorOn: true }), "mcp");
  assert.equal(preferredSource({ mcp: slack, executor: sl, executorOn: false }), "mcp");
  assert.equal(preferredSource({ executor: sl, executorOn: false }), null);
});

test("Browse shows one card per app: no double Slack or Google Drive, and hosted apps only while Executor is on", () => {
  const on = mergeCatalog({ connectors, executorEntries: HOSTED, servers: {}, executorOn: true });
  for (const name of ["Slack", "Google Drive", "GitHub", "Gmail"]) assert.equal(card(on, name).length, 1, name);
  assert.equal(new Set(on.map((app) => app.key)).size, on.length);
  const [slack] = card(on, "Slack"), [drive] = card(on, "Google Drive"), [github] = card(on, "GitHub");
  assert.equal(slack.source.kind, "executor"); assert.equal(slack.twin?.kind, "mcp"); assert.equal(slack.local, false);
  assert.equal(drive.source.kind, "executor");
  assert.equal(github.source.kind, "mcp"); assert.equal(github.twin?.kind, "executor");
  assert.match(github.setupNote ?? "", /client ID/);
  assert.equal(github.domain, "github.com");
  assert.deepEqual(on.map((app) => app.name), [...on.map((app) => app.name)].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })));

  const off = mergeCatalog({ connectors, executorEntries: HOSTED, servers: {}, executorOn: false });
  assert.equal(card(off, "Gmail").length, 0);
  const [localSlack] = card(off, "Slack");
  assert.equal(localSlack.source.kind, "mcp"); assert.equal(localSlack.local, true); assert.equal(localSlack.twin, null);
  assert.equal(off.length, connectors.length);
});

test("an app already connected from either source keeps its card and is never offered twice", () => {
  // A local Slack MCP saved under its own name wins over Executor's Slack.
  const mcpSlack = mergeCatalog({ connectors, executorEntries: HOSTED, servers: { slack: { command: "npx" } }, executorOn: true });
  assert.deepEqual(card(mcpSlack, "Slack").map((app) => [app.source.kind, app.connection?.kind]), [["mcp", "mcp"]]);
  // A renamed Notion is still Notion.
  const [notion] = card(mergeCatalog({ connectors, servers: { "work-docs": { url: "https://mcp.notion.com/mcp" } }, executorOn: false }), "Notion");
  assert.deepEqual(notion.connection, { kind: "mcp", server: "work-docs" });
  // An Executor GitHub already installed wins over the official MCP one.
  const [github] = card(mergeCatalog({ connectors, executorEntries: HOSTED, servers: {}, executorApps: [hosted("github", "GitHub")], executorOn: true }), "GitHub");
  assert.equal(github.source.kind, "executor"); assert.equal(github.connection?.kind, "executor");
});

test("Connected is one flat list by name across both sources", () => {
  const rows = connectedApps({ servers: { notion: {}, Zed: {}, alpha: {} }, executorApps: [hosted("gmail", "Gmail")] });
  assert.deepEqual(rows.map((row) => `${row.kind}:${row.name}`), ["mcp:alpha", "executor:Gmail", "mcp:notion", "mcp:Zed"]);
});

test("an installed hosted app keeps its card before Executor's catalog arrives, and a picked local twin replaces an unsigned hosted install", () => {
  const slack = hosted("slack", "Slack");
  const waiting = mergeCatalog({ connectors, executorEntries: [], servers: {}, executorApps: [slack], executorOn: true });
  assert.deepEqual(card(waiting, "Slack").map((app) => app.connection?.kind), ["executor"], "no local Slack offered while hosted Slack is installed");
  const unsigned = { ...slack, status: "needs-connection" as const };
  assert.deepEqual(connectedApps({ servers: { slack: {} }, executorApps: [unsigned] }).map((row) => row.kind), ["mcp"]);
  assert.deepEqual(connectedApps({ servers: { slack: {} }, executorApps: [slack] }).map((row) => row.kind), ["mcp", "executor"], "both stay while both are signed in");
});
