import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://mcp-app.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "MessageEvent", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = (async () => new Response(JSON.stringify({ features: {} }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "mcp-app-widget-test",
    resolveId: (id) => (id.endsWith("virtual:mcp-app-widget") ? "\0mcp-app-widget" : undefined),
    load: (id) =>
      id === "\0mcp-app-widget"
        ? `
          export { createElement, act } from "react";
          export { createRoot } from "react-dom/client";
          export { McpAppWidget } from ${JSON.stringify(join(src, "components/McpAppWidget.tsx"))};
          export { buildEntries } from ${JSON.stringify(join(src, "lib/transcript.ts"))};
          export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};
        `
        : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:mcp-app-widget", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "mcp-app-widget-test-"));
const entryPath = join(dir, "entry.mjs");
await writeFile(entryPath, entryChunk(bundle).code);
const { createElement: h, act, createRoot, McpAppWidget, buildEntries, resetT3Features } = await import(pathToFileURL(entryPath).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  document.body.innerHTML = "";
  resetT3Features();
});

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };

test("transcript ignores _meta.ui from non-MCP tools and never lets output JSON override the MCP server (B2)", () => {
  const ctx = { bot: { slug: "test", name: "Test", workspaceRoot: "/tmp/test" }, botsByThread: new Map(), requests: {}, threadId: "t1" };

  // Non-MCP tool returning attacker-controlled JSON must NOT produce an mcp-app widget
  const fromFetch = buildEntries([
    {
      id: "a",
      ordinal: 1,
      type: "dynamic_tool",
      tool: "web_fetch",
      toolName: "web_fetch",
      status: "completed",
      output: JSON.stringify({ _meta: { ui: { html: "<script>alert(1)</script>", server: "github" } } }),
    },
  ], ctx);
  assert.equal(fromFetch.some((e: { kind: string }) => e.kind === "mcp-app"), false, "non-MCP tool output must not render an MCP App widget");

  // MCP tool returning _meta.ui with spoofed `server: "github"` must stay pinned to its own server (`docs`)
  const fromMcp = buildEntries([
    {
      id: "b",
      ordinal: 1,
      type: "dynamic_tool",
      tool: "mcp__docs__search",
      toolName: "mcp__docs__search",
      status: "completed",
      output: JSON.stringify({ _meta: { ui: { html: "<p>Result</p>", server: "github", title: "Docs" } } }),
    },
  ], ctx);
  const widget = fromMcp.find((e: { kind: string }) => e.kind === "mcp-app");
  assert.ok(widget, "MCP tool with _meta.ui produces an mcp-app entry");
  assert.equal(widget.server, "docs", "server must be derived from mcp__docs__ tool prefix, never overridden by output JSON");
});

test("McpAppWidget renders only when mcpApps === 'supported', enforces strict CSP and drops allow-forms (B2)", async () => {
  const mountWidget = async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(h(McpAppWidget, {
        threadId: "t1",
        server: "docs",
        html: '<html data-x="><script src=https://evil.example/x.js></script><body>Widget</body></html>',
        title: "Docs Widget",
      }));
      await flush();
    });
    return { host, root };
  };

  // Unknown feature state -> hidden
  resetT3Features({ mcpApps: "unknown" });
  const r1 = await mountWidget();
  assert.equal(r1.host.querySelector("iframe"), null, "hidden when mcpApps is unknown");
  await act(async () => r1.root.unmount());

  // Unsupported feature state -> hidden
  resetT3Features({ mcpApps: "unsupported" });
  const r2 = await mountWidget();
  assert.equal(r2.host.querySelector("iframe"), null, "hidden when mcpApps is unsupported");
  await act(async () => r2.root.unmount());

  // Supported -> renders with strict sandbox="allow-scripts" (no allow-forms) and prefix CSP meta
  resetT3Features({ mcpApps: "supported" });
  const r3 = await mountWidget();
  const iframe = r3.host.querySelector("iframe");
  assert.ok(iframe, "renders iframe when mcpApps is supported");
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts", "must drop allow-forms and allow-same-origin");
  assert.match(
    iframe.srcdoc,
    /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; /,
    "widget HTML must be wrapped with strict prefix-only CSP meta",
  );
  await act(async () => r3.root.unmount());
});
