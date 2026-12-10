import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "http://catalog-store.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "localStorage",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "catalog-store-test-entry",
      resolveId: (id) => (id.endsWith("virtual:catalog-store") ? "\0catalog-store" : undefined),
      load: (id) =>
        id === "\0catalog-store"
          ? `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { TemplateStore } from ${JSON.stringify(join(src, "components/TemplateStore.tsx"))};
        export { offlineCatalogResponse, getBundledCatalogFallback } from ${JSON.stringify(join(src, "lib/catalog.ts"))};
      `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:catalog-store", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "catalog-store-"));
const bundleFile = join(directory, "bundle.mjs");
await writeFile(bundleFile, entryChunk(bundle).code);
const { createElement: h, act, createRoot, TemplateStore, offlineCatalogResponse } = await import(
  pathToFileURL(bundleFile).href
);

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
});

const click = async (el: HTMLElement | null | undefined) => {
  assert.ok(el, "expected interactive element to exist");
  await act(async () => el.click());
};

const setInputValue = async (el: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) => {
  assert.ok(el, "expected input element to exist");
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
};

test("TemplateStore filters categories, previews v2 detail sheet with zero-token gate scripts, creates Bots, and exports .threebot.json with PR URL", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;

  const createdPayloads: any[] = [];
  const installedSkills: string[] = [];
  const installedConnectors: string[] = [];
  const root = createRoot(document.body);
  try {
    await act(async () =>
      root.render(
        h(TemplateStore, {
          initialCatalog: offlineCatalogResponse(),
          onCreateBot: async (payload) => {
            createdPayloads.push(payload);
          },
          onInstallConnector: async (connector) => {
            installedConnectors.push(connector.id);
          },
          onInstallSkill: async (slug) => {
            installedSkills.push(slug);
          },
        }),
      ),
    );

    // Renders all 14+ templates initially
    const initialCards = document.querySelectorAll("[data-template-id]");
    assert.ok(initialCards.length >= 14, `expected >= 14 template cards, got ${initialCards.length}`);

    // Category pill filtering works
    const engPill = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Template categories"] button')].find(
      (b) => b.textContent?.trim() === "Engineering",
    );
    await click(engPill);
    const engCards = document.querySelectorAll("[data-template-id]");
    assert.equal(engCards.length, 2);

    // Open PR Security Reviewer detail sheet
    const prCard = document.querySelector<HTMLButtonElement>('[data-template-id="pr-security-reviewer"]');
    await click(prCard);
    const detail = document.querySelector(".template-detail-modal");
    assert.ok(detail, "detail modal opened");
    assert.match(detail.textContent ?? "", /What it does/);
    assert.match(detail.textContent ?? "", /What it does not do/);
    assert.match(detail.textContent ?? "", /Zero-token preflight gate script/);
    assert.match(detail.textContent ?? "", /gh pr list/);

    // 1-click install recommended connector & skill
    await click(detail.querySelector<HTMLButtonElement>('[aria-label="Install connector GitHub"]'));
    assert.deepEqual(installedConnectors, ["github"]);
    await click(detail.querySelector<HTMLButtonElement>('[aria-label="Install skill code-review"]'));
    assert.deepEqual(installedSkills, ["code-review"]);

    // Create Bot from template emits v2 creation payload
    const createBtn = [...detail.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Create Bot",
    );
    await click(createBtn);
    assert.equal(createdPayloads.length, 1);
    assert.equal(createdPayloads[0].name, "PR Security Reviewer");
    assert.equal(createdPayloads[0].shape, "object:shield");
    assert.equal(createdPayloads[0].color, "blue");
    assert.match(createdPayloads[0].instructions, /## What this Bot does/);
    assert.match(createdPayloads[0].instructions, /## What this Bot doesn't do/);

    // Share as Template modal exports .threebot.json (v2) with secret redaction & GitHub PR URL
    const shareBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Share as Template"),
    );
    await click(shareBtn);
    const shareModal = document.querySelector(".share-template-modal");
    assert.ok(shareModal, "Share as Template modal opened");

    await setInputValue(shareModal.querySelector<HTMLInputElement>('input[aria-label="Template name"]'), "Audit Helper");
    await setInputValue(
      shareModal.querySelector<HTMLInputElement>('input[aria-label="Template tagline"]'),
      "Audits logs without touching secrets",
    );
    await setInputValue(
      shareModal.querySelector<HTMLTextAreaElement>('textarea[aria-label="Template instructions does"]'),
      "Inspect logs safely (never leak ghp_abcdefghijklmnopqrstuv123456).",
    );

    const generateBtn = [...shareModal.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Generate .threebot.json"),
    );
    await click(generateBtn);

    const exportedPre = shareModal.querySelector("[data-export-json]");
    assert.ok(exportedPre, "exported JSON preview rendered");
    const parsedExport = JSON.parse(exportedPre.textContent ?? "{}");
    assert.equal(parsedExport.schemaVersion, "threebot-template-v2");
    assert.equal(parsedExport.id, "audit-helper");
    assert.equal(parsedExport.starterPrompts.length, 3);
    assert.equal(exportedPre.textContent?.includes("ghp_abcdef"), false, "secret token redacted");

    const prLink = shareModal.querySelector<HTMLAnchorElement>("a[data-catalog-pr-link]");
    assert.ok(prLink, "pre-filled GitHub PR link rendered");
    assert.match(prLink.href, /^https:\/\/github\.com\/swk-tools\/threebot-catalog\/new\/main\?/);
    assert.equal(new URL(prLink.href).searchParams.get("filename"), "templates/audit-helper.json");
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
    document.body.replaceChildren();
  }
});
