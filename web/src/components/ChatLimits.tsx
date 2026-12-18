import { useEffect, useState } from "react";
import { useT } from "../i18n";
import { chatLimits } from "../lib/chatLimits";
import { watchProviderData } from "../lib/providerData";
import { parseProviderUsage, type ParsedProviderLimit } from "../lib/usageApi";

export function ChatLimits({ instanceId }: { instanceId: string }) {
  const t = useT();
  const [providers, setProviders] = useState<ParsedProviderLimit[]>([]);
  const [tick, refresh] = useState(0);
  useEffect(() => watchProviderData(value => {
    try {
      setProviders(parseProviderUsage(value));
    } catch {
      // An incomplete snapshot is not evidence that the limits disappeared.
    }
  }, () => { /* Keep the last reading while the shared stream reconnects. */ }), []);

  const limits = chatLimits(providers, instanceId, Date.now());
  const reset = Math.min(...limits.map(limit => limit.reset));
  useEffect(() => {
    if (!Number.isFinite(reset)) return;
    // Expire stale windows locally even if no new provider status arrives.
    const timer = window.setTimeout(() => refresh(n => n + 1), Math.min(reset - Date.now(), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [reset, tick]);
  if (!limits.length) return null;
  return (
    <div className="flex min-w-0 max-w-full items-center gap-4 overflow-x-auto whitespace-nowrap px-2 pb-2 text-[12px] text-muted tabular-nums" data-chat-limits="">
      {limits.map(({ id, name, label, remaining, checkedAt }) => (
        <span className="shrink-0" key={id} title={checkedAt ? new Date(checkedAt).toLocaleString() : undefined}>
          {name} · {label} <strong className={remaining <= 10 ? "text-danger" : "text-fg"}>
            {t("modelPicker.quotaLeft", { percent: remaining })}
          </strong>
        </span>
      ))}
    </div>
  );
}
