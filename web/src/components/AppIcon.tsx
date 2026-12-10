import { useState, type ReactNode } from "react";
import { appDomain, siteIconUrl } from "../lib/siteIcons";

type Source = string | null | undefined;

/** The logos to try for an app, best first: its own icons, then its site's icon. */
export function appIconSources(name: string, icons: Source | Source[], domain?: string | null) {
  const known = appDomain(name);
  const candidates = [...(Array.isArray(icons) ? icons : [icons]), known && siteIconUrl(known), domain && siteIconUrl(domain)];
  return [...new Set(candidates.filter((value): value is string => Boolean(value)))];
}

/** An app's logo. Each source that fails to load gives way to the next, then to the fallback. `small` matches an MCP server's icon in a list. */
export function AppIcon({ name, src, domain, fallback, badge, small = false }: { name: string; src?: Source | Source[]; domain?: string | null; fallback?: ReactNode; badge?: ReactNode; small?: boolean }) {
  const sources = appIconSources(name, src, domain);
  const [failed, setFailed] = useState<string[]>([]);
  const logo = sources.find((source) => !failed.includes(source));
  const tile = <span data-app-name={name} className={`grid shrink-0 place-items-center overflow-hidden font-medium ${small ? "size-7 rounded-lg text-[12px] ring-1 ring-line" : "size-9 rounded-xl text-[13px]"} ${logo ? "bg-white" : small ? "bg-card-inner text-muted" : "bg-card"}`}>{logo ? <img src={logo} alt="" loading="lazy" className={small ? "size-[19px] object-contain" : "size-6 object-contain"} onError={() => setFailed((list) => [...list, logo])} /> : fallback ?? name.slice(0, 1).toUpperCase()}</span>;
  if (!badge) return tile;
  return <span className="relative shrink-0">{tile}<span className="absolute -bottom-1 -right-1 grid size-4 place-items-center rounded-full bg-success text-white ring-2 ring-elevated">{badge}</span></span>;
}
