// Per-bot monthly USD and per-run spend budget helpers.
// Complements `server/bot-usage.mts` by delegating threshold evaluation directly to
// `evaluateBudget` and timezone day bucketing to `dayIn` without duplicating their logic.
import { dayIn, evaluateBudget, type BudgetEvaluation, type UsageBudget } from "./bot-usage.mts";

export type BudgetScope = "monthly" | "run";

export type BotSpendBudget = {
  /** Maximum cumulative USD spend for a Bot in the current calendar month. */
  monthlyMaxUsd?: number | null;
  /** Maximum USD spend permitted for a single run. */
  perRunMaxUsd?: number | null;
  /** Optional monthly token cap (delegated to `evaluateBudget`). */
  monthlyMaxTokens?: number | null;
  /** Optional per-run token cap (delegated to `evaluateBudget`). */
  perRunMaxTokens?: number | null;
  /** Soft warning threshold ratio in `(0, 1)`; defaults to `0.8`. */
  warnRatio?: number;
  /**
   * Whether exceeding a configured cap recommends auto-pausing the Bot.
   * Defaults to `true` when omitted so caps protect spend by default; pass `false` for warn-only.
   */
  autoPause?: boolean;
};

export type BotBudgetConfig = {
  /** Workspace-wide default budget applied when a Bot has no override. */
  default?: BotSpendBudget | null;
  /** Per-bot budget overrides keyed by Bot slug. */
  bots?: Record<string, BotSpendBudget | null | undefined>;
};

export type BotSpendRecord = {
  bot: string;
  costUsd: number;
  tokens?: number;
  /** `YYYY-MM-DD` day string in the target timezone, if already bucketed. */
  day?: string;
  /** ISO timestamp when the run/turn completed (used when `day` is absent). */
  completedAt?: string;
  /** Optional run identifier for counting distinct runs. */
  runId?: string;
};

export type MonthlyBotSpend = {
  /** Calendar month key (`YYYY-MM`) in the evaluated timezone. */
  month: string;
  costUsd: number;
  tokens: number;
  runs: number;
};

export type BotSpendSnapshot = {
  /** Cumulative USD spent by this Bot in the current calendar month. */
  monthlyUsd: number;
  /** Optional cumulative tokens in the current calendar month. */
  monthlyTokens?: number;
  /** USD spent by the current or most recent run. */
  runUsd?: number;
  /** Optional tokens consumed by the current or most recent run. */
  runTokens?: number;
};

export type ScopeBudgetEvaluation = BudgetEvaluation & {
  scope: BudgetScope;
  spentUsd: number;
  limitUsd: number | null;
  remainingUsd: number | null;
  ratioUsd: number | null;
};

export type BudgetPauseRecommendation = {
  action: "none" | "warn" | "warn-only" | "auto-pause";
  scope: BudgetScope | "both" | null;
  shouldPauseBot: boolean;
  message: string | null;
};

export type BotBudgetEvaluation = BudgetEvaluation & {
  exceededScopes: BudgetScope[];
  warningScopes: BudgetScope[];
  monthly: ScopeBudgetEvaluation;
  run: ScopeBudgetEvaluation;
  recommendation: BudgetPauseRecommendation;
};

export type PreRunBudgetCheck = {
  /** False when auto-pause is triggered by monthly or estimated run caps. */
  allowed: boolean;
  evaluation: BotBudgetEvaluation;
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const positiveCap = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

const nonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const validWarnRatio = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1 ? value : undefined;

function hasAnyCap(budget: BotSpendBudget): boolean {
  return positiveCap(budget.monthlyMaxUsd) !== null
    || positiveCap(budget.perRunMaxUsd) !== null
    || positiveCap(budget.monthlyMaxTokens) !== null
    || positiveCap(budget.perRunMaxTokens) !== null;
}

/**
 * Sanitizes an untrusted budget configuration object, dropping invalid or non-positive caps.
 * Returns null if no valid cap is configured.
 */
export function normalizeBotBudget(raw: unknown): BotSpendBudget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const normalized: BotSpendBudget = {
    monthlyMaxUsd: positiveCap(input.monthlyMaxUsd),
    perRunMaxUsd: positiveCap(input.perRunMaxUsd),
    monthlyMaxTokens: positiveCap(input.monthlyMaxTokens),
    perRunMaxTokens: positiveCap(input.perRunMaxTokens),
    ...(validWarnRatio(input.warnRatio) !== undefined ? { warnRatio: validWarnRatio(input.warnRatio) } : {}),
    ...(typeof input.autoPause === "boolean" ? { autoPause: input.autoPause } : {}),
  };
  return hasAnyCap(normalized) ? normalized : null;
}

/**
 * Resolves the effective spend budget for `botSlug` by merging workspace defaults with
 * per-bot overrides. Explicit `null` fields on a Bot override clear inherited caps.
 */
export function resolveBotBudget(botSlug: string, config?: BotBudgetConfig | null): BotSpendBudget | null {
  if (!config) return null;
  const base = config.default && typeof config.default === "object" ? config.default : null;
  const overrideEntry = config.bots && Object.prototype.hasOwnProperty.call(config.bots, botSlug)
    ? config.bots[botSlug]
    : undefined;

  // Explicit `bots[slug] = null` disables budgets for this Bot even when a workspace default exists.
  if (overrideEntry === null) return null;

  const pickCap = (key: "monthlyMaxUsd" | "perRunMaxUsd" | "monthlyMaxTokens" | "perRunMaxTokens"): number | null => {
    if (overrideEntry && Object.prototype.hasOwnProperty.call(overrideEntry, key)) {
      return positiveCap(overrideEntry[key]);
    }
    return base ? positiveCap(base[key]) : null;
  };

  const warnRatio = validWarnRatio(overrideEntry?.warnRatio) ?? validWarnRatio(base?.warnRatio);
  const autoPause = typeof overrideEntry?.autoPause === "boolean"
    ? overrideEntry.autoPause
    : typeof base?.autoPause === "boolean"
      ? base.autoPause
      : undefined;

  const merged: BotSpendBudget = {
    monthlyMaxUsd: pickCap("monthlyMaxUsd"),
    perRunMaxUsd: pickCap("perRunMaxUsd"),
    monthlyMaxTokens: pickCap("monthlyMaxTokens"),
    perRunMaxTokens: pickCap("perRunMaxTokens"),
    ...(warnRatio !== undefined ? { warnRatio } : {}),
    ...(autoPause !== undefined ? { autoPause } : {}),
  };
  return hasAnyCap(merged) ? merged : null;
}

/** Calendar month key (`YYYY-MM`) for an instant in `timeZone` (falls back to UTC via `dayIn`). */
export function monthKeyIn(timeZone: string | undefined, now = Date.now()): string {
  return dayIn(timeZone, now).slice(0, 7);
}

/**
 * Aggregates a Bot's spend records within the current calendar month in `timeZone`.
 */
export function sumMonthlyBotSpend(
  records: readonly BotSpendRecord[],
  { bot, timeZone, now = Date.now() }: { bot: string; timeZone?: string; now?: number },
): MonthlyBotSpend {
  const month = monthKeyIn(timeZone, now);
  let costUsd = 0;
  let tokens = 0;
  let unkeyedRuns = 0;
  const runIds = new Set<string>();

  for (const record of records) {
    if (!record || record.bot !== bot) continue;
    let recordDay: string | null = null;
    if (typeof record.day === "string" && DAY_RE.test(record.day)) {
      recordDay = record.day;
    } else if (typeof record.completedAt === "string") {
      const parsed = Date.parse(record.completedAt);
      if (Number.isFinite(parsed)) recordDay = dayIn(timeZone, parsed);
    }
    if (!recordDay || !recordDay.startsWith(month)) continue;
    costUsd += nonNegative(record.costUsd);
    tokens += nonNegative(record.tokens);
    if (typeof record.runId === "string" && record.runId) runIds.add(record.runId);
    else unkeyedRuns += 1;
  }

  return {
    month,
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    tokens: Math.round(tokens),
    runs: runIds.size + unkeyedRuns,
  };
}

function labelScopeReason(scope: BudgetScope, baseReason: string | null): string | null {
  if (!baseReason) return null;
  const qualifier = scope === "monthly" ? "monthly" : "per-run";
  return baseReason.replace(/^(Exceeded|Approaching)\s+/, `$1 ${qualifier} `);
}

function evaluateScope(
  scope: BudgetScope,
  totals: { tokens: number; costUsd: number },
  limitUsd: number | null,
  limitTokens: number | null,
  warnRatio: number | undefined,
  autoPause: boolean,
): ScopeBudgetEvaluation {
  const spentUsd = nonNegative(totals.costUsd);
  const spentTokens = nonNegative(totals.tokens);
  const usageBudget: UsageBudget | null = limitUsd !== null || limitTokens !== null
    ? {
        maxCostUsd: limitUsd,
        maxTokens: limitTokens,
        ...(warnRatio !== undefined ? { warnRatio } : {}),
        autoPause,
      }
    : null;

  const base = evaluateBudget({ tokens: spentTokens, costUsd: spentUsd }, usageBudget);
  return {
    scope,
    state: base.state,
    shouldAutoPause: base.shouldAutoPause,
    reason: labelScopeReason(scope, base.reason),
    spentUsd,
    limitUsd,
    remainingUsd: limitUsd !== null ? Math.max(0, Math.round((limitUsd - spentUsd) * 1_000_000) / 1_000_000) : null,
    ratioUsd: limitUsd !== null ? spentUsd / limitUsd : null,
  };
}

function combinedScope(scopes: readonly BudgetScope[]): BudgetScope | "both" | null {
  if (scopes.length === 0) return null;
  if (scopes.length >= 2) return "both";
  return scopes[0]!;
}

/**
 * Evaluates a Bot's monthly and per-run spend against configured caps by delegating
 * core budget checks to `evaluateBudget` in `server/bot-usage.mts`, and returns an
 * actionable auto-pause recommendation when caps are exceeded.
 */
export function evaluateBotSpendBudget(
  usage: BotSpendSnapshot,
  budget?: BotSpendBudget | null,
): BotBudgetEvaluation {
  const autoPause = budget?.autoPause !== false;
  const warnRatio = validWarnRatio(budget?.warnRatio);

  const monthly = evaluateScope(
    "monthly",
    { costUsd: usage.monthlyUsd, tokens: usage.monthlyTokens ?? 0 },
    positiveCap(budget?.monthlyMaxUsd),
    positiveCap(budget?.monthlyMaxTokens),
    warnRatio,
    autoPause,
  );

  const run = evaluateScope(
    "run",
    { costUsd: usage.runUsd ?? 0, tokens: usage.runTokens ?? 0 },
    positiveCap(budget?.perRunMaxUsd),
    positiveCap(budget?.perRunMaxTokens),
    warnRatio,
    autoPause,
  );

  const scopes = [monthly, run] as const;
  const exceededScopes = scopes.filter((item) => item.state === "exceeded").map((item) => item.scope);
  const warningScopes = scopes.filter((item) => item.state === "warning").map((item) => item.scope);

  const state: BudgetEvaluation["state"] = exceededScopes.length > 0
    ? "exceeded"
    : warningScopes.length > 0
      ? "warning"
      : "ok";
  const shouldAutoPause = monthly.shouldAutoPause || run.shouldAutoPause;

  const activeReasons = (state === "exceeded"
    ? scopes.filter((item) => item.state === "exceeded")
    : state === "warning"
      ? scopes.filter((item) => item.state === "warning")
      : []
  ).map((item) => item.reason).filter((value): value is string => value !== null);

  const reason = activeReasons.length > 0 ? activeReasons.join("; ") : null;

  let recommendation: BudgetPauseRecommendation;
  if (state === "exceeded") {
    const scope = combinedScope(exceededScopes);
    const scopeText = scope === "both"
      ? "monthly and per-run spend caps"
      : scope === "monthly"
        ? "monthly USD spend cap"
        : "per-run spend cap";
    recommendation = shouldAutoPause
      ? {
          action: "auto-pause",
          scope,
          shouldPauseBot: true,
          message: `Auto-pause recommended: Bot exceeded its ${scopeText}. Raise the cap or resume manually to continue.`,
        }
      : {
          action: "warn-only",
          scope,
          shouldPauseBot: false,
          message: `Bot exceeded its ${scopeText} (auto-pause is disabled).`,
        };
  } else if (state === "warning") {
    const scope = combinedScope(warningScopes);
    const scopeText = scope === "both"
      ? "monthly and per-run spend caps"
      : scope === "monthly"
        ? "monthly USD spend cap"
        : "per-run spend cap";
    recommendation = {
      action: "warn",
      scope,
      shouldPauseBot: false,
      message: `Bot is approaching its ${scopeText}.`,
    };
  } else {
    recommendation = {
      action: "none",
      scope: null,
      shouldPauseBot: false,
      message: null,
    };
  }

  return {
    state,
    shouldAutoPause,
    reason,
    exceededScopes,
    warningScopes,
    monthly,
    run,
    recommendation,
  };
}

/**
 * Pre-flight guard called before launching a routine or automated Bot run.
 * Projects `estimatedRunUsd` onto current monthly spend and checks both caps.
 */
export function evaluatePreRunBudget(
  input: {
    monthlyUsd: number;
    monthlyTokens?: number;
    estimatedRunUsd?: number;
    estimatedRunTokens?: number;
  },
  budget?: BotSpendBudget | null,
): PreRunBudgetCheck {
  const estUsd = nonNegative(input.estimatedRunUsd);
  const estTokens = nonNegative(input.estimatedRunTokens);
  const evaluation = evaluateBotSpendBudget(
    {
      monthlyUsd: nonNegative(input.monthlyUsd) + estUsd,
      monthlyTokens: nonNegative(input.monthlyTokens) + estTokens,
      runUsd: estUsd,
      runTokens: estTokens,
    },
    budget,
  );
  return {
    allowed: !evaluation.shouldAutoPause,
    evaluation,
  };
}
