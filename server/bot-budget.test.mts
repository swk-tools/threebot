import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateBotSpendBudget,
  evaluatePreRunBudget,
  monthKeyIn,
  normalizeBotBudget,
  resolveBotBudget,
  sumMonthlyBotSpend,
  type BotBudgetConfig,
} from "./bot-budget.mts";

const NOW = Date.parse("2026-12-10T15:00:00Z");

test("normalizeBotBudget validates caps and drops invalid or empty budgets", () => {
  assert.equal(normalizeBotBudget(null), null);
  assert.equal(normalizeBotBudget({ monthlyMaxUsd: 0, perRunMaxUsd: -5 }), null);
  assert.equal(normalizeBotBudget({ monthlyMaxUsd: Number.NaN, perRunMaxUsd: Number.POSITIVE_INFINITY }), null);

  assert.deepEqual(
    normalizeBotBudget({ monthlyMaxUsd: 50, perRunMaxUsd: 2.5, warnRatio: 0.75, autoPause: false }),
    {
      monthlyMaxUsd: 50,
      perRunMaxUsd: 2.5,
      monthlyMaxTokens: null,
      perRunMaxTokens: null,
      warnRatio: 0.75,
      autoPause: false,
    },
  );
});

test("resolveBotBudget merges workspace defaults with per-bot overrides and supports explicit cap clearing", () => {
  const config: BotBudgetConfig = {
    default: { monthlyMaxUsd: 25, perRunMaxUsd: 2, warnRatio: 0.8, autoPause: true },
    bots: {
      researcher: { monthlyMaxUsd: 100 },
      unlimited: null,
      noRunCap: { perRunMaxUsd: null, autoPause: false },
    },
  };

  assert.deepEqual(resolveBotBudget("scout", config), {
    monthlyMaxUsd: 25,
    perRunMaxUsd: 2,
    monthlyMaxTokens: null,
    perRunMaxTokens: null,
    warnRatio: 0.8,
    autoPause: true,
  });

  assert.deepEqual(resolveBotBudget("researcher", config), {
    monthlyMaxUsd: 100,
    perRunMaxUsd: 2,
    monthlyMaxTokens: null,
    perRunMaxTokens: null,
    warnRatio: 0.8,
    autoPause: true,
  });

  assert.equal(resolveBotBudget("unlimited", config), null);

  assert.deepEqual(resolveBotBudget("noRunCap", config), {
    monthlyMaxUsd: 25,
    perRunMaxUsd: null,
    monthlyMaxTokens: null,
    perRunMaxTokens: null,
    warnRatio: 0.8,
    autoPause: false,
  });
});

test("sumMonthlyBotSpend aggregates only the requested bot in the current calendar month and timezone", () => {
  assert.equal(monthKeyIn("UTC", NOW), "2026-12");

  const records = [
    { bot: "scout", costUsd: 1.25, tokens: 10_000, day: "2026-12-01", runId: "r1" },
    { bot: "scout", costUsd: 0.75, tokens: 5_000, completedAt: "2026-12-10T12:00:00Z", runId: "r1" },
    { bot: "scout", costUsd: 2.5, tokens: 20_000, completedAt: "2026-12-10T14:00:00Z", runId: "r2" },
    // Previous month — excluded
    { bot: "scout", costUsd: 19.0, tokens: 99_000, day: "2026-11-30", runId: "r0" },
    // Different bot — excluded
    { bot: "builder", costUsd: 9.0, tokens: 50_000, day: "2026-12-05", runId: "r3" },
    // Negative / invalid cost — clamped to 0
    { bot: "scout", costUsd: -4, tokens: Number.NaN, day: "2026-12-09", runId: "r4" },
  ];

  const totals = sumMonthlyBotSpend(records, { bot: "scout", timeZone: "UTC", now: NOW });
  assert.deepEqual(totals, { month: "2026-12", costUsd: 4.5, tokens: 35_000, runs: 3 });

  // Timezone boundary: 2026-11-30T23:30:00Z is already 2026-12-01 in Europe/Istanbul (+03:00).
  const tzTotals = sumMonthlyBotSpend(
    [{ bot: "scout", costUsd: 3.2, completedAt: "2026-11-30T23:30:00Z", runId: "r-tz" }],
    { bot: "scout", timeZone: "Europe/Istanbul", now: NOW },
  );
  assert.equal(tzTotals.costUsd, 3.2);
  assert.equal(tzTotals.runs, 1);
});

test("evaluateBotSpendBudget flags ok, warning, monthly exceeded, per-run exceeded, and both exceeded", () => {
  const budget = { monthlyMaxUsd: 25, perRunMaxUsd: 2 };

  const ok = evaluateBotSpendBudget({ monthlyUsd: 10, runUsd: 0.5 }, budget);
  assert.equal(ok.state, "ok");
  assert.equal(ok.shouldAutoPause, false);
  assert.equal(ok.recommendation.action, "none");
  assert.equal(ok.monthly.remainingUsd, 15);
  assert.equal(ok.run.remainingUsd, 1.5);

  const warn = evaluateBotSpendBudget({ monthlyUsd: 21, runUsd: 0.5 }, budget);
  assert.equal(warn.state, "warning");
  assert.equal(warn.shouldAutoPause, false);
  assert.deepEqual(warn.warningScopes, ["monthly"]);
  assert.equal(warn.recommendation.action, "warn");
  assert.equal(warn.recommendation.scope, "monthly");
  assert.match(warn.reason ?? "", /Approaching monthly cost budget/);

  const monthlyOver = evaluateBotSpendBudget({ monthlyUsd: 26, runUsd: 0.4 }, budget);
  assert.equal(monthlyOver.state, "exceeded");
  assert.equal(monthlyOver.shouldAutoPause, true);
  assert.deepEqual(monthlyOver.exceededScopes, ["monthly"]);
  assert.equal(monthlyOver.monthly.remainingUsd, 0);
  assert.equal(monthlyOver.recommendation.action, "auto-pause");
  assert.equal(monthlyOver.recommendation.shouldPauseBot, true);
  assert.equal(monthlyOver.recommendation.scope, "monthly");
  assert.match(monthlyOver.reason ?? "", /Exceeded monthly cost budget \(\$26\.00 \/ \$25\.00\)/);

  const runOver = evaluateBotSpendBudget({ monthlyUsd: 5, runUsd: 2.5 }, budget);
  assert.equal(runOver.state, "exceeded");
  assert.equal(runOver.shouldAutoPause, true);
  assert.deepEqual(runOver.exceededScopes, ["run"]);
  assert.equal(runOver.recommendation.action, "auto-pause");
  assert.equal(runOver.recommendation.scope, "run");
  assert.match(runOver.reason ?? "", /Exceeded per-run cost budget \(\$2\.50 \/ \$2\.00\)/);

  const bothOver = evaluateBotSpendBudget({ monthlyUsd: 30, runUsd: 3.1 }, budget);
  assert.equal(bothOver.state, "exceeded");
  assert.deepEqual(bothOver.exceededScopes, ["monthly", "run"]);
  assert.equal(bothOver.recommendation.scope, "both");
  assert.match(bothOver.reason ?? "", /Exceeded monthly cost budget.*Exceeded per-run cost budget/);
});

test("evaluateBotSpendBudget respects autoPause: false as warn-only and evaluatePreRunBudget blocks over-cap runs", () => {
  const warnOnly = evaluateBotSpendBudget(
    { monthlyUsd: 40, runUsd: 1 },
    { monthlyMaxUsd: 25, autoPause: false },
  );
  assert.equal(warnOnly.state, "exceeded");
  assert.equal(warnOnly.shouldAutoPause, false);
  assert.equal(warnOnly.recommendation.action, "warn-only");
  assert.equal(warnOnly.recommendation.shouldPauseBot, false);

  const preBlocked = evaluatePreRunBudget(
    { monthlyUsd: 24.5, estimatedRunUsd: 1.0 },
    { monthlyMaxUsd: 25, perRunMaxUsd: 2 },
  );
  assert.equal(preBlocked.allowed, false);
  assert.equal(preBlocked.evaluation.state, "exceeded");
  assert.equal(preBlocked.evaluation.shouldAutoPause, true);

  const preAllowed = evaluatePreRunBudget(
    { monthlyUsd: 24.5, estimatedRunUsd: 1.0 },
    { monthlyMaxUsd: 25, perRunMaxUsd: 2, autoPause: false },
  );
  assert.equal(preAllowed.allowed, true);
  assert.equal(preAllowed.evaluation.state, "exceeded");
});
