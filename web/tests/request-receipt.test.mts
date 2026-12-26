import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { catalog as deCatalog } from "../../shared/i18n/locales/de.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const win = domWindow(new Window({ url: "http://request-receipt.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "PointerEvent", "KeyboardEvent", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "request-receipt-test",
    resolveId: (id) => id.endsWith("virtual:request-receipt") ? "\0request-receipt" : undefined,
    load: (id) => id === "\0request-receipt" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { I18nProvider } from ${JSON.stringify(join(src, "i18n/index.tsx"))};
      export * from ${JSON.stringify(join(src, "components/RequestReceipt.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:request-receipt", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "request-receipt-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  I18nProvider,
  RequestSeal,
  RequestReceipt,
  RuleActionMenu,
  formatReceiptSummary,
  receiptTone,
  approvalReceiptFromItem,
  questionReceiptFromItem,
  secretReceiptFromItem,
  buildApprovalRulePayload,
} = mod;

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("formatReceiptSummary produces concise 1-line summaries for approvals, questions, and secrets", () => {
  assert.equal(formatReceiptSummary({ kind: "approval", decision: "accept", requestKind: "command" }), "Approved bash command");
  assert.equal(formatReceiptSummary({ kind: "approval", decision: "acceptAlways", requestKind: "command" }), "Always allowed bash command");
  assert.equal(formatReceiptSummary({ kind: "approval", decision: "decline", requestKind: "file-change" }), "Denied file change");
  assert.equal(formatReceiptSummary({ kind: "approval", status: "expired", requestKind: "command" }), "Expired bash command");
  assert.equal(formatReceiptSummary({ kind: "question", status: "resolved", answer: "Yes" }), "Answered 'Yes'");
  assert.equal(formatReceiptSummary({ kind: "question", status: "resolved", answer: ["Option A", "Option B"] }), "Answered 'Option A, Option B'");
  assert.equal(formatReceiptSummary({ kind: "question", status: "cancelled" }), "Dismissed question");
  assert.equal(formatReceiptSummary({ kind: "secret", status: "saved", label: "login", host: "github.com" }), "Saved login for github.com");
  assert.equal(formatReceiptSummary({ kind: "secret", status: "saved", label: "login for github.com", host: "github.com" }), "Saved login for github.com");
  assert.equal(formatReceiptSummary({ kind: "secret", status: "declined", label: "API key" }), "Declined API key");
});

test("receiptTone and item extractors map T3 items safely without exposing secret values", () => {
  assert.equal(receiptTone({ kind: "approval", decision: "accept" }), "positive");
  assert.equal(receiptTone({ kind: "approval", decision: "decline" }), "negative");
  assert.equal(receiptTone({ kind: "approval", status: "expired" }), "neutral");

  const approval = approvalReceiptFromItem(
    { id: "a1", threadId: "t1", runId: "r1", ordinal: 1, status: "completed", title: "Run tests", type: "approval_request", requestKind: "command", decision: "accept", startedAt: null, completedAt: null, updatedAt: "", parentItemId: null },
  );
  assert.equal(formatReceiptSummary(approval), "Approved bash command");

  const question = questionReceiptFromItem(
    {
      id: "q1", threadId: "t1", runId: "r1", ordinal: 2, status: "completed", title: null, type: "user_input_request",
      questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] }],
      questionAnswer: { answers: { confirm: "y" } },
      startedAt: null, completedAt: null, updatedAt: "", parentItemId: null,
    },
  );
  assert.equal(formatReceiptSummary(question), "Answered 'Yes'");

  const secret = secretReceiptFromItem(
    {
      id: "s1", threadId: "t1", runId: "r1", ordinal: 3, status: "completed", title: null, type: "secret_request",
      secretStatus: "saved", label: "Login", url: "https://github.com/login",
      startedAt: null, completedAt: null, updatedAt: "", parentItemId: null,
    },
  );
  assert.equal(formatReceiptSummary(secret), "Saved login for github.com");
});

test("RequestSeal renders the verified Threebot request header seal", async () => {
  const view = await render(h(RequestSeal, { kind: "approval", status: "Waiting for you" }));
  try {
    const seal = view.container.querySelector("[data-threebot-seal='verified']");
    assert.ok(seal, "seal element exists with verified marker");
    assert.equal(seal.getAttribute("data-request-kind"), "approval");
    assert.match(seal.textContent ?? "", /Threebot request/);
    assert.match(seal.textContent ?? "", /Approval/);
    assert.match(seal.textContent ?? "", /Waiting for you/);
  } finally {
    await view.unmount();
  }
});

test("RequestReceipt starts collapsed to 1 line and toggles original details with Show/Hide", async () => {
  const view = await render(
    h(
      RequestReceipt,
      { kind: "approval", receipt: { kind: "approval", decision: "accept", requestKind: "command" }, statusLabel: "Allowed" },
      h("pre", { "data-testid": "orig-cmd" }, "npm test"),
    ),
  );
  try {
    const receipt = view.container.querySelector("[data-request-receipt]");
    assert.ok(receipt);
    assert.equal(receipt.getAttribute("data-receipt-expanded"), "false");
    assert.match(receipt.textContent ?? "", /Approved bash command\s*·\s*Show/);
    assert.equal(view.container.querySelector("[data-testid='orig-cmd']"), null, "details hidden while collapsed");

    const toggle = view.container.querySelector<HTMLButtonElement>("button");
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");

    await act(async () => { toggle.click(); });

    assert.equal(receipt.getAttribute("data-receipt-expanded"), "true");
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(toggle.textContent, "Hide");
    const detailsId = toggle.getAttribute("aria-controls");
    assert.ok(detailsId);
    const details = document.getElementById(detailsId);
    assert.ok(details);
    assert.ok(details.querySelector("[data-threebot-seal='verified']"), "expanded view retains RequestSeal");
    assert.equal(details.querySelector("[data-testid='orig-cmd']")?.textContent, "npm test");

    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(toggle.textContent, "Show");
    assert.equal(view.container.querySelector("[data-testid='orig-cmd']"), null);
  } finally {
    await view.unmount();
  }
});

test("buildApprovalRulePayload constructs structured allow and deny rule payloads", () => {
  const fixedNow = () => "2026-12-10T01:00:00.000Z";
  const allow = buildApprovalRulePayload({
    policy: "allow",
    requestKind: "command",
    prompt: "git   status\n--short",
    requestId: "req-1",
    now: fixedNow,
  });
  assert.deepEqual(allow, {
    policy: "allow",
    bucket: "allowWithoutAsking",
    pattern: "command: git status --short",
    requestKind: "command",
    target: "git status --short",
    requestId: "req-1",
    createdAt: "2026-12-10T01:00:00.000Z",
  });

  const deny = buildApprovalRulePayload({
    policy: "deny",
    requestKind: "file-change",
    title: "Edit .env",
    now: fixedNow,
  });
  assert.equal(deny.policy, "deny");
  assert.equal(deny.bucket, "neverAllow");
  assert.equal(deny.pattern, "file-change: Edit .env");
});

test("RuleActionMenu opens, emits Always/Never payloads, and closes cleanly", async () => {
  const saved: unknown[] = [];
  // A caller that still passes botSlug gets no scope choice: saved rules are global.
  const props: Record<string, unknown> = {
    requestKind: "command",
    prompt: "npm run lint",
    requestId: "req-99",
    botSlug: "builder",
    onSaveRule: (payload: unknown) => { saved.push(payload); },
  };
  const view = await render(h(RuleActionMenu, props));
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("button[aria-haspopup='menu']");
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");

    // Open menu and pick Always
    await act(async () => { trigger.click(); });
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(view.container.querySelector("[aria-label='Rule scope']"), null, "rules are global, so the card offers no scope choice");
    assert.doesNotMatch(view.container.textContent ?? "", /This Bot|All Bots/);
    const allowBtn = view.container.querySelector<HTMLButtonElement>("[data-rule-policy='allow']");
    assert.ok(allowBtn);
    await act(async () => { allowBtn.click(); });

    assert.equal(saved.length, 1);
    assert.equal((saved[0] as any).policy, "allow");
    assert.equal((saved[0] as any).bucket, "allowWithoutAsking");
    assert.equal((saved[0] as any).pattern, "command: npm run lint");
    assert.equal((saved[0] as any).scope, undefined);
    assert.equal((saved[0] as any).botSlug, undefined);
    assert.equal(trigger.getAttribute("aria-expanded"), "false", "menu closes after save");

    // Reopen and pick Never
    await act(async () => { trigger.click(); });
    const denyBtn = view.container.querySelector<HTMLButtonElement>("[data-rule-policy='deny']");
    assert.ok(denyBtn);
    await act(async () => { denyBtn.click(); });

    assert.equal(saved.length, 2);
    assert.equal((saved[1] as any).policy, "deny");
    assert.equal((saved[1] as any).bucket, "neverAllow");
    assert.equal((saved[1] as any).scope, undefined);
    assert.equal((saved[1] as any).botSlug, undefined);
  } finally {
    await view.unmount();
  }
});

test("RuleActionMenu shows an inline alert and stays open when persistence rejects", async () => {
  const view = await render(
    h(RuleActionMenu, {
      requestKind: "command",
      prompt: "rm -rf build",
      onSaveRule: async () => { throw new Error("network down"); },
    }),
  );
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("button[aria-haspopup='menu']")!;
    await act(async () => { trigger.click(); });
    const denyBtn = view.container.querySelector<HTMLButtonElement>("[data-rule-policy='deny']")!;
    await act(async () => { denyBtn.click(); });

    const alert = view.container.querySelector("[role='alert']");
    assert.ok(alert);
    assert.match(alert.textContent ?? "", /Couldn't save rule/);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
  } finally {
    await view.unmount();
  }
});

test("buildApprovalRulePayload refuses a rule it would have to shorten or that copies a credential", () => {
  const base = { policy: "allow" as const, requestKind: "command" };
  assert.equal(buildApprovalRulePayload({ ...base, prompt: "x".repeat(161) }), null, "a target too long to hold is refused, never cut down");
  assert.equal(buildApprovalRulePayload({ ...base, prompt: 'curl -H "Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwx" https://api.example.com' }), null);
  assert.equal(buildApprovalRulePayload({ ...base, prompt: "open https://api.example.com/cb?access_token=abcdef1234567890" }), null);
  assert.equal(buildApprovalRulePayload({ ...base, prompt: "   " }), null, "an action with no text has no line to match");
  const ok = buildApprovalRulePayload({ ...base, prompt: "MCP Tool browser_navigate" });
  assert.equal(ok?.pattern, "command: MCP Tool browser_navigate");
});

test("RuleActionMenu offers no rule when the action can't be stored as one, and says so in the active locale", async () => {
  const saved: unknown[] = [];
  const view = await render(
    h(I18nProvider, { initialLocale: "de", persist: false, syncDocument: false, loaders: { de: async () => ({ default: deCatalog }) } },
      h(RuleActionMenu, {
        requestKind: "command",
        prompt: 'open https://api.example.com/cb?access_token=abcdef1234567890',
        onSaveRule: (payload: unknown) => { saved.push(payload); },
      })),
  );
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("button[aria-haspopup='menu']")!;
    await act(async () => { trigger.click(); });
    const allowBtn = view.container.querySelector<HTMLButtonElement>("[data-rule-policy='allow']");
    const denyBtn = view.container.querySelector<HTMLButtonElement>("[data-rule-policy='deny']");
    assert.equal(allowBtn?.disabled, true);
    assert.equal(denyBtn?.disabled, true);
    assert.match(view.container.textContent ?? "", /Eine Regel darf kein Passwort/);
    await act(async () => { allowBtn?.click(); });
    assert.equal(saved.length, 0, "nothing is saved, and nothing is silently shortened");
  } finally {
    await view.unmount();
  }
});
