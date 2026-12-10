// Settings → Apps: one list of what Bots can use, from two sources. MCP servers live in T3 Code's settings
// (official HTTP connectors with their own OAuth, or local commands); Executor's hosted apps sign in with one
// click. The same app can come from both (Slack, Google Drive): this module picks one card per app, so a Bot
// never ends up with two Slacks. Pure functions only; the pane does the reading and saving.
import { savedAs } from "../../../shared/suggested-mcp-servers.mts";
import type { CatalogConnector } from "./catalog";
import type { CatalogEntry, ExecutorApp } from "./executor";

/** One app's identity across both sources: its name in lower case, letters and digits only. */
export function appKey(name: string): string {
  const key = name.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return key || name.trim().toLocaleLowerCase();
}

type Named = { id: string; name: string; slug?: string };
/** The same app by name, or by id (an installed Executor app also by its slug). */
export function sameApp(a: Named, b: Named): boolean {
  const ids = (item: Named) => [item.id, ...(item.slug ? [item.slug] : [])].map(appKey);
  return appKey(a.name) === appKey(b.name) || ids(a).some((id) => ids(b).includes(id));
}

/** The saved MCP server that already is this connector: its URL under any name, else its name. */
export function installedServer(connector: CatalogConnector, servers: Record<string, { url?: string; command?: string }>): string | null {
  if (connector.transport === "http") {
    const byUrl = savedAs(connector, servers);
    if (byUrl) return byUrl;
  }
  const keys = [appKey(connector.id), appKey(connector.name)];
  return Object.keys(servers).sort().find((name) => keys.includes(appKey(name))) ?? null;
}

export type AppSource = { kind: "mcp"; connector: CatalogConnector } | { kind: "executor"; entry: CatalogEntry };
export type AppConnection = { kind: "mcp"; server: string } | { kind: "executor"; app: ExecutorApp };

/** One card in Browse. */
export type MergedApp = {
  key: string;
  name: string;
  description: string;
  category: string;
  /** A logo the source gave, if any; `domain` is the app's own site for the gateway's site icon. */
  icon: string | null;
  domain: string | null;
  /** What Connect uses. */
  source: AppSource;
  /** The other source for the same app, offered only from its detail ("Use local MCP instead"). */
  twin: AppSource | null;
  /** Already connected, from either source: the card then manages that one and never offers its twin. */
  connection: AppConnection | null;
  /** A local command: shown as "Runs locally" and reviewed before it is saved. */
  local: boolean;
  /** Connect can't sign in by itself: the server form opens with this note instead. */
  setupNote: string | null;
};

/**
 * Which source an app's card uses, best first:
 * 1. whichever is already connected (its twin is never offered);
 * 2. an official MCP server with its own OAuth (GitHub, Notion, Linear, Stripe…);
 * 3. Executor, when it is on (Gmail, Calendar, Drive, X, and apps whose MCP server is only a local command);
 * 4. a local MCP command.
 */
export function preferredSource({ mcp, executor, mcpConnected = false, executorConnected = false, executorOn }: {
  mcp?: CatalogConnector | null; executor?: CatalogEntry | null; mcpConnected?: boolean; executorConnected?: boolean; executorOn: boolean;
}): "mcp" | "executor" | null {
  const hosted = executorOn && executor ? executor : null;
  if (mcp && mcpConnected) return "mcp";
  if (hosted && executorConnected) return "executor";
  if (mcp?.trustTier === "official-http-oauth") return "mcp";
  if (hosted) return "executor";
  return mcp ? "mcp" : null;
}

const ACRONYMS = new Set(["ai", "api", "crm", "erp", "hr", "it", "seo", "sql"]);
/** Executor's categories are lowercase slugs; shown as titles like the catalog's own. */
export const categoryLabel = (name: string) => name.replace(/\p{L}+/gu, (word) => ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1));

/** Connectors whose sign-in needs an OAuth client the user registers: Connect opens the server form with this note. */
const SETUP_NOTES: Record<string, string> = {
  github: "GitHub doesn't let apps register themselves for sign-in. Add a GitHub OAuth app's client ID under OAuth client, or a token as an Authorization header.",
};

const siteOf = (address: string) => { try { return new URL(address).hostname.replace(/^www\./, "") || null; } catch { return null; } };

/** Browse's cards: one per app across the catalog's MCP connectors and Executor's catalog, sorted by name. */
export function mergeCatalog({ connectors, executorEntries = [], servers, executorApps = [], executorOn }: {
  connectors: readonly CatalogConnector[];
  executorEntries?: readonly CatalogEntry[];
  servers: Record<string, { url?: string; command?: string }>;
  executorApps?: readonly ExecutorApp[];
  executorOn: boolean;
}): MergedApp[] {
  const groups: { mcp?: CatalogConnector; executor?: CatalogEntry }[] = [];
  for (const connector of connectors) if (!groups.some((group) => group.mcp && sameApp(group.mcp, connector))) groups.push({ mcp: connector });
  if (executorOn) for (const entry of executorEntries) {
    const group = groups.find((item) => (item.mcp && sameApp(item.mcp, entry)) || (item.executor && sameApp(item.executor, entry)));
    if (!group) groups.push({ executor: entry });
    else if (!group.executor) group.executor = entry;
  }
  // An installed hosted app keeps its card while Executor's catalog is loading or unreadable.
  if (executorOn) for (const app of executorApps) {
    const group = groups.find((item) => (item.mcp && sameApp(item.mcp, app)) || (item.executor && sameApp(item.executor, app)));
    const entry: CatalogEntry = { id: app.slug, name: app.name, description: "", icon: app.icon ?? null, auth: [], authLabels: [], category: null };
    if (!group) groups.push({ executor: entry });
    else if (!group.executor) group.executor = entry;
  }
  const apps = groups.flatMap(({ mcp, executor }): MergedApp[] => {
    const server = mcp ? installedServer(mcp, servers) : null;
    const hosted = executorOn ? executorApps.find((app) => (mcp && sameApp(mcp, app)) || (executor && sameApp(executor, app))) : undefined;
    const kind = preferredSource({ mcp, executor, mcpConnected: Boolean(server), executorConnected: Boolean(hosted), executorOn });
    if (!kind) return [];
    const source: AppSource = kind === "mcp" ? { kind, connector: mcp! } : { kind, entry: executor! };
    const twin: AppSource | null = kind === "mcp" ? (executorOn && executor ? { kind: "executor", entry: executor } : null) : (mcp ? { kind: "mcp", connector: mcp } : null);
    const connection: AppConnection | null = kind === "mcp" ? (server ? { kind, server } : null) : (hosted ? { kind, app: hosted } : null);
    const name = kind === "mcp" ? mcp!.name : executor!.name;
    return [{
      key: appKey(name),
      name,
      description: (kind === "mcp" ? mcp!.description : executor!.description) || mcp?.description || executor?.description || "",
      category: mcp?.category ?? (executor?.category ? categoryLabel(executor.category) : "Other"),
      icon: executor?.icon ?? hosted?.icon ?? null,
      domain: hosted?.domain ?? (mcp ? siteOf(mcp.homepage) : null),
      source, twin, connection,
      local: kind === "mcp" && mcp!.transport === "stdio",
      setupNote: kind === "mcp" ? SETUP_NOTES[appKey(mcp!.id)] ?? null : null,
    }];
  });
  return apps.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export type ConnectedApp = { kind: "mcp"; key: string; name: string } | { kind: "executor"; key: string; name: string; app: ExecutorApp };

/** Connected: every saved MCP server and installed hosted app in one flat list, by name. */
export function connectedApps({ servers, executorApps = [] }: { servers: Record<string, unknown>; executorApps?: readonly ExecutorApp[] }): ConnectedApp[] {
  const rows: ConnectedApp[] = [
    ...Object.keys(servers).map((name): ConnectedApp => ({ kind: "mcp", key: appKey(name), name })),
    // A hosted install with no account yet (its local MCP was picked instead) steps aside for that server.
    ...executorApps.filter((app) => !(app.status === "needs-connection" && Object.keys(servers).some((name) => appKey(name) === appKey(app.name))))
      .map((app): ConnectedApp => ({ kind: "executor", key: appKey(app.name), name: app.name, app })),
  ];
  return rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.kind === b.kind ? 0 : a.kind === "mcp" ? -1 : 1));
}
