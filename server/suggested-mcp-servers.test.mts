import assert from "node:assert/strict";
import { test } from "node:test";
import { SUGGESTED_MCP_SERVERS, freeName, savedAs } from "../shared/suggested-mcp-servers.mts";
import { mcpIconSites } from "./mcp-icons.mts";
import { createMcpServers } from "./mcp-servers.mts";

test("every suggested connector is a public HTTPS MCP endpoint with a valid, unique server name", () => {
  assert.deepEqual(SUGGESTED_MCP_SERVERS.map((entry) => entry.name), ["tuyo", "github", "notion"]);
  const names = new Set<string>();
  for (const entry of SUGGESTED_MCP_SERVERS) {
    assert.match(entry.name, /^[a-z][a-z0-9_-]{0,47}$/);
    assert.notEqual(entry.name, "t3-code", "reserved by T3 Code");
    assert.ok(!names.has(entry.name), `${entry.name} is listed once`);
    names.add(entry.name);
    const url = new URL(entry.url);
    assert.equal(url.protocol, "https:");
    assert.equal(url.username + url.password + url.search + url.hash, "", `${entry.name} carries no credentials or query`);
    assert.ok(entry.title && entry.description);
  }
  assert.ok(Object.isFrozen(SUGGESTED_MCP_SERVERS) && SUGGESTED_MCP_SERVERS.every((entry) => Object.isFrozen(entry)));
});

test("Tuyo is suggested only at its public customer endpoint, never an internal one", () => {
  assert.equal(SUGGESTED_MCP_SERVERS.find((entry) => entry.name === "tuyo")?.url, "https://mcp.tuyo.com/mcp");
  const internal = /tuyo\.dev|metabase|\bhq\b|preview|support\./i;
  for (const entry of SUGGESTED_MCP_SERVERS) assert.doesNotMatch(entry.url, internal, entry.name);
});

test("each suggestion's logo comes from the product's own site", () => {
  const sites = Object.fromEntries(SUGGESTED_MCP_SERVERS.map((entry) => [entry.name, mcpIconSites(entry.url)[0]]));
  assert.deepEqual(sites, { tuyo: "tuyo.com", github: "github.com", notion: "notion.so" });
});

test("a suggestion already saved under any name is recognised by its URL; a new one gets a free name", () => {
  const notion = SUGGESTED_MCP_SERVERS.find((entry) => entry.name === "notion")!;
  assert.equal(savedAs(notion, {}), null);
  assert.equal(savedAs(notion, { docs: { url: "HTTPS://MCP.NOTION.COM/mcp/" } }), "docs");
  assert.equal(savedAs(notion, { docs: { url: "https://mcp.notion.com/sse" }, cmd: {} }), null);
  assert.equal(freeName("notion", []), "notion");
  assert.equal(freeName("notion", ["notion", "notion-2"]), "notion-3");
});

test("the gateway looks up the suggestions' logos by name and passes on only image data URLs", async () => {
  let asked: Record<string, string> = {};
  const mcp = createMcpServers({
    rpc: async () => { throw new Error("not used"); },
    mcpTool: async () => ({}),
    resolveIcons: async (servers) => {
      asked = servers;
      return { tuyo: "data:image/png;base64,AAAA", github: "https://github.com/favicon.ico", notion: "data:text/html,<script>" };
    },
  });
  assert.deepEqual(await mcp.suggestedIcons(), { icons: { tuyo: "data:image/png;base64,AAAA" } });
  assert.deepEqual(asked, Object.fromEntries(SUGGESTED_MCP_SERVERS.map((entry) => [entry.name, entry.url])));
  assert.deepEqual(await createMcpServers({ rpc: async () => ({}), mcpTool: async () => ({}) }).suggestedIcons(), { icons: {} });
});
