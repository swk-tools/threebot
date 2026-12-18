import assert from "node:assert/strict";
import test from "node:test";
import { chatLimits } from "../src/lib/chatLimits.ts";
import { parseProviderUsageLimits } from "../../shared/usage.mts";

const providers = parseProviderUsageLimits({ providers: [
  { instanceId: "hub-a", displayName: "CLIProxyAPI · codex 1", driver: "codex", usageLimits: {
    windows: [{ id: "weekly", usedPercent: 70 }],
  } },
  { instanceId: "local", displayName: "Local", driver: "codex", usageLimits: {
    windows: [
      { id: "weekly", usedPercent: 99.9, resetsAt: "2026-12-18T00:00:00Z" },
      { id: "session", usedPercent: 100 },
    ],
  } },
] });

test("switches accounts by exact instance without guessing from driver, name or prefix", () => {
  assert.deepEqual(chatLimits(providers, "proxy", 0), []);
  const [row] = chatLimits(providers, "hub-a", 0);
  assert.equal(row.name, "CLIProxyAPI · codex 1");
  assert.equal(row.remaining, 30);
  assert.deepEqual(chatLimits(providers, "local", 0).map(row => row.remaining), [1, 0]);
});

test("expires only the reset window and hides unavailable providers", () => {
  const now = Date.parse("2026-12-18T00:00:00Z");
  assert.deepEqual(chatLimits(providers, "local", now).map(row => row.id), ["session"]);
  assert.deepEqual(chatLimits(providers.map(p => ({ ...p, unavailable: true })), "local", now), []);
});
