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
        export { CatalogStore } from ${JSON.stringify(join(src, "components/CatalogStore.tsx"))};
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
const { createElement: h, act, createRoot, CatalogStore, TemplateStore, offlineCatalogResponse } = await import(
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

test("CatalogStore falls back offline, connects official OAuth connectors, and gates stdio connectors behind an explicit Security Review Modal", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;

  const installedCalls: Array<{ id: string; input: any }> = [];
  const root = createRoot(document.body);
  try {
    await act(async () =>
      root.render(
        h(CatalogStore, {
          onInstallConnector: async (connector, input) => {
            installedCalls.push({ id: connector.id, input });
          },
        }),
      ),
    );

    // Offline indicator and both trust tiers rendered
    assert.ok(document.querySelector('[data-catalog-offline="true"]'), "shows offline snapshot badge");
    assert.ok(document.querySelector('[data-connector-id="tuyo"] [data-badge="official-http-oauth"]'));
    assert.ok(document.querySelector('[data-connector-id="postgres-readonly"] [data-badge="community-stdio"]'));

    // 1. Official HTTP OAuth connector installs cleanly on click
    const tuyoBtn = document.querySelector<HTMLButtonElement>('[aria-label="Connect Tuyo"]');
    await click(tuyoBtn);
    assert.equal(installedCalls.length, 1);
    assert.equal(installedCalls[0].id, "tuyo");
    assert.deepEqual(installedCalls[0].input, { enabled: true, url: "https://mcp.tuyo.com/mcp" });

    // 2. Community stdio connector MUST NOT auto-save; must open explicit Security Review Modal
    const pgBtn = document.querySelector<HTMLButtonElement>('[aria-label="Review and install PostgreSQL (Read-Only)"]');
    await click(pgBtn);
    assert.equal(installedCalls.length, 1, "stdio connector must never save before explicit review");

    const modal = document.querySelector(".stdio-review-modal");
    assert.ok(modal, "Security Review Modal is open");
    assert.equal(modal.querySelector("[data-review-command]")?.textContent?.trim(), "npx");

    const approveBtn = modal.querySelector<HTMLButtonElement>('[aria-label="Approve and install PostgreSQL (Read-Only)"]');
    assert.ok(approveBtn, "Approve & Install button exists");
    assert.equal(approveBtn.disabled, true, "disabled before required env & explicit review checkbox");

    // Fill required POSTGRES_URL secret
    const pgInput = modal.querySelector<HTMLInputElement>('input[aria-label="POSTGRES_URL"]');
    assert.equal(pgInput?.type, "password", "secret env var uses password input");
    await setInputValue(pgInput, "postgresql://readonly@db.example.com:5432/analytics");
    assert.equal(approveBtn.disabled, true, "still disabled until explicit review checkbox is checked");

    // Check explicit review checkbox
    const reviewCheckbox = modal.querySelector<HTMLInputElement>(
      'input[aria-label="I have reviewed the command, arguments, and environment variables"]',
    );
    await click(reviewCheckbox);
    assert.equal(approveBtn.disabled, false, "enabled after required env & explicit review acknowledgment");

    // Reject shell injection if user pastes unsafe args
    const argsTextarea = modal.querySelector<HTMLTextAreaElement>('textarea[aria-label="Command arguments"]');
    await setInputValue(argsTextarea, "-y\n@modelcontextprotocol/server-postgres; rm -rf /");
    assert.equal(approveBtn.disabled, true, "disabled when args contain shell metacharacters");

    // Restore clean args and confirm
    await setInputValue(argsTextarea, "-y\n@modelcontextprotocol/server-postgres");
    assert.equal(approveBtn.disabled, false);
    await click(approveBtn);

    assert.equal(installedCalls.length, 2, "stdio connector saves only after explicit confirmation");
    assert.equal(installedCalls[1].id, "postgres-readonly");
    assert.deepEqual(installedCalls[1].input, {
      enabled: true,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres"],
      env: { POSTGRES_URL: { secret: "postgresql://readonly@db.example.com:5432/analytics" } },
    });
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
    document.body.replaceChildren();
  }
});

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
