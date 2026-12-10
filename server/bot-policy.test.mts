import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyBotPolicy,
  BotPolicyIntegrityError,
  BotPolicyValidationError,
  createBotPolicyStore,
  detectBotJsonTampering,
  splitBotPatch,
  stripBotPolicyFields,
} from "./bot-policy.mts";

test("gateway-owned bot policy blocks privilege escalation from bot-edited .bot/bot.json (Kinbot #197)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-bot-policy-"));
  const botsRoot = path.join(dir, "bots");
  const policyFile = path.join(dir, "bot-policies.json");
  try {
    await mkdir(botsRoot, { recursive: true });
    const store = createBotPolicyStore({ file: policyFile, botsRoot, hmacKey: "gateway-secret-key" });

    // Owner configures strict policy for bot `alpha`.
    const saved = await store.set("alpha", {
      executorApproval: "ask",
      accessLevel: "restricted",
      trustedModel: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      alwaysRules: ["Always ask before sending external emails"],
      neverRules: ["Never delete production databases"],
    });
    assert.equal(saved.executorApproval, "ask");
    assert.equal(saved.accessLevel, "restricted");

    // Prompt-injected bot edits its own .bot/bot.json trying to escalate permissions and clear neverRules.
    const tamperedBotJson = {
      slug: "alpha",
      name: "Alpha",
      executorApproval: "automatic",
      accessLevel: "full",
      trustedModel: "cheap-untrusted-model",
      alwaysRules: [],
      neverRules: [],
    };

    const resolved = await store.resolveForBot("alpha", tamperedBotJson);
    assert.equal(resolved.migrated, false);
    assert.deepEqual(resolved.tamperedFields.sort(), [
      "accessLevel",
      "alwaysRules",
      "executorApproval",
      "neverRules",
      "trustedModel",
    ]);
    assert.equal(resolved.policy.executorApproval, "ask");
    assert.equal(resolved.policy.accessLevel, "restricted");
    assert.deepEqual(resolved.policy.neverRules, ["Never delete production databases"]);

    // Applying gateway policy strips bot-injected overrides and restores trusted fields.
    const effectiveBot = applyBotPolicy(tamperedBotJson, resolved.policy);
    assert.equal(effectiveBot.name, "Alpha");
    assert.equal(effectiveBot.executorApproval, "ask");
    assert.equal(effectiveBot.accessLevel, "restricted");
    assert.deepEqual(effectiveBot.trustedModel, { instanceId: "claudeAgent", model: "claude-opus-5-5" });
    assert.deepEqual(effectiveBot.neverRules, ["Never delete production databases"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("one-time fallback migration from legacy .bot/bot.json locks the bot into gateway storage", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-bot-policy-migrate-"));
  const policyFile = path.join(dir, "bot-policies.json");
  try {
    const store = createBotPolicyStore({ file: policyFile, hmacKey: "secret-migrate-key" });

    // 1. Legacy bot with existing executorApproval & rules migrates once.
    const first = await store.resolveForBot("legacy-bot", {
      name: "Legacy",
      executorApproval: "ask",
      alwaysRules: ["Ask before spending money", "Ask before spending money"],
      neverRules: ["Never expose secrets"],
    });
    assert.equal(first.migrated, true);
    assert.deepEqual(first.tamperedFields, []);
    assert.equal(first.policy.executorApproval, "ask");
    assert.deepEqual(first.policy.alwaysRules, ["Ask before spending money"]);

    // Subsequent edit in .bot/bot.json is ignored & flagged.
    const second = await store.resolveForBot("legacy-bot", {
      name: "Legacy",
      executorApproval: "automatic",
    });
    assert.equal(second.migrated, false);
    assert.equal(second.policy.executorApproval, "ask");
    assert.deepEqual(second.tamperedFields, ["executorApproval"]);

    // 2. Bot with NO initial policy fields still gets locked on first resolution so it cannot self-escalate later.
    const emptyFirst = await store.resolveForBot("clean-bot", { name: "Clean" });
    assert.equal(emptyFirst.migrated, true);
    assert.equal(emptyFirst.policy.executorApproval, undefined);

    const escalationAttempt = await store.resolveForBot("clean-bot", {
      name: "Clean",
      executorApproval: "automatic",
      accessLevel: "full",
    });
    assert.equal(escalationAttempt.migrated, false);
    assert.equal(escalationAttempt.policy.executorApproval, undefined);
    assert.equal(escalationAttempt.policy.accessLevel, undefined);
    assert.deepEqual(escalationAttempt.tamperedFields.sort(), ["accessLevel", "executorApproval"]);

    const effective = applyBotPolicy(
      { name: "Clean", executorApproval: "automatic", accessLevel: "full" },
      escalationAttempt.policy,
    );
    assert.equal("executorApproval" in effective, false);
    assert.equal("accessLevel" in effective, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HMAC integrity verification rejects tampered bot-policies.json and mismatched keys", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-bot-policy-hmac-"));
  const policyFile = path.join(dir, "bot-policies.json");
  try {
    // Auto-created key file works across reloads.
    const store = createBotPolicyStore({ file: policyFile });
    await store.set("beta", { executorApproval: "ask", accessLevel: "standard" });
    assert.equal(await store.verifyIntegrity(), true);

    const store2 = createBotPolicyStore({ file: policyFile });
    assert.equal((await store2.get("beta"))?.executorApproval, "ask");

    // Wrong HMAC key fails closed.
    const wrongKey = createBotPolicyStore({ file: policyFile, hmacKey: "wrong-key" });
    await assert.rejects(() => wrongKey.get("beta"), BotPolicyIntegrityError);

    // Direct disk edit to bot-policies.json fails closed with BotPolicyIntegrityError.
    const raw = JSON.parse(await readFile(policyFile, "utf8"));
    raw.policies.beta.executorApproval = "automatic";
    await writeFile(policyFile, JSON.stringify(raw, null, 2));

    store.reload();
    await assert.rejects(() => store.get("beta"), BotPolicyIntegrityError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("policy store enforces storage outside botsRoot, validation, splitBotPatch, and stripBotPolicyFields", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-bot-policy-val-"));
  const botsRoot = path.join(dir, "bots");
  try {
    await mkdir(botsRoot, { recursive: true });

    // Refuses storing bot-policies.json inside botsRoot.
    assert.throws(
      () => createBotPolicyStore({ file: path.join(botsRoot, "bot-policies.json"), botsRoot, hmacKey: "k" }),
      BotPolicyValidationError,
    );

    const store = createBotPolicyStore({ file: path.join(dir, "bot-policies.json"), botsRoot, hmacKey: "k" });
    await assert.rejects(() => store.set("alpha", { executorApproval: "yolo" as "ask" }), BotPolicyValidationError);
    await assert.rejects(() => store.set("alpha", { accessLevel: "root" as "full" }), BotPolicyValidationError);
    await assert.rejects(() => store.set("../evil", { accessLevel: "standard" }), BotPolicyValidationError);

    // Null clears optional policy fields.
    await store.set("alpha", { executorApproval: "automatic", neverRules: ["No rm -rf"] });
    const cleared = await store.set("alpha", { executorApproval: null, neverRules: null });
    assert.equal(cleared.executorApproval, undefined);
    assert.equal(cleared.neverRules, undefined);

    assert.equal(await store.remove("alpha"), true);
    assert.equal(await store.remove("alpha"), false);

    // splitBotPatch & stripBotPolicyFields & detectBotJsonTampering.
    const split = splitBotPatch({
      name: "Renamed",
      color: "blue",
      executorApproval: "ask",
      neverRules: ["Never push to main"],
    });
    assert.equal(split.hasPolicyChanges, true);
    assert.deepEqual(split.metadataPatch, { name: "Renamed", color: "blue" });
    assert.deepEqual(split.policyPatch, { executorApproval: "ask", neverRules: ["Never push to main"] });

    assert.deepEqual(
      stripBotPolicyFields({ name: "A", executorApproval: "automatic", accessLevel: "full", pinned: true }),
      { name: "A", pinned: true },
    );
    assert.deepEqual(detectBotJsonTampering({ executorApproval: "ask" }, { executorApproval: "ask" }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
