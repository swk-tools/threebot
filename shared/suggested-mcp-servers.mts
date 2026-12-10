// Matching a catalog app against the MCP servers already saved in T3 Code's settings, and naming a new one.
// Settings → Apps uses these so an app saved under another name (renamed, or imported from an agent) shows as
// connected instead of offering Connect again.

/** An address compared loosely: scheme and host in lower case, no trailing slash. */
function comparable(address: string): string {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`.toLowerCase();
  } catch {
    return address.trim().replace(/\/+$/, "").toLowerCase();
  }
}

/** The name of a saved server that already points at the app's URL, or null. */
export function savedAs(app: { url: string }, servers: Record<string, { url?: string }>): string | null {
  const want = comparable(app.url);
  return Object.keys(servers).sort().find((name) => typeof servers[name]?.url === "string" && comparable(servers[name].url!) === want) ?? null;
}

/** A name for the new server: the app's own, or with a number when that name is already taken. */
export function freeName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n++) if (!taken.includes(`${name}-${n}`)) return `${name}-${n}`;
}
