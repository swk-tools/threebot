import { usageDisplayPercent, type ParsedProviderLimit } from "../../../shared/usage.mts";

// A shared driver or a similar display name does not identify an account.
export function chatLimits(providers: readonly ParsedProviderLimit[], instanceId: string, now: number) {
  const provider = providers.find(p => p.id === instanceId);
  if (!provider || provider.unavailable) return [];
  return provider.windows.flatMap(window => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
    if (!Number.isFinite(window.usedPercent) || !(reset > now)) return [];
    return [{
      id: window.id,
      name: provider.name,
      label: window.label,
      remaining: 100 - usageDisplayPercent(window.usedPercent),
      checkedAt: provider.checkedAt,
      reset,
    }];
  });
}
