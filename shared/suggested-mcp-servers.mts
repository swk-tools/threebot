// Suggested connectors: official remote MCP servers that Settings → MCP servers offers as a one-click Add.
// Nothing here is installed or enabled by default. Add only fills in the usual add-server form with a name and
// a URL (no keys, no headers); the user still presses Verify & save, and signs in with their own account.
//
// To change the list, edit this array. Each URL must be the service's own public MCP endpoint, checked by hand
// before it goes in: a POST without a token answers 401 with a `WWW-Authenticate` that points at the service's
// `/.well-known/oauth-protected-resource`. The gateway finds each logo from the URL (server/mcp-icons.mts).

export type SuggestedMcpServer = {
  /** The server's name in T3 Code's settings (`^[a-z][a-z0-9_-]{0,47}$`); the form lets the user change it. */
  name: string;
  /** What the app shows. */
  title: string;
  /** A remote (HTTP) MCP endpoint, always HTTPS. */
  url: string;
  /** One line on what it gives a Bot. */
  description: string;
  /** Shown in the form when signing in needs more than the URL. */
  note?: string;
};

export const SUGGESTED_MCP_SERVERS: readonly SuggestedMcpServer[] = Object.freeze([
  {
    // Checked 2026-12-09: 401, scope account:read, resource_name "Tuyo MCP", authorization server api.tuyo.com.
    name: "tuyo",
    title: "Tuyo",
    url: "https://mcp.tuyo.com/mcp",
    description: "Your Tuyo account, read-only. Sign in with Tuyo.",
  },
  {
    // Checked 2026-12-09: 401, resource_name "GitHub MCP Server", authorization server github.com/login/oauth.
    name: "github",
    title: "GitHub",
    url: "https://api.githubcopilot.com/mcp/",
    description: "Repositories, issues and pull requests.",
    note: "GitHub doesn't let apps register themselves for sign-in. Add a GitHub OAuth app's client ID under OAuth client, or a token as an Authorization header.",
  },
  {
    // Checked 2026-12-09: 401, resource_name "Notion MCP (Beta)", authorization server mcp.notion.com.
    name: "notion",
    title: "Notion",
    url: "https://mcp.notion.com/mcp",
    description: "Pages, databases and search in your workspace.",
  },
].map((entry) => Object.freeze(entry)));

/** An address compared loosely: scheme and host in lower case, no trailing slash. */
function comparable(address: string): string {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`.toLowerCase();
  } catch {
    return address.trim().replace(/\/+$/, "").toLowerCase();
  }
}

/** The name of a saved server that already points at the suggestion's URL, or null. */
export function savedAs(suggestion: Pick<SuggestedMcpServer, "url">, servers: Record<string, { url?: string }>): string | null {
  const want = comparable(suggestion.url);
  return Object.keys(servers).sort().find((name) => typeof servers[name]?.url === "string" && comparable(servers[name].url!) === want) ?? null;
}

/** A name for the new server: the suggestion's own, or with a number when that name is already taken. */
export function freeName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n++) if (!taken.includes(`${name}-${n}`)) return `${name}-${n}`;
}
