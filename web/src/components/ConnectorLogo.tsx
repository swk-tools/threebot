import { useState, type ReactNode } from "react";
import { connectorIconUrl, type CatalogConnector } from "../lib/catalog";

/**
 * A connector's brand logo from the catalog (`iconUrl`, or its repo `icon`). The catalog draws its marks for a dark
 * ground (GitHub, Notion and Vercel are white), so they sit on a fixed dark tile that reads in light and dark themes.
 * With no icon, or a broken one, it shows `fallback`.
 */
export function ConnectorLogo({ connector, fallback, size = 36 }: { connector: CatalogConnector; fallback: ReactNode; size?: number }) {
  const src = connectorIconUrl(connector);
  const [broken, setBroken] = useState<string | null>(null);
  if (!src || broken === src) return <span data-connector-logo="fallback" className="contents">{fallback}</span>;
  return <span data-connector-logo="image" aria-hidden="true" className="grid shrink-0 place-items-center overflow-hidden rounded-xl bg-[#17151f] ring-1 ring-line" style={{ width: size, height: size }}>
    <img src={src} alt="" width={size} height={size} loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false}
      className="object-contain" style={{ width: Math.round(size * 0.62), height: Math.round(size * 0.62) }} onError={() => setBroken(src)} />
  </span>;
}
