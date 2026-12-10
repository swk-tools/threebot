import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, afterEach, beforeEach, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';

// Real React, store and MCP pane; only HTTP is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://mcp-suggested.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Event', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{ name: 'mcp-suggested-test-entry', resolveId: (id) => id.endsWith('virtual:mcp-suggested-tests') ? '\0mcp-suggested-tests' : undefined,
    load: (id) => id === '\0mcp-suggested-tests' ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { McpServersPane } from ${JSON.stringify(`${src}components/McpServers.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: 'virtual:mcp-suggested-tests', write: false },
});
const testDir = await mkdtemp(join(tmpdir(), 'bot-mcp-suggested-'));
const testEntry = join(testDir, 'components.mjs');
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, McpServersPane, useApp } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const LOGO = 'data:image/png;base64,iVBORw0KGgo=';

let root, host, list, puts, verifies;
beforeEach(() => {
  list = { supported: true, servers: {}, projects: {} };
  puts = []; verifies = [];
  useApp.setState({ bots: {}, machines: [], threadData: {} });
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = String(url);
    if (path === '/api/mcp' && method === 'GET') return json(list);
    if (path === '/api/mcp/icons' && method === 'GET') return json({ icons: {} });
    if (path === '/api/mcp/suggested/icons' && method === 'GET') return json({ icons: { tuyo: LOGO, github: LOGO, notion: LOGO, extra: 'https://tuyo.com/favicon.ico' } });
    if (path === '/api/mcp/verify' && method === 'POST') {
      verifies.push(JSON.parse(String(init.body)));
      return json({ supported: true, skipped: false, status: 'auth-required', transport: 'http', toolCount: 0, authenticated: false, withheld: [], message: 'The server needs a sign-in before it can list its tools.' });
    }
    const save = /^\/api\/mcp\/servers\/([a-z0-9_-]+)$/.exec(path);
    if (save && method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push({ name: save[1], body });
      list = { ...list, servers: { ...list.servers, [save[1]]: { ...body, headers: {} } } };
      return json({ servers: list.servers });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.querySelectorAll('[data-bot-modal]').forEach((element) => element.parentElement?.remove()); });

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = () => document.querySelector('[data-bot-modal]') as HTMLElement | null;
const labeled = (label: string) => document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const button = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label);
async function click(target: Element | undefined | null) {
  assert.ok(target, 'the control exists');
  await act(async () => { target!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
}
async function open() { await act(async () => root.render(h(McpServersPane))); await settle(); }

test('suggested connectors are listed with their logos, and none is added by default', async () => {
  await open();
  assert.match(host.textContent ?? '', /Suggested connectors/u);
  for (const title of ['Tuyo', 'GitHub', 'Notion']) assert.ok(labeled(`Add ${title}`), `${title} has an Add button`);
  assert.match(host.textContent ?? '', /https:\/\/mcp\.tuyo\.com\/mcp/u);
  assert.equal(host.querySelectorAll('[data-mcp-icon="image"] img').length, 3, 'each suggestion shows its logo');
  assert.match(host.textContent ?? '', /No MCP servers yet/u, 'nothing was installed');
  assert.deepEqual(puts, []);
  assert.deepEqual(verifies, []);
});

test('Add fills in the add-server form with the URL only, and saving goes through Verify & save and Needs sign-in', async () => {
  await open();
  await click(labeled('Add Notion'));
  const editor = dialog();
  assert.ok(editor, 'the usual add-server form opened');
  const inputs = [...editor.querySelectorAll('input')] as HTMLInputElement[];
  assert.equal(inputs[0].value, 'notion', 'the name is filled in and can be changed');
  assert.equal(inputs[1].value, 'https://mcp.notion.com/mcp');
  assert.equal(editor.querySelectorAll('input[type="password"]').length, 0, 'no keys');
  assert.ok(!button('Remove', editor), 'no headers or OAuth client are filled in');
  assert.deepEqual(puts, [], 'opening the form saves nothing');
  await click(button('Verify & save', editor));
  assert.deepEqual(verifies, [{ name: 'notion', input: { enabled: true, url: 'https://mcp.notion.com/mcp', headers: {} } }]);
  assert.match(editor.querySelector('[role="alert"]')?.textContent ?? '', /^Needs sign-in: /u);
  assert.deepEqual(puts, [], 'a server that still needs its sign-in is saved only with Save anyway');
  await click(button('Save anyway', editor));
  assert.deepEqual(puts, [{ name: 'notion', body: { enabled: true, url: 'https://mcp.notion.com/mcp', headers: {} } }]);
  assert.ok(!dialog(), 'the form closes');
  assert.ok(!labeled('Add Notion'), 'a saved suggestion no longer offers Add');
  assert.match(host.textContent ?? '', /Added/u);
});

test('GitHub explains what its sign-in needs, since it does not let apps register themselves', async () => {
  await open();
  await click(labeled('Add GitHub'));
  assert.match(dialog()?.textContent ?? '', /OAuth app's client ID/u);
  assert.equal(([...dialog()!.querySelectorAll('input')] as HTMLInputElement[])[1].value, 'https://api.githubcopilot.com/mcp/');
});

test('a suggestion already saved under another name shows as added; a taken name gets a number', async () => {
  list = { supported: true, servers: { docs: { enabled: true, url: 'https://mcp.notion.com/mcp/', headers: {} }, tuyo: { enabled: true, command: 'tuyo-local', args: [], env: {} } }, projects: {} };
  await open();
  assert.ok(!labeled('Add Notion'));
  assert.match(host.textContent ?? '', /Added as docs/u);
  await click(labeled('Add Tuyo'));
  assert.equal(([...dialog()!.querySelectorAll('input')] as HTMLInputElement[])[0].value, 'tuyo-2', 'the existing command server named tuyo is not replaced');
});
