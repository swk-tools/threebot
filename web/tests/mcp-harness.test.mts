// The MCP screens with harnesses in view: a Bot on Pi never gets T3's servers, Antigravity can't use T3's
// agent sign-in, and a Bot whose harness this machine can't name says so instead of claiming either way.
// Real React, store and panes; only the gateway (fetch) is a stand-in.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, afterEach, beforeEach, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://mcp-harness.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Event', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{ name: 'mcp-harness-test-entry', resolveId: (id) => id.endsWith('virtual:mcp-harness-tests') ? '\0mcp-harness-tests' : undefined,
    load: (id) => id === '\0mcp-harness-tests' ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { BotMcpSection } from ${JSON.stringify(`${src}components/McpServers.tsx`)}; export { AppsPane as McpServersPane } from ${JSON.stringify(`${src}components/AppsPane.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: 'virtual:mcp-harness-tests', write: false },
});
const testDir = await mkdtemp(join(tmpdir(), 'bot-mcp-harness-'));
const testEntry = join(testDir, 'components.mjs');
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, BotMcpSection, McpServersPane, useApp } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });

const PI_NOTE = "This Bot uses Pi. Servers configured here aren't passed to Pi. Configure them in .pi/mcp.json instead.";
const PI_EMPTY = "No MCP servers configured in T3. Servers added here won't be passed to Pi.";
const PI_PANE_NOTE = "Bots using Pi don't receive servers configured here. Configure their servers in .pi/mcp.json.";
const PI_PANE_HINT = "Supported Bots get changes when their next session starts. Open a server to choose which Bots get it.";
const NO_MODEL = "Compatibility can't be determined until this Bot has a model selected.";
const ELSEWHERE = "Compatibility can't be determined for this Bot on this machine.";
const ANTIGRAVITY = "This Bot uses Antigravity, which can't sign in to MCP servers through T3 Code.";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const http = (url: string) => ({ enabled: true, url, headers: {} });
const provider = (instanceId: string, driver: string) => ({ instanceId, driver, displayName: driver, enabled: true, status: 'ready', models: [] });
const bot = (extra = {}) => ({ slug: 'alpha', workspaceRoot: '/tmp/alpha', name: 'Alpha', label: '', shape: 'sphere', color: 'blue', section: null,
  pinned: false, hidden: false, primary: false, notifications: true, projectId: 'p1', mainThreadId: 't1', createdAt: '', model: null, ...extra });
const machine = (environmentId: string, label: string, extra = {}) => ({ environmentId, label, local: false, status: 'online', lastSeenAt: null,
  t3Version: null, threebotVersion: null, laptop: false, route: 'direct', paired: true, lastError: null, ...extra });
const mac = machine('env-mac', 'Air M5', { local: true, route: 'local' });
const nas = machine('env-nas', 'NAS');
const notice = (server: string) => ({ id: `n-${server}`, threadId: 't1', providerThreadId: 'pt1', type: 'system_notice', status: 'completed', ordinal: 1,
  title: null, startedAt: '2026-01-01T00:00:00Z', completedAt: null, updatedAt: '2026-01-01T00:00:00Z', parentItemId: null, mcpSignIn: { server } });
const noticesIn = (...servers: string[]) => ({ t1: { items: Object.fromEntries(servers.map((server) => [`n-${server}`, notice(server)])) } });

let root: any, host: HTMLElement, lists: Record<string, any>, effective: Array<{ name: string; enabled: boolean }>;
beforeEach(() => {
  lists = { local: { supported: true, servers: { docs: http('https://docs.test/mcp') }, projects: {} } };
  effective = [];
  useApp.setState({ bots: {}, machines: [mac], threadData: {}, providers: [] });
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://mcp-harness.test');
    const method = (init.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/mcp' && method === 'GET') return json(lists[url.searchParams.get('environmentId') ?? 'local'] ?? lists.local);
    if (/^\/api\/mcp\/projects\/[^/]+\/effective$/u.test(url.pathname) && method === 'GET') return json({ servers: effective });
    throw new Error(`unexpected ${method} ${url.pathname}`);
  }) as typeof fetch;
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.replaceChildren(); });
const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const render = async (element: unknown) => { await act(async () => root.render(element)); await settle(); };
const text = () => host.textContent ?? '';
const byText = (selector: string, value: string) => [...host.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.trim() === value);
const switches = () => [...host.querySelectorAll<HTMLElement>('[role="switch"]')];
/** What a switch is called and described by, read the way a screen reader follows its ids. */
const switchA11y = (toggle: HTMLElement) => ({
  name: document.getElementById(toggle.getAttribute('aria-labelledby') ?? '')?.textContent,
  description: document.getElementById(toggle.getAttribute('aria-describedby') ?? '')?.textContent,
});

test('a switch is named by its server alone, with the row\'s sign-in note as its description', async () => {
  useApp.setState({ providers: [provider('codex-1', 'codex')], threadData: noticesIn('docs'),
    bots: { alpha: bot({ model: { instanceId: 'codex-1', model: 'm' } }) } });
  lists.local = { supported: true, servers: {}, projects: { p1: { docs: http('https://docs.test/mcp') } } };
  await render(h(BotMcpSection, { bot: bot({ model: { instanceId: 'codex-1', model: 'm' } }) }));
  const toggle = switches()[0];
  assert.ok(toggle, 'the server has its switch');
  const { name, description } = switchA11y(toggle);
  assert.equal(name, 'docs', 'the name is the server, without "Alpha only" or "Needs sign-in"');
  assert.equal(description, 'Needs sign-in', 'the row keeps saying it needs a sign-in, as the switch\'s description');
  assert.match(text(), /Needs sign-in/u);
});

test('a Bot on Pi says its servers are not passed, even when T3 reports one as enabled', async () => {
  const piBot = bot({ model: { instanceId: 'pi-1', model: 'm' } });
  useApp.setState({ providers: [provider('pi-1', 'pi')], bots: { alpha: piBot } });
  // `tools.list` calls it enabled; that is T3's own record and no proof Pi received anything.
  effective = [{ name: 'docs', enabled: true }];
  await render(h(BotMcpSection, { bot: piBot }));
  assert.equal(text().split(PI_NOTE).length - 1, 1, 'one note, under the title');
  assert.ok(text().includes(PI_NOTE));
  assert.equal(switches()[0]?.getAttribute('aria-checked'), 'true', 'the server and its switch stay usable: they are T3\'s configuration');
  assert.ok(text().includes('https://docs.test/mcp'), 'the server stays listed');
});

test('a Bot on Pi with no servers still says adding one here does not reach Pi', async () => {
  const piBot = bot({ model: { instanceId: 'pi-1', model: 'm' } });
  useApp.setState({ providers: [provider('pi-1', 'pi')], bots: { alpha: piBot } });
  lists.local = { supported: true, servers: {}, projects: {} };
  await render(h(BotMcpSection, { bot: piBot }));
  assert.ok(text().includes(PI_EMPTY), 'the empty state does not promise Pi gets it');
  assert.ok(text().includes(PI_NOTE), 'the note stands over an empty list too');
  assert.equal(Boolean(host.querySelector('[role="alert"]')), false, 'it is a note, not an alert');
});

test('a Bot with no model selected says compatibility cannot be told', async () => {
  const bare = bot({ model: null });
  useApp.setState({ providers: [provider('pi-1', 'pi')], bots: { alpha: bare } });
  await render(h(BotMcpSection, { bot: bare }));
  assert.ok(text().includes(NO_MODEL));
  assert.equal(text().includes(PI_NOTE), false, 'no harness, no claim about Pi');
});

test('a Bot whose model lives on its main thread or project resolves its harness cleanly', async () => {
  const ada = bot({ slug: 'ada', name: 'Ada', projectId: 'p-ada', mainThreadId: 't-ada', model: null });
  useApp.setState({
    providers: [provider('codex-1', 'codex'), provider('pi-1', 'pi')],
    bots: { ada },
    threads: { 't-ada': { id: 't-ada', projectId: 'p-ada', modelSelection: { instanceId: 'codex-1', model: 'gpt-6.1-sol' } } as any },
  });
  await render(h(BotMcpSection, { bot: ada }));
  assert.equal(text().includes(NO_MODEL), false, 'main thread model counts just like ModelSection');
  assert.equal(text().includes(PI_NOTE), false);

  const piFromProject = bot({ slug: 'analyst', name: 'Analyst', projectId: 'p-an', mainThreadId: 't-an', model: null });
  useApp.setState({
    bots: { analyst: piFromProject },
    threads: {},
    projects: { 'p-an': { id: 'p-an', defaultModelSelection: { instanceId: 'pi-1', model: 'deepseek' } } as any },
  });
  await render(h(BotMcpSection, { bot: piFromProject }));
  assert.ok(text().includes(PI_NOTE), 'project default Pi model triggers the Pi notice');
  await render(h(McpServersPane));
  assert.ok(text().includes(PI_PANE_NOTE), 'Settings also detects Pi Bots whose model lives on the project');
});

test('a Bot on another machine says compatibility cannot be told here', async () => {
  const away = bot({ model: { instanceId: 'pi-1', model: 'm' }, activeEnvironmentId: 'env-nas' });
  useApp.setState({ providers: [provider('pi-1', 'pi')], bots: { alpha: away } });
  await render(h(BotMcpSection, { bot: away }));
  assert.ok(text().includes(ELSEWHERE));
  assert.equal(text().includes(PI_NOTE), false, 'this machine cannot vouch for that harness either way');
});

test('Antigravity explains its sign-in instead of offering one that cannot work', async () => {
  const gemini = bot({ model: { instanceId: 'ag-1', model: 'm' } });
  useApp.setState({ providers: [provider('ag-1', 'antigravity')], bots: { alpha: gemini }, threadData: noticesIn('docs') });
  await render(h(BotMcpSection, { bot: gemini }));
  assert.ok(text().includes(ANTIGRAVITY), 'the honest reason is shown');
  assert.ok(text().includes('docs'), 'the server that needs it is still named');
  assert.equal(byText('button', 'Sign in'), undefined, 'no sign-in button that would fail');

  await render(h(McpServersPane));
  assert.ok(text().includes(ANTIGRAVITY), 'Settings also explains why Antigravity cannot sign in');
  assert.equal(byText('button', 'Sign in'), undefined, 'Settings hides the unsupported agent sign-in button too');
});

test('the MCP Gateway keeps its own sign-in, whatever harness a Bot runs', async () => {
  lists.local = { supported: true, servers: { docs: http('https://docs.test/mcp') }, projects: {},
    gateway: { supported: true, servers: [{ name: 'docs', signInRequired: true }] } };
  useApp.setState({ providers: [provider('ag-1', 'antigravity')], bots: { alpha: bot({ model: { instanceId: 'ag-1', model: 'm' } }) } });
  await render(h(McpServersPane));
  assert.ok(host.querySelector('[aria-label="Sign in to docs"]'), 'the gateway signs in through T3 itself, so its button stays');
});

test('the pane offers servers to Bots and warns about Pi only where it can confirm one', async () => {
  const piBot = bot({ slug: 'pi', name: 'Pi Bot', projectId: 'p-pi', model: { instanceId: 'pi-1', model: 'm' } });
  const codexBot = bot({ slug: 'codex', name: 'Codex Bot', projectId: 'p-codex', model: { instanceId: 'codex-1', model: 'm' } });
  useApp.setState({ bots: { pi: piBot, codex: codexBot }, machines: [mac, nas], providers: [provider('pi-1', 'pi'), provider('codex-1', 'codex')] });
  await render(h(McpServersPane));
  assert.ok(text().includes('Available to Bots'), 'the group names the Bots it reaches, not every harness');
  assert.equal(text().includes('On every Bot'), false, 'the old promise is gone');
  assert.ok(text().includes(PI_PANE_NOTE));
  assert.ok(text().includes(PI_PANE_HINT), 'the hint under Add does not contradict the note');

  // Without a confirmed Pi Bot on this machine, neither the note nor its hint is claimed.
  await act(async () => useApp.setState({ providers: [provider('codex-1', 'codex')] }));
  await settle();
  assert.equal(text().includes(PI_PANE_NOTE), false);
  assert.equal(text().includes(PI_PANE_HINT), false);
  assert.ok(text().includes('Bots get changes when their next session starts.'), 'the plain hint comes back');

  // A machine whose providers this one cannot read confirms nothing either way.
  await act(async () => useApp.setState({ providers: [provider('pi-1', 'pi'), provider('codex-1', 'codex')],
    bots: { ...useApp.getState().bots, away: bot({ slug: 'away', name: 'Away', projectId: 'p-away', environmentId: 'env-nas', model: { instanceId: 'pi-1', model: 'm' } }) } }));
  await settle();
  assert.ok(text().includes(PI_PANE_NOTE));
  const radios = [...host.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Machine"] [role="radio"]')];
  await act(async () => { radios[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
  assert.ok(text().includes('Available to Bots on NAS'));
  assert.equal(text().includes(PI_PANE_NOTE), false, 'that machine\'s providers are not this one\'s to read');
});
