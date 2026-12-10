import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, isModule } from './support.mts';
import { fileURLToPath } from "node:url";
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'https://bot.example/', width: 390, height: 844 }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver', 'ResizeObserver']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom can't read a comma-separated media query list; its first query is the phone layout this 390px window gets.
const matchMediaList = window.matchMedia.bind(window); window.matchMedia = (query: string) => matchMediaList(query.split(',')[0]);
// Layout stand-in: visible elements have one 32×32 box (happy-dom does no layout).
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };
const src = fileURLToPath(new URL('../src/', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'bot-executor-ui-'));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, ssr: { noExternal: true },
  plugins: [{ name: 'executor-ui-test', resolveId: (id) => id.endsWith('virtual:executor-ui') ? '\0executor-ui' : undefined,
    load: (id) => id === '\0executor-ui' ? `
      export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';
      export { ExecutorAppSheet } from ${JSON.stringify(`${src}components/ExecutorAppSheet.tsx`)};
      export { MessageContent } from ${JSON.stringify(`${src}components/Chat.tsx`)};
      export { Dialogs } from ${JSON.stringify(`${src}App.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { readNavigation } from ${JSON.stringify(`${src}lib/navigation.ts`)};
      export * from ${JSON.stringify(`${src}lib/executor.ts`)};` : undefined,
    transform: (code, id) => isModule(id, `${src}components/Chat.tsx`) ? { code: `${code}\nexport { MessageContent };`, map: null } : isModule(id, `${src}App.tsx`) ? { code: `${code}\nexport { Dialogs };`, map: null } : undefined }],
  build: { ssr: 'virtual:executor-ui', write: false, rollupOptions: { output: { entryFileNames: 'entry.mjs', chunkFileNames: '[name]-[hash].mjs' } } },
});
for (const output of bundle.output) { const file = join(directory, output.fileName); await mkdir(dirname(file), { recursive: true }); await writeFile(file, output.type === 'chunk' ? output.code : output.source); }
const { createElement: h, act, createRoot, ExecutorAppSheet, MessageContent, Dialogs, useApp, readNavigation, isExecutorUrl } = await import(pathToFileURL(join(directory, 'entry.mjs')).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });
let root, host, calls, popups, app, connection, handler, backCount;
const freshApp = () => ({ id: 'app_sample', slug: 'sample', name: 'Sample', status: 'needs-connection', requirements: [{ id: 'service', scope: 'user', name: 'Sample account', cardinality: 'many', accounts: [{ id: 'work', name: 'Work', linked: false, signIn: 'saved' }, { id: 'personal', name: 'Personal', linked: false, signIn: 'saved' }] }] });
const freshConnection = () => ({ id: 'con_sample', backend: 'cloud', appId: 'app_sample', requirement: 'service', scope: 'user', url: 'https://app.executor.sh/connect/con_sample', status: 'pending', expiresAt: '2026-10-30T15:00:00Z' });
const deferred = () => Promise.withResolvers();
const flush = () => new Promise((resolve) => setImmediate(resolve));
// The sheet opens on the app's accounts, as Settings → Apps opens it.
const render = async (element = h(ExecutorAppSheet, { app, onClose: () => backCount++ })) => act(async () => { root.render(element); await flush(); });
const labeled = (name) => document.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
const button = (text, scope = document) => [...scope.querySelectorAll('button')].find((element) => element.textContent.trim() === text);
const click = async (element) => { assert.ok(element, 'control exists'); await act(async () => { element.click(); await flush(); }); };
const settle = async (fn) => act(async () => { fn(); await flush(); });
const body = (call) => JSON.parse(call.body);
const writes = () => calls.filter((call) => call.method === 'POST');
const setInput = async (element, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
  element.dispatchEvent(new window.Event('change', { bubbles: true }));
  await flush();
});
async function start() { await render(); await click(button('Connect new account')); }
function setConnected() { app = { ...app, status: 'connected', requirements: app.requirements.map((requirement) => ({ ...requirement, accounts: requirement.accounts.map((account) => ({ ...account, linked: account.id === 'work' })) })) }; }
beforeEach(() => {
  calls = []; popups = []; backCount = 0; app = freshApp(); connection = freshConnection();
  handler = async (url, init) => {
    if (url === '/api/executor') return Response.json({ configured: true, hasToken: true, backend: 'cloud', backupAvailable: true, connections: [app] });
    if (url.startsWith('/api/executor/catalog?')) return Response.json({ entries: [{ id: 'entry_sample', name: 'Sample catalog', description: 'A generic app', icon: null, auth: ['oauth'] }] });
    if (url === '/api/executor/install' || url === '/api/executor/apps/app_sample') return Response.json({ app });
    if (url === '/api/executor/apps/app_sample/connections' || url === '/api/executor/connections/con_sample?backend=cloud') return Response.json(connection);
    if (url === '/api/executor/resolve-link') return Response.json({ kind: 'connection', connection });
    throw new Error(`Unexpected request ${url}`);
  };
  globalThis.fetch = async (url, init = {}) => { calls.push({ url, ...init }); return handler(url, init); };
  window.open = (url, target, features) => { const popup = { location: { href: url }, opener: {}, closed: false, close() { this.closed = true; }, focus() {} }; popups.push({ popup, url, target, features }); return popup as unknown as ReturnType<typeof window.open>; };
  useApp.setState({ bots: {}, historicalBots: {}, threads: {}, executorUrl: 'https://app.executor.sh', dialog: null, settingsPane: 'overview', settings: { userName: 'Person', theme: 'light', accent: 'bot', timezone: '', autoReview: true, rules: { alwaysAsk: [], allowWithoutAsking: [] }, sections: [], beta: { projects: false, executor: true } }, providers: [], toast: null });
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

test('an installed app opens on its accounts, reads them once, and Close leaves', async () => {
  await render(); assert.match(document.body.textContent, /Sample account/); assert.match(document.body.textContent, /Linked for you/); assert.match(document.body.textContent, /hosted/);
  assert.equal(document.querySelectorAll('[role=dialog]').length, 1); assert.equal(popups.length, 0); assert.equal(labeled('Back'), null);
  assert.deepEqual(calls.map((call) => call.url), ['/api/executor/apps/app_sample']);
  await click(labeled('Close')); assert.equal(backCount, 1);
});

test('Back from a sign-in returns to the accounts, not out of the sheet', async () => {
  await start(); assert.match(document.body.textContent, /Finish connecting your account/);
  await click(labeled('Back')); assert.match(document.body.textContent, /Sample account/); assert.equal(backCount, 0);
});

test('single-account radio selection publishes only confirmed links', async () => {
  app.requirements[0].cardinality = 'one'; app.requirements[0].accounts[0].linked = true;
  const pending = deferred(), original = handler; handler = (url, init) => url.endsWith('/accounts') ? pending.promise : original(url, init);
  await render(); const radios = [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')]; await click(radios[1]);
  assert.deepEqual(body(writes()[0]), { requirement: 'service', scope: 'user', account: 'personal', linked: true }); assert.deepEqual(radios.map((radio) => radio.checked), [true, false]);
  app.requirements[0].accounts[0].linked = false; app.requirements[0].accounts[1].linked = true; app.status = 'connected';
  await settle(() => pending.resolve(Response.json({ app }))); assert.deepEqual([...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].map((radio) => radio.checked), [false, true]); assert.match(document.body.textContent, /PersonalConnected/);
});

test('failed many-account change retains selection and allows explicit retry', async () => {
  let fails = true; const original = handler;
  handler = (url, init) => { if (!url.endsWith('/accounts')) return original(url, init); if (fails) return Response.json({ error: 'private transport credential detail' }, { status: 503 }); app.requirements[0].accounts[0].linked = true; app.status = 'connected'; return Response.json({ app }); };
  await render(); await click(document.querySelector<HTMLInputElement>('input[type=checkbox]'));
  assert.equal(document.querySelector<HTMLInputElement>('input[type=checkbox]').checked, false); assert.match(document.querySelector('[role=alert]').textContent, /Couldn't complete/); assert.doesNotMatch(document.body.innerHTML, /private transport|credential detail/);
  fails = false; await click(document.querySelector<HTMLInputElement>('input[type=checkbox]')); assert.equal(document.querySelector<HTMLInputElement>('input[type=checkbox]').checked, true);
  assert.deepEqual(writes().map(body), [{ requirement: 'service', scope: 'user', account: 'work', linked: true }, { requirement: 'service', scope: 'user', account: 'work', linked: true }]);
});

test('shared-account unlink sends app scope and a refusal cannot change the link', async () => {
  app.requirements[0].scope = 'app'; app.requirements[0].accounts[0].linked = true; const original = handler;
  handler = (url, init) => url.endsWith('/accounts') ? Response.json({ error: 'private denial' }, { status: 403 }) : original(url, init);
  await render(); assert.match(document.body.textContent, /Linked for everyone/); await click(document.querySelector<HTMLInputElement>('input[type=checkbox]'));
  assert.deepEqual(body(writes()[0]), { requirement: 'service', scope: 'app', account: 'work', linked: false }); assert.equal(document.querySelector<HTMLInputElement>('input[type=checkbox]').checked, true); assert.match(document.querySelector('[role=alert]').textContent, /don't have permission/);
});

test('new account opens only the direct sign-in URL; closing its popup is not success', async () => {
  await start(); assert.deepEqual(body(writes()[0]), { requirement: 'service', scope: 'user' });
  assert.equal(popups.length, 1); assert.equal(popups[0].popup.location.href, 'https://app.executor.sh/connect/con_sample'); assert.equal(popups[0].popup.opener, null);
  popups[0].popup.close(); await settle(() => {}); assert.match(document.body.textContent, /Finish connecting your account/); assert.doesNotMatch(document.body.textContent, /Account connected/); assert.equal(calls.filter((call) => call.url.includes('/connections/con_')).length, 0);
  await click(button('Continue sign-in')); assert.equal(popups[1].url, 'https://app.executor.sh/connect/con_sample'); assert.equal(popups[1].features, 'noopener,noreferrer');
});

test('return refresh confirms a saved linked account before reporting connection success', async () => {
  await start(); connection.status = 'completed'; await settle(() => window.dispatchEvent(new window.Event('focus')));
  assert.match(document.body.textContent, /Checking the account link/); assert.doesNotMatch(document.body.textContent, /Account connected/);
  setConnected(); await click(button('Check again')); assert.match(document.body.textContent, /Account connected/); assert.equal(writes().length, 1);
  assert.ok(calls.some((call) => call.url === '/api/executor/connections/con_sample?backend=cloud'));
  await click(button('Manage accounts')); assert.equal(document.querySelector<HTMLInputElement>('input[type=checkbox]').checked, true);
});
for (const terminal of ['expired', 'cancelled']) test(`${terminal} starts fresh only on explicit action`, async () => {
  await start(); connection.status = terminal; await click(button('Check again')); assert.match(document.body.textContent, new RegExp(terminal)); assert.equal(writes().length, 1);
  connection = { ...freshConnection(), id: 'con_new' }; await click(button('Start again')); assert.equal(writes().length, 2); assert.match(document.body.textContent, /Finish connecting your account/);
});

test('Reconnect targets the existing account and duplicate connect clicks dispatch once', async () => {
  app.requirements[0].accounts[0].linked = true; app.requirements[0].accounts[0].signIn = 'reconnect'; const pending = deferred(), original = handler;
  handler = (url, init) => url.endsWith('/connections') ? pending.promise : original(url, init);
  await render(); const reconnect = button('Reconnect'); await act(async () => { reconnect.click(); reconnect.click(); });
  assert.deepEqual(writes().map(body), [{ requirement: 'service', scope: 'user', account: 'work' }]); assert.equal(popups.length, 1);
  await settle(() => pending.resolve(Response.json(connection))); assert.match(document.body.textContent, /Finish connecting/);
});

test('duplicate status checks are suppressed until the current check finishes', async () => {
  await start(); const pending = deferred(), original = handler; handler = (url, init) => url.includes('/connections/con_') ? pending.promise : original(url, init);
  const check = button('Check again'); await act(async () => { check.click(); check.click(); window.dispatchEvent(new window.Event('focus')); }); assert.equal(calls.filter((call) => call.url.includes('/connections/con_')).length, 1);
  await settle(() => pending.resolve(Response.json(connection))); assert.match(document.body.textContent, /Finish connecting/);
});

test('inline cards match the exact active origin and open an app dialog', async () => {
  await render(h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/connect/con_sample)' })); await click(labeled('Sample: Sign-in pending'));
  assert.deepEqual(useApp.getState().dialog, { kind: 'connect-apps', url: 'https://app.executor.sh/connect/con_sample' }); assert.equal(popups.length, 0);
  await settle(() => useApp.setState({ dialog: null })); await render(h(MessageContent, { text: '[Other](https://app.executor.sh.evil.example/connect/con_sample)' }));
  assert.equal(document.querySelector('a').href, 'https://app.executor.sh.evil.example/connect/con_sample'); assert.equal(document.querySelector('button'), null); assert.equal(useApp.getState().dialog, null);
  for (const url of ['https://user:pass@app.executor.sh/connect/con_x', 'https://app.executor.sh:444/connect/con_x', 'http://app.executor.sh/connect/con_x', 'not a URL']) assert.equal(isExecutorUrl(url, 'https://app.executor.sh'), false);
});

test('inline connection card confirms the saved link after management closes and remounts', async () => {
  const card = () => h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/connect/con_sample)' });
  await render(card()); await click(labeled('Sample: Sign-in pending'));
  connection.status = 'completed'; setConnected();
  await settle(() => useApp.setState({ dialog: null }));
  assert.ok(labeled('Sample: Account connected')); assert.equal(button('SampleAccount connectedManage').textContent.trim(), 'SampleAccount connectedManage');
  await act(async () => { root.unmount(); }); root = createRoot(host); await render(card());
  assert.ok(labeled('Sample: Account connected')); assert.equal(popups.length, 0);
  assert.ok(calls.filter((call) => call.url === '/api/executor/apps/app_sample').length >= 3);
});

test('completed sign-in stays unconfirmed until a linked saved account appears on return', async () => {
  connection.status = 'completed';
  await render(h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/connect/con_sample)' }));
  assert.ok(labeled('Sample: Check the account link')); assert.doesNotMatch(document.body.textContent, /Account connected/);
  setConnected(); app.requirements[0].accounts[0].signIn = 'reconnect';
  await settle(() => window.dispatchEvent(new window.Event('focus')));
  assert.ok(labeled('Sample: Check the account link')); assert.doesNotMatch(document.body.textContent, /Account connected/);
  app.requirements[0].accounts[0].signIn = 'saved';
  await settle(() => window.dispatchEvent(new window.Event('focus')));
  assert.ok(labeled('Sample: Account connected'));
  assert.ok(calls.every((call) => !call.url.endsWith('/connections') && !call.url.endsWith('/accounts')));
});

test('a stale inline connection response cannot overwrite the current URL', async () => {
  const pending = deferred(), original = handler, old = { ...connection, status: 'completed' };
  handler = (url, init) => url === '/api/executor/resolve-link'
    ? body(init).url.endsWith('con_sample') ? pending.promise : Response.json({ kind: 'connection', connection: { ...connection, id: 'con_new', status: 'expired' } })
    : original(url, init);
  await render(h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/connect/con_sample)' }));
  await render(h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/connect/con_new)' }));
  assert.ok(labeled('Sample: Sign-in expired'));
  setConnected(); await settle(() => pending.resolve(Response.json({ kind: 'connection', connection: old })));
  assert.ok(labeled('Sample: Sign-in expired')); assert.doesNotMatch(document.body.textContent, /Account connected/);
  assert.equal(calls.find((call) => call.url === '/api/executor/resolve-link').signal.aborted, true);
});

test('inline app card refreshes its confirmed account state after management closes', async () => {
  const original = handler; handler = (url, init) => url === '/api/executor/resolve-link' ? Response.json({ kind: 'app', app }) : original(url, init);
  await render(h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/org/roka/apps/app_sample)' }));
  await click(labeled('Sample: Sign in to connect it')); setConnected();
  await settle(() => useApp.setState({ dialog: null }));
  assert.ok(labeled('Sample: Account connected')); assert.equal(popups.length, 0);
});

test('unknown requirements do not claim an app requires no account', async () => {
  app = { ...app, status: 'unknown', requirements: [], error: 'Account details unavailable' };
  await render();
  assert.match(document.body.textContent, /Status unavailable/); assert.match(document.body.textContent, /Some account details couldn't be checked/);
  assert.doesNotMatch(document.body.textContent, /doesn't require an account/);
});

test('confirmed ready apps with no requirements explain that no account is required', async () => {
  app = { ...app, status: 'ready', requirements: [] };
  await render();
  assert.match(document.body.textContent, /This app doesn't require an account/); assert.doesNotMatch(document.body.textContent, /Status unavailable/);
});

test('inline object dialog resolves an existing request and survives browser history parsing', async () => {
  useApp.setState({ dialog: { kind: 'connect-apps', url: 'https://app.executor.sh/connect/con_sample' } }); await render(h(Dialogs)); await settle(() => {});
  assert.match(document.body.textContent, /Finish connecting your account/); assert.ok(button('Continue sign-in')); assert.equal(popups.length, 0);
  assert.deepEqual(writes().map((call) => ({ url: call.url, body: body(call) })), [{ url: '/api/executor/resolve-link', body: { url: 'https://app.executor.sh/connect/con_sample' } }]);
  const route = { view: 'overlay', slug: null, threadId: null, details: false, dialog: { kind: 'connect-apps', url: 'https://app.executor.sh/connect/con_sample' } }; assert.deepEqual(readNavigation(route), route); assert.equal(readNavigation({ ...route, dialog: { kind: 'connect-apps', url: 42 } }), null);
});

test('a late app read cannot replace another app the sheet moved to', async () => {
  const second = { ...freshApp(), id: 'app_second', name: 'Second', slug: 'second' }, pending = deferred(), original = handler;
  handler = (url, init) => url === '/api/executor/apps/app_sample' ? pending.promise : url === '/api/executor/apps/app_second' ? Response.json({ app: second }) : original(url, init);
  await render(); await render(h(ExecutorAppSheet, { app: second, onClose: () => backCount++ })); await settle(() => pending.resolve(Response.json({ app })));
  assert.equal(document.querySelector('[role=dialog] h2').textContent, 'Second');
});

test('closing during a pending connection discards its response and closes its blank popup', async () => {
  const pending = deferred(), original = handler; handler = (url, init) => url.endsWith('/connections') ? pending.promise : original(url, init);
  await render(); await click(button('Connect new account')); await act(async () => root.render(null)); await settle(() => pending.resolve(Response.json(connection)));
  assert.equal(popups[0].popup.closed, true); assert.equal(popups[0].popup.location.href, 'about:blank');
});

test('connection failure closes blank popup and renders no private upstream detail', async () => {
  const original = handler; handler = (url, init) => url.endsWith('/connections') ? Response.json({ error: 'private secret=never-render' }, { status: 401 }) : original(url, init);
  await render(); await click(button('Connect new account')); assert.match(document.querySelector('[role=alert]').textContent, /Sign in to the app again/); assert.doesNotMatch(document.body.innerHTML, /never-render|secret=/); assert.equal(popups[0].popup.closed, true);
});

test('a response from another backend cannot complete the tracked connection', async () => {
  await start(); connection = { ...connection, backend: 'self-hosted', status: 'completed' }; setConnected();
  await click(button('Check again'));
  assert.match(document.querySelector('[role=alert]').textContent, /invalid response/); assert.match(document.body.textContent, /Finish connecting your account/); assert.doesNotMatch(document.body.textContent, /Account connected/);
});

test('blocked popup leaves an explicit direct Continue action', async () => {
  window.open = () => null;
  await start(); assert.ok(button('Continue sign-in')); assert.match(document.body.textContent, /Finish connecting your account/); assert.equal(writes().length, 1);
});

test('returning to account management refreshes externally changed links', async () => {
  await render(); assert.equal(document.querySelector<HTMLInputElement>('input[type=checkbox]').checked, false);
  setConnected(); await settle(() => window.dispatchEvent(new window.Event('focus')));
  assert.equal(document.querySelector<HTMLInputElement>('input[type=checkbox]').checked, true); assert.match(document.body.textContent, /Connected/); assert.equal(writes().length, 0);
});

test('account settings and unrelated Executor pages remain ordinary links', async () => {
  for (const path of ['/account/tokens', '/account/settings', '/docs']) assert.equal(isExecutorUrl(`https://app.executor.sh${path}`, 'https://app.executor.sh'), false);
  for (const path of ['/', '/org/roka/apps', '/org/roka/apps/app_sample', '/org/roka/connections/con_sample', '/connect/con_sample']) assert.equal(isExecutorUrl(`https://app.executor.sh${path}`, 'https://app.executor.sh'), true);
  await render(h(MessageContent, { text: '[Tokens](https://app.executor.sh/account/tokens)' }));
  assert.equal(document.querySelector('a').href, 'https://app.executor.sh/account/tokens'); assert.equal(document.querySelector('button'), null);
});

test('inline card shows the app logo, falls back through its site icon to the plug, and badges a confirmed account', async () => {
  const card = () => h(MessageContent, { text: '[Connect Sample](https://app.executor.sh/connect/con_sample)' });
  const logo = () => document.querySelector('button[aria-label^="Sample:"] img');
  const fail = async () => act(async () => { logo().dispatchEvent(new window.Event('error')); await flush(); });
  app = { ...app, icon: 'data:image/svg+xml;base64,PHN2Zy8+', domain: 'sample.example' };
  await render(card());
  assert.ok(labeled('Sample: Sign-in pending'));
  assert.equal(logo().getAttribute('src'), 'data:image/svg+xml;base64,PHN2Zy8+');
  assert.equal(document.querySelector('button[aria-label^="Sample:"] .lucide-plug'), null);
  assert.equal(document.querySelector('button[aria-label^="Sample:"] .lucide-check'), null);
  await fail();
  assert.equal(logo().getAttribute('src'), '/api/site-icon?domain=sample.example');
  await fail();
  assert.equal(logo(), null);
  assert.ok(document.querySelector('button[aria-label^="Sample:"] .lucide-plug'));
  connection.status = 'completed'; setConnected(); app = { ...app, domain: 'sample.example' }; delete app.icon;
  await act(async () => { root.unmount(); }); root = createRoot(host); await render(card());
  assert.ok(labeled('Sample: Account connected'));
  assert.equal(logo().getAttribute('src'), '/api/site-icon?domain=sample.example');
  assert.ok(document.querySelector('button[aria-label^="Sample:"] .lucide-check'), 'confirmed state is a badge beside the logo');
});
