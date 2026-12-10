import assert from "node:assert/strict";
import { test } from "node:test";
import { freeName, savedAs } from "../shared/suggested-mcp-servers.mts";

test("an app already saved under any name is recognised by its URL; a new one gets a free name", () => {
  const notion = { url: "https://mcp.notion.com/mcp" };
  assert.equal(savedAs(notion, {}), null);
  assert.equal(savedAs(notion, { docs: { url: "HTTPS://MCP.NOTION.COM/mcp/" } }), "docs");
  assert.equal(savedAs(notion, { docs: { url: "https://mcp.notion.com/sse" }, cmd: {} }), null);
  assert.equal(freeName("notion", []), "notion");
  assert.equal(freeName("notion", ["notion", "notion-2"]), "notion-3");
});
