import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The five-step first-run wizard, driven end to end: T3 check, account sign-in (in the browser, or the CLI
// fallback on an older T3), autonomy, the first Bot with its tinted page, and the starter prompts.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://first-run.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "Event", "ResizeObserver", "IntersectionObserver", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The gateway: the auth routes answer per scenario; everything else 404s. */
let olderT3 = false;
const calls: Array<{ path: string; body: unknown }> = [];
const session = (status: string, step: unknown) => ({ id: "auth-1", provider: "claudeAgent", status, step, error: null, updatedAt: 1 });
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path.startsWith("/api/t3/features")) return json({ features: { providerAuth: olderT3 ? "unsupported" : "supported" } });
  if (path === "/api/t3/providers/auth/start") {
    return olderT3
      ? json({ supported: false, fallback: { provider: body.provider, install: "npm install -g @openai/codex", signIn: "codex login", note: "Run these on the machine T3 Code runs on." } })
      : json({ supported: true, session: session("waiting", { kind: "api-key", label: "Anthropic API key", helpUrl: null }) });
  }
  if (path === "/api/t3/providers/auth/auth-1") return json({ session: session("waiting", { kind: "api-key", label: "Anthropic API key", helpUrl: null }) });
  if (path === "/api/t3/providers/auth/auth-1/respond") return json({ session: session("signed-in", { kind: "done", account: "me@example.test" }) });
  return json({}, 404);
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "first-run-test",
    resolveId: (id) => id.endsWith("virtual:first-run") ? "\0first-run" : undefined,
    load: (id) => id === "\0first-run" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { FirstRunWizard } from ${JSON.stringify(join(src, "components/FirstRunWizard.tsx"))};
      export { AddProviderButton } from ${JSON.stringify(join(src, "components/AddProviderButton.tsx"))};
      export { FIRST_RUN_DONE_KEY } from ${JSON.stringify(join(src, "lib/firstRun.ts"))};
      export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:first-run", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "first-run-test-"));
const file = join(directory, "first-run.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, FirstRunWizard, AddProviderButton, FIRST_RUN_DONE_KEY, resetT3Features } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialog = () => document.querySelector('[role="dialog"][aria-label="Welcome to Threebot"]') as HTMLElement;
const step = () => dialog()?.getAttribute("data-step");
const text = () => dialog()?.textContent ?? "";
const button = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("button")].find((candidate) => typeof label === "string" ? candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label : label.test(candidate.textContent ?? ""));
  assert.ok(found, `a button "${label}"`);
  return found as HTMLButtonElement;
};
const click = (target: Element) => act(async () => { (target as HTMLElement).click(); await flush(); });
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await flush();
});
const submit = (input: HTMLInputElement) => act(async () => { input.form!.requestSubmit(); await flush(); });

type Bot = { slug: string; name: string };
async function mount(props: Record<string, unknown>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(h(FirstRunWizard, props)); await flush(); });
  return root;
}

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  olderT3 = false;
  resetT3Features();
  document.body.innerHTML = "";
});

test("with T3 ready the wizard skips step 1 and walks account → permissions → Bot → celebration", async () => {
  const finished: Array<Bot | null> = [];
  const chats: Array<[Bot, string]> = [];
  const autonomy: string[] = [];
  const created: Array<Record<string, string>> = [];
  const root = await mount({
    checkT3: async () => true,
    createBot: async (input: Record<string, string>) => { created.push(input); return { slug: "researcher", name: input.name }; },
    onFinish: (bot: Bot | null) => finished.push(bot),
    onOpenChat: (bot: Bot, prompt: string) => chats.push([bot, prompt]),
    onAutonomy: (level: string) => autonomy.push(level),
    onImport: () => {},
  });

  // Step 2 of the full flow, numbered 1 of 4 because T3 already answers.
  assert.equal(step(), "account");
  assert.match(text(), /Step 1 of 4/);
  assert.match(text(), /Claude/);
  assert.match(text(), /Codex/);
  assert.ok(!document.querySelector('[data-provider="cursor"]'), "other accounts start folded");
  await click(button("Other accounts"));
  assert.ok(document.querySelector('[data-provider="cursor"]'));
  assert.ok(button("Import from your existing agents"));
  assert.equal(button(/Skip for now/).textContent, "Skip for now");

  // Claude, signed in from the browser with an API key through T3's provider.auth.*.
  await click(button("Connect Claude"));
  const key = document.querySelector('input[aria-label="Anthropic API key"]') as HTMLInputElement;
  assert.ok(key, "T3 asked for a key");
  assert.equal(key.type, "password");
  await type(key, "sk-ant-test");
  await submit(key);
  assert.deepEqual(calls.find((call) => call.path.endsWith("/respond"))?.body, { value: "sk-ant-test" });
  assert.match(document.querySelector('[data-provider="claudeAgent"]')!.textContent!, /Connected/);
  await click(button("Continue"));

  // Permissions: three plain-language levels.
  assert.equal(step(), "permissions");
  const levels = [...document.querySelectorAll('[role="radio"][data-autonomy]')].map((radio) => radio.textContent);
  assert.equal(levels.length, 3);
  assert.match(levels[0]!, /Ask before acting/);
  assert.match(levels[1]!, /Act on routine work, ask on money\/identity/);
  assert.match(levels[2]!, /Full autonomy/);
  await click(document.querySelector('[data-autonomy="full"]')!);
  await click(button("Continue"));
  assert.deepEqual(autonomy, ["full"]);

  // The first Bot: the page takes on its color, and a template fills in the name.
  assert.equal(step(), "bot");
  // (happy-dom drops color-mix() from inline styles; the tint string itself is checked in t3-features.test.mts.)
  const teal = dialog().getAttribute("data-accent");
  assert.match(teal!, /^#[0-9a-f]{6}$/i);
  await click(document.querySelector('[data-template="researcher"]')!);
  assert.equal((document.querySelector('input[aria-label="Name your Bot"]') as HTMLInputElement).value, "Researcher");
  assert.notEqual(dialog().getAttribute("data-accent"), teal, "the tint follows the template's color");
  await click(button("Create Bot"));
  assert.equal(created.length, 1);
  assert.equal(created[0].name, "Researcher");
  assert.match(created[0].instructions, /Act on your own judgment/, "the autonomy level travels in the instructions");

  // Celebration: the Bot says hi, and a starter prompt drops into its chat.
  assert.equal(step(), "celebrate");
  assert.match(document.querySelector("[data-greeting]")!.textContent!, /I'm Researcher/);
  const prompts = [...document.querySelectorAll("[data-starter-prompt]")];
  assert.equal(prompts.length, 3);
  await click(prompts[1]);
  assert.deepEqual(chats, [[{ slug: "researcher", name: "Researcher" }, prompts[1].textContent]]);
  assert.deepEqual(finished, [{ slug: "researcher", name: "Researcher" }]);
  assert.equal(localStorage.getItem(FIRST_RUN_DONE_KEY), "1");
  await act(async () => root.unmount());
});

test("with T3 unreachable the wizard starts on step 1 and moves on once T3 answers", async () => {
  let up = false;
  const root = await mount({ checkT3: async () => up, onFinish: () => {} });
  assert.equal(step(), "connect-t3");
  assert.match(text(), /Step 1 of 5/);
  assert.ok(document.querySelector('a[href="https://t3.codes"]'));
  await click(button("Check again"));
  assert.equal(step(), "connect-t3");
  assert.match(text(), /still isn't answering/);
  up = true;
  await click(button("Check again"));
  assert.equal(step(), "account");
  assert.match(text(), /Step 2 of 5/);
  await click(button("Back"));
  assert.equal(step(), "connect-t3");
  await act(async () => root.unmount());
});

test("an older T3 gets copy-paste CLI commands instead of the in-browser sign-in", async () => {
  olderT3 = true;
  const root = await mount({ checkT3: async () => true, onFinish: () => {} });
  await click(button("Connect Codex"));
  const fallback = document.querySelector('[data-provider="codex"] [data-fallback="cli"]');
  assert.ok(fallback, "the fallback shows");
  assert.match(fallback!.textContent!, /codex login/);
  assert.match(fallback!.textContent!, /npm install -g @openai\/codex/);
  assert.ok(button("Copy: codex login"));
  await act(async () => root.unmount());
});

test("\"Not now\" on the Bot step finishes without a Bot", async () => {
  const finished: Array<Bot | null> = [];
  const root = await mount({ checkT3: async () => true, onFinish: (bot: Bot | null) => finished.push(bot), createBot: async () => { throw new Error("not expected"); } });
  await click(button("Skip for now"));
  await click(button("Continue"));
  assert.equal(step(), "bot");
  await click(button("Not now"));
  assert.deepEqual(finished, [null]);
  assert.equal(localStorage.getItem(FIRST_RUN_DONE_KEY), "1");
  await act(async () => root.unmount());
});

test("+ Add provider opens the same accounts list for the model picker", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(h(AddProviderButton, {})); await flush(); });
  await click(button(/Add provider/));
  assert.ok(document.querySelector('[data-provider="claudeAgent"]'));
  assert.ok(document.querySelector('[data-provider="codex"]'));
  await act(async () => root.unmount());
});

test("while checking T3 Code the wizard still offers Not now and Escape so a hanging probe never traps the user (S4)", async () => {
  const finished: Array<Bot | null> = [];
  const neverResolves = () => new Promise<boolean>(() => {});
  const root = await mount({ checkT3: neverResolves, onFinish: (bot: Bot | null) => finished.push(bot) });
  assert.equal(step(), "checking");
  await click(button("Not now"));
  assert.deepEqual(finished, [null]);
  assert.equal(localStorage.getItem(FIRST_RUN_DONE_KEY), "1");
  await act(async () => root.unmount());

  localStorage.clear();
  const escaped: Array<Bot | null> = [];
  const root2 = await mount({ checkT3: neverResolves, onFinish: (bot: Bot | null) => escaped.push(bot) });
  assert.equal(step(), "checking");
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await flush();
  });
  assert.deepEqual(escaped, [null]);
  await act(async () => root2.unmount());
});
