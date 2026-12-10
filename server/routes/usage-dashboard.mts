// Gateway HTTP routes for the Grok-Bot–inspired Usage Dashboard Card.
// Exported cleanly for Wave 1 gateway integration without mutating `server/gateway.mts`:
//   GET /api/usage/dashboard[?lab=all|anthropic|google|openai|xai|other&days=7]
//
// Combines local Bot usage rows (`server/bot-usage.mts`) with T3 Code's `providerUsageLimits`
// and optional `server.getUsageSummary` cost buckets, caching T3 reads briefly and degrading
// cleanly when limits or T3 RPCs are unavailable.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { accountsFromBuckets, type AccountUsage, type UsageRow } from "../bot-usage.mts";
import { withTimeout } from "../timeout.mts";
import {
  buildUsageDashboard,
  parseLabFilter,
  rollingCalendarDays,
  type UsageBotMeta,
  type UsageDashboardResponse,
} from "../usage-dashboard.mts";
import type { SendFn } from "./router.mts";

export type UsageLedgerRowsSnapshot = {
  since: string;
  until: string;
  timeZone: string;
  ledgerSince: string;
  days: string[];
  rows: UsageRow[];
};

export type UsageDashboardRoutesDeps = {
  /** Reads aggregated local Bot usage rows (e.g. `usagePass.rows`). */
  readUsageRows: (options: { days: number; timeZone?: string }) => Promise<UsageLedgerRowsSnapshot>;
  /** Optional ledger refresh trigger (e.g. `usagePass.refresh`), bounded by a short wait. */
  refreshUsage?: () => Promise<unknown>;
  /** Last ledger refresh timestamp in ms (e.g. `() => usagePass.lastPassAt`). */
  getLastUsagePassAt?: () => number;
  /** Lists active Bots for display names and Threebot accent colors in `By Bot`. */
  listBots?: () => Promise<readonly UsageBotMeta[]>;
  /** Reads T3 `server.getConfig` or `providerUsageLimits`. Failures degrade silently. */
  readProviderUsageLimits?: () => Promise<unknown>;
  /** Optional T3 `server.getUsageSummary` call for USD cost estimates in fallback mode. */
  readUsageSummary?: (params: {
    sinceDay: string;
    untilDay: string;
    timeZone: string;
    provisional?: boolean;
  }) => Promise<{ buckets?: unknown } | readonly AccountUsage[] | null>;
  /** Resolves user timezone preference (falls back to host timezone). */
  getTimeZone?: () => Promise<string | undefined>;
  /** Gateway JSON responder; falls back to a standalone JSON writer when omitted. */
  send?: SendFn;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Short TTL cache for T3 RPC reads to avoid wasted network calls (default 30_000 ms; 0 disables). */
  cacheTtlMs?: number;
  /** Per-call timeout for optional T3 RPC calls (default 5_000 ms). */
  t3TimeoutMs?: number;
  /** Max time to wait for a stale ledger refresh before answering with current rows (default 5_000 ms). */
  refreshWaitMs?: number;
  /** Age threshold before triggering a ledger refresh (default 120_000 ms). */
  refreshStaleMs?: number;
};

const DASHBOARD_PATH = "/api/usage/dashboard";

function defaultSend(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const isHead = (res.req?.method ?? "GET").toUpperCase() === "HEAD";
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(isHead ? undefined : payload);
}

function parseDaysParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return 7;
  if (!/^\d{1,3}$/.test(raw.trim())) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) return null;
  return parsed;
}

function normalizeAccounts(value: { buckets?: unknown } | readonly AccountUsage[] | null | undefined): AccountUsage[] {
  if (!value) return [];
  if (Array.isArray(value)) return [...value];
  if (typeof value === "object" && "buckets" in value) {
    return accountsFromBuckets(value.buckets);
  }
  return [];
}

/**
 * Create composable HTTP routes for the Usage Dashboard Card:
 * `GET /api/usage/dashboard?lab=all|anthropic|google|openai|xai|other&days=7`
 */
export function createUsageDashboardRoutes(deps: UsageDashboardRoutesDeps) {
  const send = deps.send ?? defaultSend;
  const now = deps.now ?? Date.now;
  const cacheTtlMs = Math.max(0, deps.cacheTtlMs ?? 30_000);
  const t3TimeoutMs = Math.max(250, deps.t3TimeoutMs ?? 5_000);
  const refreshWaitMs = Math.max(100, deps.refreshWaitMs ?? 5_000);
  const refreshStaleMs = Math.max(0, deps.refreshStaleMs ?? 120_000);

  let limitsCache: { at: number; value: unknown } | null = null;
  let limitsInflight: Promise<unknown> | null = null;

  const summaryCache = new Map<string, { at: number; value: AccountUsage[] }>();
  const summaryInflight = new Map<string, Promise<AccountUsage[]>>();

  async function readCachedProviderLimits(): Promise<unknown> {
    if (!deps.readProviderUsageLimits) return null;
    const current = now();
    if (cacheTtlMs > 0 && limitsCache && current - limitsCache.at < cacheTtlMs) {
      return limitsCache.value;
    }
    if (limitsInflight) return limitsInflight;
    const task = withTimeout(deps.readProviderUsageLimits(), t3TimeoutMs, "T3 provider limits timed out")
      .then((value) => {
        if (cacheTtlMs > 0) limitsCache = { at: now(), value };
        return value;
      })
      .catch(() => limitsCache?.value ?? null)
      .finally(() => {
        if (limitsInflight === task) limitsInflight = null;
      });
    limitsInflight = task;
    return task;
  }

  async function readCachedAccounts(sinceDay: string, untilDay: string, timeZone: string): Promise<AccountUsage[]> {
    if (!deps.readUsageSummary) return [];
    const key = `${sinceDay}|${untilDay}|${timeZone}`;
    const current = now();
    const cached = summaryCache.get(key);
    if (cacheTtlMs > 0 && cached && current - cached.at < cacheTtlMs) {
      return cached.value;
    }
    const existing = summaryInflight.get(key);
    if (existing) return existing;
    const task = withTimeout(
      deps.readUsageSummary({ sinceDay, untilDay, timeZone, provisional: true }),
      t3TimeoutMs,
      "T3 usage summary timed out",
    )
      .then((raw) => {
        const accounts = normalizeAccounts(raw);
        if (cacheTtlMs > 0) {
          summaryCache.set(key, { at: now(), value: accounts });
          if (summaryCache.size > 12) {
            const oldest = summaryCache.keys().next().value;
            if (oldest !== undefined) summaryCache.delete(oldest);
          }
        }
        return accounts;
      })
      .catch(() => cached?.value ?? [])
      .finally(() => {
        if (summaryInflight.get(key) === task) summaryInflight.delete(key);
      });
    summaryInflight.set(key, task);
    return task;
  }

  async function buildPayload(options: { lab: ReturnType<typeof parseLabFilter>; days: number }): Promise<UsageDashboardResponse> {
    const lab = options.lab ?? "all";
    const requestedDays = options.days;

    // Trigger a bounded refresh if the ledger pass is stale, matching `/api/usage/bots`.
    if (deps.refreshUsage) {
      const lastPass = deps.getLastUsagePassAt?.() ?? 0;
      if (now() - lastPass > refreshStaleMs) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          deps.refreshUsage().catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, refreshWaitMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    }

    const rawZone = await deps.getTimeZone?.().catch(() => undefined);
    const timeZone = rawZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;

    // Request 30 days from the in-memory ledger so a 7-day provider reset window (e.g. 8 inclusive
    // calendar dates Dec 8 – Dec 15) never clips its opening day before `buildUsageDashboard` slices it.
    const ledgerDays = requestedDays <= 30 ? 30 : requestedDays;
    const rolling = rollingCalendarDays(requestedDays, timeZone, now());

    const [usageSnapshot, bots, providerUsageLimits, accounts] = await Promise.all([
      deps.readUsageRows({ days: ledgerDays, timeZone }),
      deps.listBots ? deps.listBots().catch(() => []) : Promise.resolve([]),
      readCachedProviderLimits(),
      readCachedAccounts(rolling.since, rolling.until, timeZone),
    ]);

    return buildUsageDashboard({
      rows: usageSnapshot.rows,
      providerUsageLimits,
      accounts,
      bots,
      lab,
      days: requestedDays,
      timeZone: usageSnapshot.timeZone || timeZone,
      ledgerSince: usageSnapshot.ledgerSince,
      now: now(),
      includeAllLabViews: true,
    });
  }

  function clearCache() {
    limitsCache = null;
    summaryCache.clear();
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname;
    if (pathname !== DASHBOARD_PATH && pathname !== `${DASHBOARD_PATH}/`) return false;

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      send(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD", "cache-control": "no-store" });
      return true;
    }

    const lab = parseLabFilter(url.searchParams.get("lab"));
    if (lab === null) {
      send(
        res,
        400,
        { error: "Invalid lab filter. Use all, anthropic, google, openai, xai, or other." },
        { "cache-control": "no-store" },
      );
      return true;
    }

    const days = parseDaysParam(url.searchParams.get("days"));
    if (days === null) {
      send(
        res,
        400,
        { error: "days must be a whole number between 1 and 90." },
        { "cache-control": "no-store" },
      );
      return true;
    }

    try {
      const payload = await buildPayload({ lab, days });
      send(res, 200, payload, { "cache-control": "no-store" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Couldn't build usage dashboard.";
      send(res, 500, { error: message.slice(0, 200) }, { "cache-control": "no-store" });
    }
    return true;
  }

  return {
    handle,
    buildPayload,
    clearCache,
  };
}

export type UsageDashboardRoutes = ReturnType<typeof createUsageDashboardRoutes>;
