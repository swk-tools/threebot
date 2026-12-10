// A one-click "Enable T3 MCP Gateway" banner for Connectors. With the gateway on, T3 signs in to each HTTP
// MCP server once and every harness (Claude, Codex, Cursor, …) uses that sign-in. A T3 Code without the
// gateway shows `fallback` instead (per-thread sign-in through `provider.mcpSignIn.*`), or nothing.
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ShieldCheck } from "lucide-react";
import { Pill } from "./ui";
import { t3Extensions } from "../lib/t3Extensions";

export function McpGatewayBanner({ fallback = null, onEnabled, className }: { fallback?: ReactNode; onEnabled?: () => void; className?: string }) {
  const [state, setState] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    t3Extensions.mcpGateway().then((value) => { if (live) setState(value); }, () => { if (live) setState({ supported: false, enabled: false }); });
    return () => { live = false; };
  }, []);
  if (!state) return null;
  if (!state.supported) return <>{fallback}</>;
  if (state.enabled) return null;
  const enable = async () => {
    setBusy(true);
    setError(null);
    try {
      await t3Extensions.setMcpGateway(true);
      setState({ supported: true, enabled: true });
      onEnabled?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't turn it on.");
    } finally { setBusy(false); }
  };
  return (
    <div role="region" aria-label="T3 MCP Gateway" className={clsx("flex items-start gap-3 rounded-xl border border-line bg-elevated/60 p-3", className)}>
      <ShieldCheck size={18} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-medium">Sign in once for every agent</p>
        <p className="text-[12.5px] text-muted">Turn on T3's MCP Gateway and each connector's sign-in works in Claude, Codex, Cursor and every other harness.</p>
        {error && <p className="mt-1 text-[12.5px] text-danger" role="alert">{error}</p>}
      </div>
      <Pill disabled={busy} onClick={() => void enable()}>{busy ? "Turning on…" : "Enable T3 MCP Gateway"}</Pill>
    </div>
  );
}
