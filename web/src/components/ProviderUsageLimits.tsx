// Each provider's quota as T3 Code reports it (`server.getProviderUsageLimits`): a bar, what's used, and a
// countdown to the reset, plus "Use a reset credit" where T3 offers one (`provider.consumeResetCredit`).
// Nothing renders on a T3 Code without usage limits.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Pill } from "./ui";
import { t3Extensions, type ProviderUsageLimit } from "../lib/t3Extensions";

/** "2d 4h", "3h 12m", "8m", "now". */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const minutes = Math.ceil(ms / 60_000);
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), rest = minutes % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${rest}m`;
  return `${rest}m`;
}
const percent = (fraction: number | null) => fraction === null ? null : Math.round(fraction * 100);

export function ProviderUsageLimits({ refreshMs = 60_000, now = () => Date.now() }: { refreshMs?: number; now?: () => number }) {
  const [limits, setLimits] = useState<ProviderUsageLimit[] | null>(null);
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let reload: ReturnType<typeof setInterval> | null = null;
    let tick: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (reload) { clearInterval(reload); reload = null; }
      if (tick) { clearInterval(tick); tick = null; }
    };
    const load = () => t3Extensions.usageLimits().then((answer) => {
      if (!live) return;
      if (!answer.supported) {
        setLimits(null);
        stop();
        return;
      }
      setLimits(answer.limits ?? []);
    }, () => {});
    void load();
    reload = setInterval(load, refreshMs);
    tick = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => { live = false; stop(); };
  }, [refreshMs]);
  if (!limits?.length) return null;
  const reset = async (instanceId: string) => {
    setBusy(instanceId);
    setMessage(null);
    try {
      const { consumed } = await t3Extensions.consumeResetCredit(instanceId);
      setMessage(consumed ? "Limit reset." : "T3 Code didn't use the credit.");
      const answer = await t3Extensions.usageLimits();
      if (answer.supported) setLimits(answer.limits ?? []);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Couldn't use the credit.");
    } finally { setBusy(null); }
  };
  return (
    <section aria-label="Usage limits" className="space-y-3">
      {limits.map((limit) => {
        const used = percent(limit.fraction);
        const resetIn = limit.resetsAt ? Date.parse(limit.resetsAt) - now() : null;
        return (
          <div key={`${limit.instanceId}-${limit.window}`} data-limit={limit.instanceId}>
            <div className="flex items-baseline justify-between gap-2 text-[13px]">
              <span className="font-medium">{limit.label} <span className="font-normal text-muted">· {limit.window}</span></span>
              <span className="text-muted">{used === null ? "—" : `${used}% used`}{resetIn !== null && ` · resets in ${formatCountdown(resetIn)}`}</span>
            </div>
            <div className="mt-1 h-2 overflow-hidden rounded-full bg-pill-soft" role="progressbar" aria-label={`${limit.label} ${limit.window}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used ?? undefined}>
              <div className={clsx("h-full rounded-full", (used ?? 0) >= 90 ? "bg-danger" : "bg-pill")} style={{ width: `${used ?? 0}%` }} />
            </div>
            {limit.resetCredits > 0 && (
              <Pill variant="soft" className="mt-2" disabled={busy !== null} onClick={() => void reset(limit.instanceId)}>
                {busy === limit.instanceId ? "Resetting…" : `Use a reset credit (${limit.resetCredits} left)`}
              </Pill>
            )}
          </div>
        );
      })}
      {message && <p className="text-[12.5px] text-muted" role="status">{message}</p>}
    </section>
  );
}
