// Server-side Usage Dashboard aggregator & T3 provider-limit combiner.
// Combines T3 Code's `providerUsageLimits` (from `server.getConfig` / `providerStatuses`)
// with Threebot's local per-day/per-bot/source usage ledger (`server/bot-usage.mts`) and
// optional account cost totals (`server.getUsageSummary`) into a clean dashboard payload
// ready for the Grok-Bot–inspired UsageDashboardCard UI.
import { colorHex, isCustomColor, isNamedColor, NAMED_COLORS } from "../shared/avatar-color.mts";
import { dayIn, type AccountUsage, type UsageRow, type UsageSource } from "./bot-usage.mts";

export type UsageLabId = "anthropic" | "google" | "openai" | "xai" | "other";
export type UsageLabFilter = "all" | UsageLabId;
export type UsageGroupBy = "source" | "bot" | "lab";
export type ProviderWindowKind = "weekly" | "session" | "daily" | "monthly" | "other";

export type UsageLabMeta = {
  id: UsageLabId;
  name: string;
  shortLabel: string;
  displayLabel: string;
  color: string;
};

export const USAGE_LAB_ORDER: readonly UsageLabId[] = ["anthropic", "google", "openai", "xai", "other"];

export const USAGE_LABS: Readonly<Record<UsageLabId, UsageLabMeta>> = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    shortLabel: "Claude",
    displayLabel: "Anthropic / Claude",
    color: "#d97757",
  },
  google: {
    id: "google",
    name: "Google",
    shortLabel: "Gemini",
    displayLabel: "Google / Gemini",
    color: "#4285f4",
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    shortLabel: "Codex",
    displayLabel: "OpenAI / Codex",
    color: "#10a37f",
  },
  xai: {
    id: "xai",
    name: "xAI",
    shortLabel: "Grok",
    displayLabel: "xAI / Grok",
    color: "#a855f7",
  },
  other: {
    id: "other",
    name: "Other",
    shortLabel: "Other",
    displayLabel: "Other",
    color: "#8e8e93",
  },
};

export const SOURCE_META: Readonly<Record<UsageSource, { label: string; color: string }>> = {
  you: { label: "You", color: "#0a84ff" },
  routine: { label: "Routines", color: "#ff9f0a" },
  bot: { label: "Other Bots", color: "#30d158" },
};

const SOURCE_ORDER: readonly UsageSource[] = ["you", "routine", "bot"];

const BOT_FALLBACK_COLORS: readonly string[] = [
  "#0a84ff",
  "#ff9f0a",
  "#30d158",
  "#bf5af2",
  "#ff375f",
  "#64d2ff",
  "#ffd60a",
  "#ff6961",
];

const MAX_BOT_SLICES = 8;

export type UsageBotMeta = {
  slug: string;
  name?: string | null;
  color?: string | null;
  shape?: string | null;
};

export type ProviderLimitWindow = {
  id: string;
  label: string;
  kind: ProviderWindowKind;
  usedPercent: number;
  resetsAt: string | null;
  startsAt: string | null;
  windowDays: number | null;
};

export type ParsedProviderLimit = {
  id: string;
  name: string;
  driver: string;
  lab: UsageLabId;
  windows: ProviderLimitWindow[];
  checkedAt: string | null;
  unavailable: boolean;
  resetCredits: number | null;
  externalUrl: string | null;
};

export type UsageLabTab = {
  id: UsageLabFilter;
  label: string;
  shortLabel: string;
  color: string;
  hasUsage: boolean;
  hasLimit: boolean;
  limitPercent: number | null;
  resetsAt: string | null;
  totalTokens: number;
  costUsd: number | null;
};

export type UsageLimitBar = {
  providerId: string;
  providerName: string;
  driver: string;
  lab: UsageLabId;
  windowId: string;
  windowLabel: string;
  windowKind: ProviderWindowKind;
  usedPercent: number;
  resetsAt: string | null;
};

export type UsageSlice = {
  id: string;
  label: string;
  color: string;
  tokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  turns: number;
  costUsd: number | null;
  sharePercent: number;
  limitPercent: number | null;
  dailyTokens: number[];
  dailyLimitPercent: number[] | null;
  dailySharePercent: number[];
};

export type UsageGroupView = {
  by: UsageGroupBy;
  slices: UsageSlice[];
  dailyTotalTokens: number[];
  dailyTotalLimitPercent: number[] | null;
  dailyTotalSharePercent: number[];
};

export type UsageDashboardView = {
  lab: UsageLabFilter;
  labLabel: string;
  since: string;
  until: string;
  days: string[];
  windowMode: "provider_reset" | "rolling";
  resetsAt: string | null;
  hasLimit: boolean;
  limitPercent: number | null;
  limitLabel: string | null;
  totalTokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  turns: number;
  costUsd: number | null;
  limitBars: UsageLimitBar[];
  groups: Record<UsageGroupBy, UsageGroupView>;
};

export type UsageDashboardResponse = {
  generatedAt: string;
  timeZone: string;
  requestedDays: number;
  ledgerSince: string | null;
  activeLab: UsageLabFilter;
  labs: UsageLabTab[];
  view: UsageDashboardView;
  views: Partial<Record<UsageLabFilter, UsageDashboardView>>;
};

export type BuildUsageDashboardInput = {
  rows: readonly UsageRow[];
  providerUsageLimits?: unknown;
  accounts?: readonly AccountUsage[] | null;
  bots?: readonly UsageBotMeta[] | Readonly<Record<string, UsageBotMeta>> | null;
  lab?: UsageLabFilter;
  days?: number;
  timeZone?: string;
  ledgerSince?: string | null;
  now?: number;
  includeAllLabViews?: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

const nonNegNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const validIso = (value: unknown): string | null =>
  typeof value === "string" && value.trim() && Number.isFinite(Date.parse(value)) ? value.trim() : null;

/** Total tokens for a single usage ledger row (uncached input + cached reads + cache writes + output). */
export function rowTotalTokens(row: Pick<UsageRow, "input" | "cached" | "cacheWrite" | "output">): number {
  return nonNegNumber(row.input) + nonNegNumber(row.cached) + nonNegNumber(row.cacheWrite) + nonNegNumber(row.output);
}

/** Input tokens including cache reads and cache creation tokens. */
export function rowInputTokens(row: Pick<UsageRow, "input" | "cached" | "cacheWrite">): number {
  return nonNegNumber(row.input) + nonNegNumber(row.cached) + nonNegNumber(row.cacheWrite);
}

/** Normalize a `lab` query parameter into a canonical `UsageLabFilter`, or `null` if invalid. */
export function parseLabFilter(value: unknown): UsageLabFilter | null {
  if (value === undefined || value === null) return "all";
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "all") return "all";
  if (normalized === "anthropic" || normalized === "claude" || normalized === "claudeagent" || normalized === "claude-agent") {
    return "anthropic";
  }
  if (normalized === "google" || normalized === "gemini" || normalized === "antigravity") {
    return "google";
  }
  if (normalized === "openai" || normalized === "codex" || normalized === "gpt") {
    return "openai";
  }
  if (normalized === "xai" || normalized === "x-ai" || normalized === "grok") {
    return "xai";
  }
  if (normalized === "other") return "other";
  return null;
}

/** Classify a model slug into its AI lab (`anthropic`, `google`, `openai`, `xai`, `other`). */
export function classifyModelLab(model: unknown): UsageLabId {
  if (typeof model !== "string") return "other";
  const raw = model.trim().toLowerCase();
  if (!raw || raw === "unknown" || raw === "multiple") return "other";

  // Explicit provider prefix wins (e.g. `anthropic/claude-...`, `openai:gpt-5`, `x-ai/grok-4`).
  if (/^(?:anthropic|claude)[/:]/.test(raw)) return "anthropic";
  if (/^(?:google|vertex|gemini|antigravity)[/:]/.test(raw)) return "google";
  if (/^(?:openai|codex)[/:]/.test(raw)) return "openai";
  if (/^(?:xai|x-ai|grok)[/:]/.test(raw)) return "xai";

  if (/(?:^|[/:._-])(?:claude|anthropic)/.test(raw) || /(?:^|[/:._-])(?:opus|sonnet|haiku|fable)(?:$|[/:._0-9-])/.test(raw)) {
    return "anthropic";
  }
  if (/(?:^|[/:._-])(?:gemini|gemma|google|antigravity)/.test(raw)) {
    return "google";
  }
  if (/(?:^|[/:._-])(?:gpt|codex|openai|chatgpt)/.test(raw) || /(?:^|[/:])(?:o1|o3|o4)(?:$|[._-])/.test(raw)) {
    return "openai";
  }
  if (/(?:^|[/:._-])(?:grok|xai|x-ai)/.test(raw)) {
    return "xai";
  }
  return "other";
}

/** Classify a T3 provider record (driver, instanceId, displayName) into its AI lab. */
export function classifyProviderLab(provider: {
  driver?: unknown;
  instanceId?: unknown;
  displayName?: unknown;
  name?: unknown;
  kind?: unknown;
}): UsageLabId {
  const driver = typeof provider.driver === "string"
    ? provider.driver.trim().toLowerCase()
    : typeof provider.kind === "string"
      ? provider.kind.trim().toLowerCase()
      : "";

  if (driver === "claudeagent" || driver === "claude" || driver === "anthropic") return "anthropic";
  if (driver === "antigravity" || driver === "gemini" || driver === "google") return "google";
  if (driver === "codex" || driver === "openai") return "openai";
  if (driver === "grok" || driver === "xai") return "xai";

  const combined = [provider.instanceId, provider.displayName, provider.name, driver]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();

  if (/\b(?:claude|anthropic)\b|claude/.test(combined)) return "anthropic";
  if (/\b(?:gemini|google|antigravity)\b|gemini|antigravity/.test(combined)) return "google";
  if (/\b(?:codex|openai|gpt)\b|codex|openai/.test(combined)) return "openai";
  if (/\b(?:grok|xai|x-ai)\b|grok/.test(combined)) return "xai";
  return "other";
}

/** Classify a T3 usage-summary account label (e.g. `Claude (work)`, `Codex`, `Grok`) into its lab. */
export function classifyAccountLab(account: unknown): UsageLabId {
  if (typeof account !== "string" || !account.trim()) return "other";
  return classifyProviderLab({ displayName: account });
}

function classifyWindowKind(id: string, label: string, windowDays: number | null): ProviderWindowKind {
  const text = `${label} ${id}`.toLowerCase();
  if (/session|5h|5-hour|hour/.test(text)) return "session";
  if (text.includes("week") || /\b7d\b|\b7-day\b/.test(text) || windowDays === 7) return "weekly";
  if (/\bdaily\b|\b24h\b|\bday\b/.test(text) || windowDays === 1) return "daily";
  if (/month|\b30d\b|\b30-day\b/.test(text) || windowDays === 30) return "monthly";
  return "other";
}

function extractRawProviders(input: unknown): Record<string, unknown>[] {
  if (!input) return [];
  if (Array.isArray(input)) return input.filter(isRecord);
  if (!isRecord(input)) return [];
  if (Array.isArray(input.providers)) return input.providers.filter(isRecord);
  if (Array.isArray(input.limits)) return input.limits.filter(isRecord);
  if (Array.isArray(input.providerUsageLimits)) return input.providerUsageLimits.filter(isRecord);
  if (isRecord(input.providerUsageLimits)) {
    const out: Record<string, unknown>[] = [];
    for (const [key, value] of Object.entries(input.providerUsageLimits)) {
      if (!isRecord(value)) continue;
      out.push({ instanceId: typeof value.instanceId === "string" ? value.instanceId : key, ...value });
    }
    return out;
  }
  return [];
}

function isFlatProviderLimitEntry(entry: Record<string, unknown>): boolean {
  return (
    !isRecord(entry.usageLimits)
    && !isRecord(entry.limits)
    && !Array.isArray(entry.windows)
    && (typeof entry.fraction === "number" || typeof entry.usedFraction === "number" || (typeof entry.used === "number" && typeof entry.limit === "number") || typeof entry.window === "string")
  );
}

/**
 * Parse T3 Code's provider usage limits from any supported shape:
 * - `server.getConfig()` response (`{ providers: [{ instanceId, driver, displayName, usageLimits }] }`)
 * - `providerStatuses` stream payload (`{ providers: [...] }`)
 * - `server.getProviderUsageLimits` / `t3ExtendedRpc.usageLimits()` (`ProviderUsageLimit[]` or `{ limits: [...] }`)
 * - Direct `{ providerUsageLimits: [...] | Record<...> }` or pre-parsed `ProviderUsage[]`.
 * Never throws on malformed or older-T3 payloads.
 */
export function parseProviderUsageLimits(input: unknown): ParsedProviderLimit[] {
  const rawProviders = extractRawProviders(input);
  const parsed: ParsedProviderLimit[] = [];
  const flatByInstance = new Map<string, ParsedProviderLimit>();

  for (const provider of rawProviders) {
    // Disabled providers may retain stale limit snapshots.
    if (provider.enabled === false) continue;

    // Handle flat `ProviderUsageLimit` records from `server.getProviderUsageLimits` / `t3ExtendedRpc.usageLimits()`.
    if (isFlatProviderLimitEntry(provider)) {
      const id = (typeof provider.instanceId === "string" && provider.instanceId.trim())
        || (typeof provider.provider === "string" && provider.provider.trim())
        || "";
      if (!id) continue;
      const name = (typeof provider.label === "string" && provider.label.trim())
        || (typeof provider.displayName === "string" && provider.displayName.trim())
        || id;
      const driver = typeof provider.driver === "string" ? provider.driver.trim() : "";
      const rawFrac = typeof provider.fraction === "number" && Number.isFinite(provider.fraction)
        ? provider.fraction
        : typeof provider.usedFraction === "number" && Number.isFinite(provider.usedFraction)
          ? provider.usedFraction
          : typeof provider.used === "number" && typeof provider.limit === "number" && Number.isFinite(provider.used) && Number.isFinite(provider.limit) && provider.limit > 0
            ? provider.used / provider.limit
            : Number.NaN;

      let grouped = flatByInstance.get(id);
      if (!grouped) {
        grouped = {
          id,
          name,
          driver,
          lab: classifyProviderLab({ driver, instanceId: id, displayName: name }),
          windows: [],
          checkedAt: validIso(provider.checkedAt),
          unavailable: false,
          resetCredits: typeof provider.resetCredits === "number" && Number.isFinite(provider.resetCredits) ? provider.resetCredits : null,
          externalUrl: null,
        };
        flatByInstance.set(id, grouped);
        parsed.push(grouped);
      }

      if (Number.isFinite(rawFrac) && rawFrac >= 0 && rawFrac <= 1) {
        const winName = typeof provider.window === "string" && provider.window.trim() ? provider.window.trim() : "weekly";
        const kind = classifyWindowKind(winName, winName, null);
        // When `t3-extended-rpc.mts` defaults missing window names to `"usage"`, treat it as weekly if it has a reset date or no other qualifier.
        const effectiveKind: ProviderWindowKind = kind === "other" && winName.toLowerCase() === "usage" ? "weekly" : kind;
        grouped.windows.push({
          id: winName.toLowerCase(),
          label: winName,
          kind: effectiveKind,
          usedPercent: round2(rawFrac * 100),
          resetsAt: validIso(provider.resetsAt),
          startsAt: validIso(provider.startsAt),
          windowDays: null,
        });
      }
      continue;
    }

    const id = (typeof provider.instanceId === "string" && provider.instanceId.trim())
      || (typeof provider.id === "string" && provider.id.trim())
      || "";
    const name = (typeof provider.displayName === "string" && provider.displayName.trim())
      || (typeof provider.name === "string" && provider.name.trim())
      || id;
    if (!id || !name) continue;

    const limits = isRecord(provider.usageLimits)
      ? provider.usageLimits
      : isRecord(provider.limits)
        ? provider.limits
        : Array.isArray(provider.windows)
          ? provider
          : null;
    if (!limits) continue;

    const rawWindows = Array.isArray(limits.windows) ? limits.windows : [];
    const windows: ProviderLimitWindow[] = [];
    for (const rawWindow of rawWindows) {
      if (!isRecord(rawWindow)) continue;
      const winId = typeof rawWindow.id === "string" && rawWindow.id.trim() ? rawWindow.id.trim() : "";
      const winLabel = typeof rawWindow.label === "string" && rawWindow.label.trim() ? rawWindow.label.trim() : winId;
      const rawPct = typeof rawWindow.usedPercent === "number"
        ? rawWindow.usedPercent
        : typeof rawWindow.percent === "number"
          ? rawWindow.percent
          : Number.NaN;
      if (!winId || !winLabel || !Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) continue;

      const rawDays = typeof rawWindow.windowDays === "number"
        ? rawWindow.windowDays
        : typeof rawWindow.periodDays === "number"
          ? rawWindow.periodDays
          : Number.NaN;
      const windowDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 90 ? rawDays : null;

      windows.push({
        id: winId,
        label: winLabel,
        kind: classifyWindowKind(winId, winLabel, windowDays),
        usedPercent: round2(rawPct),
        resetsAt: validIso(rawWindow.resetsAt),
        startsAt: validIso(rawWindow.startsAt),
        windowDays,
      });
    }

    const driver = typeof provider.driver === "string"
      ? provider.driver.trim()
      : typeof provider.kind === "string"
        ? provider.kind.trim()
        : "";
    const externalUrl = isRecord(limits.externalUsage) && typeof limits.externalUsage.url === "string" && /^https:\/\//.test(limits.externalUsage.url)
      ? limits.externalUsage.url
      : typeof limits.externalUrl === "string" && /^https:\/\//.test(limits.externalUrl)
        ? limits.externalUrl
        : null;
    const resetCredits = isRecord(limits.resetCredits) && typeof limits.resetCredits.availableCount === "number" && Number.isFinite(limits.resetCredits.availableCount)
      ? limits.resetCredits.availableCount
      : typeof limits.resetCredits === "number" && Number.isFinite(limits.resetCredits)
        ? limits.resetCredits
        : null;

    parsed.push({
      id,
      name,
      driver,
      lab: classifyProviderLab({ driver, instanceId: id, displayName: name }),
      windows,
      checkedAt: validIso(limits.checkedAt),
      unavailable: Boolean(limits.unavailable),
      resetCredits,
      externalUrl,
    });
  }

  return parsed;
}

/** Shift a `YYYY-MM-DD` calendar date by `deltaDays` (UTC calendar arithmetic, immune to DST). */
export function addCalendarDays(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/** Inclusive list of `YYYY-MM-DD` calendar dates from `since` through `until` (capped at 90 days). */
export function calendarDaysBetween(since: string, until: string): string[] {
  if (since > until) return [until];
  const out: string[] = [];
  let cursor = since;
  for (let i = 0; i < 90; i++) {
    out.push(cursor);
    if (cursor >= until) break;
    cursor = addCalendarDays(cursor, 1);
  }
  return out;
}

/** Rolling `days` calendar days ending today in `timeZone` (oldest first). */
export function rollingCalendarDays(days: number, timeZone: string | undefined, now = Date.now()): { since: string; until: string; days: string[] } {
  const count = Math.max(1, Math.min(90, Math.round(days) || 7));
  const today = dayIn(timeZone, now);
  const list: string[] = [];
  for (let back = count - 1; back >= 0; back--) {
    list.push(addCalendarDays(today, -back));
  }
  return { since: list[0]!, until: list[list.length - 1]!, days: list };
}

type LabWeeklyLimit = {
  lab: UsageLabId;
  usedPercent: number;
  resetsAt: string | null;
  startsAt: string | null;
  windowDays: number;
  providerCount: number;
};

function pickPrimaryWeeklyWindow(provider: ParsedProviderLimit): ProviderLimitWindow | null {
  if (provider.unavailable) return null;
  const weekly = provider.windows.filter((w) => w.kind === "weekly");
  if (!weekly.length) return null;
  // Prefer an account-wide weekly window ("Weekly", "This week") over a model-specific qualifier ("Weekly · Fable").
  const overall = weekly.find((w) => !w.label.includes("·"));
  return overall ?? weekly[0]!;
}

function summarizeLabWeeklyLimits(providers: readonly ParsedProviderLimit[]): Map<UsageLabId, LabWeeklyLimit> {
  const grouped = new Map<UsageLabId, ProviderLimitWindow[]>();
  for (const provider of providers) {
    const win = pickPrimaryWeeklyWindow(provider);
    if (!win) continue;
    const list = grouped.get(provider.lab) ?? [];
    list.push(win);
    grouped.set(provider.lab, list);
  }

  const result = new Map<UsageLabId, LabWeeklyLimit>();
  for (const [lab, windows] of grouped) {
    const avgPercent = windows.reduce((sum, w) => sum + w.usedPercent, 0) / windows.length;
    const withReset = windows
      .filter((w) => w.resetsAt !== null)
      .sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!));
    const anchor = withReset[0] ?? windows[0]!;
    result.set(lab, {
      lab,
      usedPercent: round2(avgPercent),
      resetsAt: anchor.resetsAt,
      startsAt: anchor.startsAt,
      windowDays: anchor.windowDays ?? 7,
      providerCount: windows.length,
    });
  }
  return result;
}

function resolveDateWindow({
  requestedDays,
  timeZone,
  now,
  weeklyLimit,
}: {
  requestedDays: number;
  timeZone: string | undefined;
  now: number;
  weeklyLimit: { resetsAt: string | null; startsAt: string | null; windowDays: number } | null;
}): { since: string; until: string; days: string[]; windowMode: "provider_reset" | "rolling"; resetsAt: string | null } {
  const resetsAt = weeklyLimit?.resetsAt ?? null;
  if (requestedDays === 7 && resetsAt) {
    const resetMs = Date.parse(resetsAt);
    const spanDays = weeklyLimit?.windowDays ?? 7;
    if (weeklyLimit?.startsAt) {
      const since = dayIn(timeZone, Date.parse(weeklyLimit.startsAt));
      const until = dayIn(timeZone, resetMs);
      const list = calendarDaysBetween(since, until);
      if (since <= until && list.length <= 31) {
        return { since, until, days: list, windowMode: "provider_reset", resetsAt };
      }
    }
    // Use the provider reset window when resetsAt represents the active/upcoming weekly cycle.
    const dayMs = 24 * 60 * 60 * 1000;
    if (Number.isFinite(resetMs) && resetMs >= now - dayMs && resetMs <= now + (spanDays + 2) * dayMs) {
      const until = dayIn(timeZone, resetMs);
      const since = addCalendarDays(until, -spanDays);
      return { since, until, days: calendarDaysBetween(since, until), windowMode: "provider_reset", resetsAt };
    }
  }
  const rolling = rollingCalendarDays(requestedDays, timeZone, now);
  return { ...rolling, windowMode: "rolling", resetsAt };
}

function normalizeBotMap(bots: BuildUsageDashboardInput["bots"]): Map<string, UsageBotMeta> {
  const map = new Map<string, UsageBotMeta>();
  if (!bots) return map;
  const items = Array.isArray(bots) ? bots : Object.values(bots);
  for (const bot of items) {
    if (!bot || typeof bot.slug !== "string" || !bot.slug.trim()) continue;
    map.set(bot.slug, bot);
  }
  return map;
}

function resolveBotAccentHex(bot: UsageBotMeta | undefined, taken: Set<string>, fallbackIndex: number): string {
  let candidate: string | null = null;
  if (bot?.color && (isNamedColor(bot.color) || isCustomColor(bot.color))) {
    // Keep neutral white/black legible on both light and dark themes.
    if (bot.color === "black" || bot.color === "white") {
      candidate = "#71717a";
    } else {
      candidate = colorHex(bot.color);
    }
  } else if (bot?.shape === "t3") {
    candidate = NAMED_COLORS.purple ?? "#A97EFE";
  }

  if (candidate && !taken.has(candidate.toLowerCase())) {
    taken.add(candidate.toLowerCase());
    return candidate;
  }

  for (let i = 0; i < BOT_FALLBACK_COLORS.length; i++) {
    const color = BOT_FALLBACK_COLORS[(fallbackIndex + i) % BOT_FALLBACK_COLORS.length]!;
    if (!taken.has(color.toLowerCase())) {
      taken.add(color.toLowerCase());
      return color;
    }
  }
  return candidate ?? BOT_FALLBACK_COLORS[fallbackIndex % BOT_FALLBACK_COLORS.length]!;
}

function buildLabCostRates(accounts: readonly AccountUsage[] | null | undefined): {
  rateByLab: Map<UsageLabId, number>;
  accountCostByLab: Map<UsageLabId, number>;
} {
  const tokensByLab = new Map<UsageLabId, number>();
  const costByLab = new Map<UsageLabId, number>();
  for (const acct of accounts ?? []) {
    if (!acct) continue;
    const lab = classifyAccountLab(acct.account);
    const tokens = nonNegNumber(acct.input) + nonNegNumber(acct.cached) + nonNegNumber(acct.cacheWrite) + nonNegNumber(acct.output);
    const cost = nonNegNumber(acct.costUsd);
    tokensByLab.set(lab, (tokensByLab.get(lab) ?? 0) + tokens);
    costByLab.set(lab, (costByLab.get(lab) ?? 0) + cost);
  }
  const rateByLab = new Map<UsageLabId, number>();
  for (const [lab, cost] of costByLab) {
    const tokens = tokensByLab.get(lab) ?? 0;
    if (tokens > 0 && cost > 0) rateByLab.set(lab, cost / tokens);
  }
  return { rateByLab, accountCostByLab: costByLab };
}

type EnrichedRow = {
  day: string;
  dayIndex: number;
  bot: string;
  source: UsageSource;
  lab: UsageLabId;
  tokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  turns: number;
  costUsd: number;
  limitPct: number;
};

type SliceAccumulator = {
  id: string;
  label: string;
  color: string;
  tokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  turns: number;
  costUsd: number;
  limitPct: number;
  dailyTokens: number[];
  dailyLimitPct: number[];
};

function buildGroupView({
  by,
  rows,
  daysCount,
  hasLimit,
  totalTokens,
  hasCost,
  botsBySlug,
}: {
  by: UsageGroupBy;
  rows: readonly EnrichedRow[];
  daysCount: number;
  hasLimit: boolean;
  totalTokens: number;
  hasCost: boolean;
  botsBySlug: ReadonlyMap<string, UsageBotMeta>;
}): UsageGroupView {
  const zeroDays = () => Array.from({ length: daysCount }, () => 0);
  const buckets = new Map<string, SliceAccumulator>();

  for (const row of rows) {
    const id = by === "source" ? row.source : by === "bot" ? row.bot : row.lab;
    let acc = buckets.get(id);
    if (!acc) {
      const label = by === "source"
        ? SOURCE_META[row.source].label
        : by === "bot"
          ? (botsBySlug.get(row.bot)?.name?.trim() || row.bot)
          : USAGE_LABS[row.lab].name;
      const color = by === "source"
        ? SOURCE_META[row.source].color
        : by === "lab"
          ? USAGE_LABS[row.lab].color
          : "";
      acc = {
        id,
        label,
        color,
        tokens: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        turns: 0,
        costUsd: 0,
        limitPct: 0,
        dailyTokens: zeroDays(),
        dailyLimitPct: zeroDays(),
      };
      buckets.set(id, acc);
    }
    acc.tokens += row.tokens;
    acc.inputTokens += row.inputTokens;
    acc.cachedTokens += row.cachedTokens;
    acc.outputTokens += row.outputTokens;
    acc.turns += row.turns;
    acc.costUsd += row.costUsd;
    acc.limitPct += row.limitPct;
    if (row.dayIndex >= 0 && row.dayIndex < daysCount) {
      acc.dailyTokens[row.dayIndex]! += row.tokens;
      acc.dailyLimitPct[row.dayIndex]! += row.limitPct;
    }
  }

  let ordered: SliceAccumulator[];
  if (by === "source") {
    ordered = SOURCE_ORDER
      .map((src) => buckets.get(src))
      .filter((acc): acc is SliceAccumulator => Boolean(acc && (acc.tokens > 0 || acc.turns > 0)));
  } else if (by === "lab") {
    ordered = [...buckets.values()]
      .filter((acc) => acc.tokens > 0 || acc.turns > 0)
      .sort((a, b) => {
        if (a.id === "other" && b.id !== "other") return 1;
        if (b.id === "other" && a.id !== "other") return -1;
        return (hasLimit ? b.limitPct - a.limitPct : b.tokens - a.tokens) || b.tokens - a.tokens;
      });
  } else {
    const sortedBots = [...buckets.values()]
      .filter((acc) => acc.tokens > 0 || acc.turns > 0)
      .sort((a, b) => (hasLimit ? b.limitPct - a.limitPct : b.tokens - a.tokens) || b.tokens - a.tokens);

    const takenColors = new Set<string>();
    const top = sortedBots.slice(0, MAX_BOT_SLICES).map((acc, index) => ({
      ...acc,
      color: resolveBotAccentHex(botsBySlug.get(acc.id), takenColors, index),
    }));
    const rest = sortedBots.slice(MAX_BOT_SLICES);
    if (rest.length > 0) {
      const other: SliceAccumulator = {
        id: "other",
        label: "Other",
        color: "#8e8e93",
        tokens: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        turns: 0,
        costUsd: 0,
        limitPct: 0,
        dailyTokens: zeroDays(),
        dailyLimitPct: zeroDays(),
      };
      for (const item of rest) {
        other.tokens += item.tokens;
        other.inputTokens += item.inputTokens;
        other.cachedTokens += item.cachedTokens;
        other.outputTokens += item.outputTokens;
        other.turns += item.turns;
        other.costUsd += item.costUsd;
        other.limitPct += item.limitPct;
        for (let i = 0; i < daysCount; i++) {
          other.dailyTokens[i]! += item.dailyTokens[i]!;
          other.dailyLimitPct[i]! += item.dailyLimitPct[i]!;
        }
      }
      ordered = [...top, other];
    } else {
      ordered = top;
    }
  }

  const dailyTotalTokens = zeroDays();
  const dailyTotalLimitPct = zeroDays();

  const slices: UsageSlice[] = ordered.map((acc) => {
    for (let i = 0; i < daysCount; i++) {
      dailyTotalTokens[i]! += acc.dailyTokens[i]!;
      dailyTotalLimitPct[i]! += acc.dailyLimitPct[i]!;
    }
    const sharePercent = totalTokens > 0 ? round2((acc.tokens / totalTokens) * 100) : 0;
    const dailySharePercent = acc.dailyTokens.map((tok) => (totalTokens > 0 ? round2((tok / totalTokens) * 100) : 0));
    return {
      id: acc.id,
      label: acc.label,
      color: acc.color,
      tokens: acc.tokens,
      inputTokens: acc.inputTokens,
      cachedTokens: acc.cachedTokens,
      outputTokens: acc.outputTokens,
      turns: acc.turns,
      costUsd: hasCost && acc.costUsd > 0 ? round4(acc.costUsd) : null,
      sharePercent,
      limitPercent: hasLimit ? round2(acc.limitPct) : null,
      dailyTokens: acc.dailyTokens,
      dailyLimitPercent: hasLimit ? acc.dailyLimitPct.map(round2) : null,
      dailySharePercent,
    };
  });

  return {
    by,
    slices,
    dailyTotalTokens,
    dailyTotalLimitPercent: hasLimit ? dailyTotalLimitPct.map(round2) : null,
    dailyTotalSharePercent: dailyTotalTokens.map((tok) => (totalTokens > 0 ? round2((tok / totalTokens) * 100) : 0)),
  };
}

function collectLimitBars(providers: readonly ParsedProviderLimit[], labFilter: UsageLabFilter): UsageLimitBar[] {
  const rank: Record<ProviderWindowKind, number> = { weekly: 0, session: 1, daily: 2, monthly: 3, other: 4 };
  const bars: UsageLimitBar[] = [];
  for (const provider of providers) {
    if (provider.unavailable) continue;
    if (labFilter !== "all" && provider.lab !== labFilter) continue;
    for (const win of provider.windows) {
      bars.push({
        providerId: provider.id,
        providerName: provider.name,
        driver: provider.driver,
        lab: provider.lab,
        windowId: win.id,
        windowLabel: win.label,
        windowKind: win.kind,
        usedPercent: win.usedPercent,
        resetsAt: win.resetsAt,
      });
    }
  }
  bars.sort((a, b) => rank[a.windowKind] - rank[b.windowKind] || b.usedPercent - a.usedPercent);
  return bars;
}

function buildSingleLabView({
  lab,
  allRows,
  providers,
  weeklyLimits,
  costRates,
  botsBySlug,
  requestedDays,
  timeZone,
  now,
}: {
  lab: UsageLabFilter;
  allRows: readonly UsageRow[];
  providers: readonly ParsedProviderLimit[];
  weeklyLimits: ReadonlyMap<UsageLabId, LabWeeklyLimit>;
  costRates: { rateByLab: ReadonlyMap<UsageLabId, number>; accountCostByLab: ReadonlyMap<UsageLabId, number> };
  botsBySlug: ReadonlyMap<string, UsageBotMeta>;
  requestedDays: number;
  timeZone: string | undefined;
  now: number;
}): UsageDashboardView {
  const limitedLabs = USAGE_LAB_ORDER.filter((id) => weeklyLimits.has(id));

  // Determine the anchor weekly limit window for date bounds.
  let windowAnchor: { resetsAt: string | null; startsAt: string | null; windowDays: number } | null = null;
  if (lab !== "all") {
    const wl = weeklyLimits.get(lab);
    if (wl) windowAnchor = { resetsAt: wl.resetsAt, startsAt: wl.startsAt, windowDays: wl.windowDays };
  } else if (limitedLabs.length > 0) {
    const withReset = limitedLabs
      .map((id) => weeklyLimits.get(id)!)
      .filter((wl) => wl.resetsAt !== null)
      .sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!));
    const chosen = withReset[0] ?? weeklyLimits.get(limitedLabs[0]!)!;
    windowAnchor = { resetsAt: chosen.resetsAt, startsAt: chosen.startsAt, windowDays: chosen.windowDays };
  }

  const window = resolveDateWindow({ requestedDays, timeZone, now, weeklyLimit: windowAnchor });
  const dayIndexByYmd = new Map(window.days.map((d, i) => [d, i]));

  // Filter ledger rows to the active date window & lab filter.
  const filteredRows: Array<{ row: UsageRow; lab: UsageLabId; dayIndex: number; tokens: number }> = [];
  const tokensByLabInWindow = new Map<UsageLabId, number>();

  for (const row of allRows) {
    const dayIndex = dayIndexByYmd.get(row.day);
    if (dayIndex === undefined) continue;
    const rowLab = classifyModelLab(row.model);
    if (lab !== "all" && rowLab !== lab) continue;
    const tokens = rowTotalTokens(row);
    filteredRows.push({ row, lab: rowLab, dayIndex, tokens });
    tokensByLabInWindow.set(rowLab, (tokensByLabInWindow.get(rowLab) ?? 0) + tokens);
  }

  // Decide whether this view reports exact % of weekly limit or falls back to token/USD + relative % share.
  let hasLimit = false;
  let limitPercent: number | null = null;
  const labQuotaShare = new Map<UsageLabId, number>();

  if (lab !== "all") {
    const wl = weeklyLimits.get(lab);
    if (wl) {
      hasLimit = true;
      limitPercent = wl.usedPercent;
      labQuotaShare.set(lab, wl.usedPercent);
    }
  } else if (limitedLabs.length > 0) {
    const labsWithUsage = [...tokensByLabInWindow.entries()]
      .filter(([, tokens]) => tokens > 0)
      .map(([id]) => id);
    const everyUsedLabHasLimit = labsWithUsage.every((id) => weeklyLimits.has(id));
    if (everyUsedLabHasLimit) {
      hasLimit = true;
      const totalPct = limitedLabs.reduce((sum, id) => sum + weeklyLimits.get(id)!.usedPercent, 0);
      limitPercent = round2(totalPct / limitedLabs.length);
      for (const id of limitedLabs) {
        labQuotaShare.set(id, weeklyLimits.get(id)!.usedPercent / limitedLabs.length);
      }
    }
  }

  // Enrich each row with scaled weekly limit % and estimated USD cost.
  let totalTokens = 0;
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let totalCostUsd = 0;

  const enriched: EnrichedRow[] = filteredRows.map(({ row, lab: rowLab, dayIndex, tokens }) => {
    const inp = rowInputTokens(row);
    const cached = nonNegNumber(row.cached);
    const out = nonNegNumber(row.output);
    const rowTurns = nonNegNumber(row.turns);
    const rate = costRates.rateByLab.get(rowLab) ?? 0;
    const costUsd = rate > 0 ? tokens * rate : 0;

    const labTokens = tokensByLabInWindow.get(rowLab) ?? 0;
    const quotaPct = labQuotaShare.get(rowLab) ?? 0;
    const limitPct = hasLimit && labTokens > 0 && quotaPct > 0 ? (tokens / labTokens) * quotaPct : 0;

    totalTokens += tokens;
    inputTokens += inp;
    cachedTokens += cached;
    outputTokens += out;
    turns += rowTurns;
    totalCostUsd += costUsd;

    return {
      day: row.day,
      dayIndex,
      bot: row.bot,
      source: row.source,
      lab: rowLab,
      tokens,
      inputTokens: inp,
      cachedTokens: cached,
      outputTokens: out,
      turns: rowTurns,
      costUsd,
      limitPct,
    };
  });

  // If no bot turns exist in this window but T3 reported account-level USD spend for this lab, surface it.
  if (totalCostUsd === 0 && totalTokens === 0) {
    if (lab !== "all") {
      totalCostUsd = costRates.accountCostByLab.get(lab) ?? 0;
    } else {
      for (const cost of costRates.accountCostByLab.values()) totalCostUsd += cost;
    }
  }
  const hasCost = totalCostUsd > 0;

  const common = {
    rows: enriched,
    daysCount: window.days.length,
    hasLimit,
    totalTokens,
    hasCost,
    botsBySlug,
  };

  return {
    lab,
    labLabel: lab === "all" ? "All labs" : USAGE_LABS[lab].displayLabel,
    since: window.since,
    until: window.until,
    days: window.days,
    windowMode: window.windowMode,
    resetsAt: window.resetsAt,
    hasLimit,
    limitPercent,
    limitLabel: hasLimit ? "of your weekly limit" : null,
    totalTokens,
    inputTokens,
    cachedTokens,
    outputTokens,
    turns,
    costUsd: hasCost ? round4(totalCostUsd) : null,
    limitBars: collectLimitBars(providers, lab),
    groups: {
      source: buildGroupView({ by: "source", ...common }),
      bot: buildGroupView({ by: "bot", ...common }),
      lab: buildGroupView({ by: "lab", ...common }),
    },
  };
}

/**
 * Pure, deterministic Usage Dashboard combiner.
 * Merges Threebot's local usage ledger rows, T3 provider usage limits, optional T3 account
 * cost summaries, and Bot accent metadata into the complete dashboard payload.
 */
export function buildUsageDashboard(input: BuildUsageDashboardInput): UsageDashboardResponse {
  const now = input.now ?? Date.now();
  const requestedDays = Math.max(1, Math.min(90, Math.round(input.days ?? 7) || 7));
  let timeZone = input.timeZone?.trim() || undefined;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    timeZone = undefined;
  }
  const resolvedTimeZone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  const providers = parseProviderUsageLimits(input.providerUsageLimits);
  const weeklyLimits = summarizeLabWeeklyLimits(providers);
  const costRates = buildLabCostRates(input.accounts);
  const botsBySlug = normalizeBotMap(input.bots);

  // Discover which concrete labs have usage (within a generous window around requestedDays) or active T3 limits.
  const activeProvidersByLab = new Set<UsageLabId>();
  for (const p of providers) {
    if (!p.unavailable && p.windows.length > 0) activeProvidersByLab.add(p.lab);
  }

  // Build views for every concrete lab that might have data, then keep only labs with usage or limits.
  const candidateLabs = new Set<UsageLabId>(activeProvidersByLab);
  for (const row of input.rows) {
    if (rowTotalTokens(row) > 0 || nonNegNumber(row.turns) > 0) {
      candidateLabs.add(classifyModelLab(row.model));
    }
  }

  const concreteViews = new Map<UsageLabId, UsageDashboardView>();
  for (const labId of USAGE_LAB_ORDER) {
    if (!candidateLabs.has(labId)) continue;
    const view = buildSingleLabView({
      lab: labId,
      allRows: input.rows,
      providers,
      weeklyLimits,
      costRates,
      botsBySlug,
      requestedDays,
      timeZone: resolvedTimeZone,
      now,
    });
    const hasActiveLimit = view.hasLimit || view.limitBars.length > 0;
    const hasUsage = view.totalTokens > 0 || view.turns > 0;
    if (hasUsage || hasActiveLimit) {
      concreteViews.set(labId, view);
    }
  }

  const allView = buildSingleLabView({
    lab: "all",
    allRows: input.rows,
    providers,
    weeklyLimits,
    costRates,
    botsBySlug,
    requestedDays,
    timeZone: resolvedTimeZone,
    now,
  });

  const labs: UsageLabTab[] = [];
  if (concreteViews.size > 0) {
    labs.push({
      id: "all",
      label: "All",
      shortLabel: "All",
      color: "#0a84ff",
      hasUsage: allView.totalTokens > 0 || allView.turns > 0,
      hasLimit: allView.hasLimit,
      limitPercent: allView.limitPercent,
      resetsAt: allView.resetsAt,
      totalTokens: allView.totalTokens,
      costUsd: allView.costUsd,
    });
  }
  for (const labId of USAGE_LAB_ORDER) {
    const view = concreteViews.get(labId);
    if (!view) continue;
    const meta = USAGE_LABS[labId];
    labs.push({
      id: labId,
      label: meta.displayLabel,
      shortLabel: meta.shortLabel,
      color: meta.color,
      hasUsage: view.totalTokens > 0 || view.turns > 0,
      hasLimit: view.hasLimit || view.limitBars.length > 0,
      limitPercent: view.limitPercent,
      resetsAt: view.resetsAt,
      totalTokens: view.totalTokens,
      costUsd: view.costUsd,
    });
  }

  const requestedLab = input.lab ?? "all";
  let activeView: UsageDashboardView;
  if (requestedLab === "all") {
    activeView = allView;
  } else {
    activeView = concreteViews.get(requestedLab) ?? buildSingleLabView({
      lab: requestedLab,
      allRows: input.rows,
      providers,
      weeklyLimits,
      costRates,
      botsBySlug,
      requestedDays,
      timeZone: resolvedTimeZone,
      now,
    });
  }

  const views: Partial<Record<UsageLabFilter, UsageDashboardView>> = {};
  if (input.includeAllLabViews !== false) {
    views.all = allView;
    for (const [labId, view] of concreteViews) {
      views[labId] = view;
    }
    if (requestedLab !== "all" && !views[requestedLab]) {
      views[requestedLab] = activeView;
    }
  } else {
    views[requestedLab] = activeView;
  }

  return {
    generatedAt: new Date(now).toISOString(),
    timeZone: resolvedTimeZone,
    requestedDays,
    ledgerSince: input.ledgerSince ?? null,
    activeLab: requestedLab,
    labs,
    view: activeView,
    views,
  };
}
