# MCP servers: the T3 Code contract

Threebot manages the MCP servers T3 Code gives its agents. It reads and writes T3's own settings and never keeps a copy. This note covers what Threebot relies on, checked against pingdotgg/t3code main (`packages/contracts/src/agentTools.ts`, `settings.ts`, `provider.ts`, `apps/server/src/mcp/toolkits/environment`) in December 2026.

## Connected apps: T3 Code's MCP servers by default

Decided 9 December 2026: T3 Code's own MCP servers are **the** way to connect apps in Threebot. Today, connections are handled by T3's MCP servers: a server added in Settings → MCP servers is saved in T3 Code's settings, every Bot's agent gets it when its next session starts, and the agent signs in with the user's own account. Threebot keeps no copy and no tokens.

[Executor](https://executor.sh) is a Labs feature, off by default: experimental and opt-in, for people who already run it (Settings → Labs → Executor connected apps; [architecture.md](architecture.md#executor-labs) has what the switch changes). An install that already had Executor configured keeps it on. Nothing on this page goes through Executor, and the suggested connectors below are never routed through it, hidden or marked because Executor covers the same app: both can be on at once, as two separate MCP servers.

## Suggested connectors

Settings → MCP servers lists a few official remote MCP servers under **Suggested connectors**. The list is static data in [`shared/suggested-mcp-servers.mts`](../shared/suggested-mcp-servers.mts), easy to edit:

| Connector | URL | Sign-in |
|---|---|---|
| Tuyo | `https://mcp.tuyo.com/mcp` | OAuth through `api.tuyo.com`, scope `account:read` (its `/.well-known/oauth-protected-resource` names it "Tuyo MCP"). |
| GitHub | `https://api.githubcopilot.com/mcp/` | OAuth through `github.com/login/oauth`. GitHub has no client registration, so sign-in needs a GitHub OAuth app's client ID in the form's OAuth client, or a token header; the form says so. |
| Notion | `https://mcp.notion.com/mcp` | OAuth through `mcp.notion.com`, which registers the client itself. |

- Nothing is installed or enabled by default. **Add** opens the usual add-server form with only the name and URL filled in: no keys, no headers. The user saves it with **Verify & save**; a server that answers 401 shows **Needs sign-in** with **Save anyway**, and the agent's own sign-in flow (below) follows.
- A suggestion whose URL is already saved, under any name, shows as added instead of offering Add again. A taken name gets a number (`tuyo-2`), so Add never replaces a saved server.
- Logos come from `GET /api/mcp/suggested/icons`, which looks each URL up the same way as a saved server's (see Server icons).
- Only public, customer-facing endpoints go in the list, each checked by hand first: a POST without a token must answer 401 with a `WWW-Authenticate` that points at the service's `oauth-protected-resource`. Linear's (`mcp.linear.app`) isn't listed yet: it couldn't be checked when the list was made.

## Where servers live

- **Global (this machine):** `settings.mcpServers`, keyed by name (`^[a-z][a-z0-9_-]{0,47}$`; `t3-code` and `t3-code-direct` are reserved). Each entry is `{ enabled, transport }`.
  - `transport` is `{ type: "stdio", command, args, env: Variable[] }` or `{ type: "http", url, headers: Variable[], oauth?: { clientId, clientSecret? } }`. The `oauth` client is for servers that don't let a client register itself, such as Google's (#46510). Only Claude and Codex use it.
- **Per project (a Bot is a project):** `settings.projectSettingsOverrides[projectId].mcpServers`. An entry with a `transport` adds a server to the project, or replaces the global one with the same name. `{ enabled }` alone switches a global server on or off for the project (#45175, #45362).
- **Agent sessions:** each session gets the enabled servers next to T3's own `t3-code` server, when it next starts. T3 never edits a provider's own config. Claude, Codex, Grok, OpenCode and the ACP agents (Antigravity, Kiro) get them. ACP agents that can't use URL servers get only the command servers. Nothing syncs back from a provider's own config.

## Reading and writing

| What | How |
|---|---|
| Read | WS `server.getSettings` (and `server.getConfig().settings`). |
| Write global | WS `server.updateSettings { patch: { mcpServers: { [name]: entry \| null } } }`. Each entry replaces one server; `null` removes it. Needs `providers:manage`. |
| Write per project | The same RPC with `patch.projectSettingsOverrides[projectId]`. T3 replaces the project's whole entry, so Threebot sends back the rest of the entry as it read it. |
| Effective list | WS `tools.list { projectId? \| threadId? }` gives `{ name, summary, definedBy, settingsEnabled, enabled }` for each server. |
| Linked machine | MCP tool `t3_mcp_servers_read { environmentId, projectId? }`, forwarded by the local T3. Reads only: T3 refuses `t3_mcp_server_update` from a linked caller. |

## Secrets are write-only (#38037)

A `Variable` is `{ name, value, sensitive, valueRedacted? }`, and an OAuth `clientSecret` has the same fields. When a `sensitive` value is saved, T3 moves it into its secret store and keeps it out of settings.json. Every answer shows it as `{ value: "", valueRedacted: true }`, and sending that back keeps the stored secret. Secrets are stored under the server's name, so renaming a server means entering its keys again.

Threebot's gateway adds one more layer. The browser sends a new secret as `{ secret }`, or `{ stored: true }` to keep the one T3 has. Every answer, from this machine or a linked one, shows a secret only as `{ stored }`. On a linked machine, a plain value whose name looks like a credential (auth, token, key…) is also shown as `{ stored }`, unless it only names a variable (`${NAME}`). An OAuth client secret is always treated as a secret, even when it was saved as plain text. The gateway never logs a request body. When a save that carries a secret fails, the gateway shows a fixed message instead of T3's, in case T3's message repeats the secret. Saves go one at a time, because T3 replaces a project's whole entry.

## Sign-in (OAuth)

The sign-in belongs to the agent, not to T3's settings.

- When a Claude or Codex session finds a server that needs a sign-in, it adds a `system_notice` turn item with `mcpSignIn: { server }` to the thread.
- `provider.mcpSignIn.start { threadId, providerThreadId, server }` returns `{ authorizationUrl | null, signedInAt }`. A null URL means the server needs no sign-in any more.
- The user approves the sign-in in a browser. The browser then lands on the agent's callback page, a localhost page on the agent's machine.
- T3 can't send that callback anywhere else. `start` takes no redirect address: Claude Code and Codex choose their own localhost callback, and the authorization request is bound to it and to a PKCE verifier only the agent holds. So the redirect can't land on Threebot's gateway.
- When the browser is on the agent's machine, the callback page loads and the agent finishes by itself. T3's `complete` checks for that first and then succeeds without reading `callbackUrl`. Threebot's `POST /api/mcp/sign-in/check` uses this. It calls `complete` with an address that can't be parsed: T3 refuses that before an agent sees it, so a check never disturbs a sign-in. The sign-in dialog asks every few seconds while the sign-in page is open, and closes once the agent is done.
- Anywhere else, such as a phone, the callback page won't load. The user pastes its address into `provider.mcpSignIn.complete { …, callbackUrl }` (Codex's is then fetched by T3 on the agent's machine). This is the fallback, shown first on touch devices.
- T3's errors here (`ProviderMcpSignInError`) never contain the callback URL, codes or tokens.
- Antigravity can't sign servers in from T3 (T3 answers "This agent can't sign MCP servers in from T3 Code."). Claude.ai connectors sign in on claude.ai.

## Checking a server before saving

Settings → MCP servers checks a proposed entry with a real, bounded handshake before saving it: `initialize`, `notifications/initialized`, then `tools/list`, followed by cleanup. A disabled server is saved without a handshake. The check runs in a staging copy, so a failed edit never replaces a working saved server.

- **Command:** the command is started with the proposed arguments and environment. Stored secrets are write-only in T3, so Threebot cannot read their values; a kept `{ stored: true }` is left out of the check. If the check fails, the UI shows the error with **Save anyway**, so an offline or not-yet-running server can still be saved.
- **URL:** the proposed URL and headers are used. `401`/`403` (or OAuth's `-32001`) means the server is reachable but needs a sign-in: the UI says **Needs sign-in** and offers **Save anyway**, since the sign-in itself needs the server saved first. An unreachable URL, a redirect, a non-200 answer or malformed JSON-RPC is a check failure.
- **Where it runs:** the check runs on the machine the gateway is on. A server being edited for another machine is validated but not started from here; the answer says it wasn't checked. The gateway's own credentials (`T3_*`, `THREEBOT_*`, `BOT_*`, `VAULT_*`, `CF_ACCESS_*`, `VAPID_*`) are never put in a tested command's environment or expanded from `${...}`.
- **Secrets:** no secret value, stderr line, URL credential or response body is ever put in an answer, an error or a log. The answer only says how many tools were listed and whether the server asked for a sign-in.

The UI runs this staged check when **Verify & save** is pressed for an enabled server (the button reads **Save** for one that stays off) and when **Test** is pressed, which never saves. A failed check or one that needs a sign-in stops the save and leaves **Save anyway** next to the message. The browser calls `POST /api/mcp/verify`; the existing PUT routes stay unverified, so other clients keep working the way they did.

## Status

T3 Code has no RPC for a live connection status. What it exposes is:

- whether a server is on for a project's or thread's sessions (`tools.list`);
- the sign-in notices above, which say a server needs a sign-in.

Threebot also refreshes every open MCP view on the gateway's `mcp` event, so a change made elsewhere shows at once.

## Older T3 Code

Everything is feature-detected:

- With no `mcpServers` in the settings, Threebot says this T3 Code can't manage MCP servers.
- With no `tools.list`, the effective list is `null`.
- If a linked machine has no `t3_mcp_servers_read` tool, it reports `supported: false`.
- If T3 has no sign-in RPC, the gateway returns a plain error.

## Server icons

T3 Code sends an MCP server's icon as `icon` on `mcpGateway.servers` entries and by name from `mcpGateway.serverIcons`: a small image data URL, the icon the server advertises or its site's favicon. The gateway passes on only image data URLs (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG; base64 or percent-encoded; at most 64 KB) and drops anything else, such as an address, `javascript:` or `data:text/html`. The app checks again and shows an icon only as an `<img>`, so an SVG runs no script; one that fails to load, or none, shows a globe (URL server) or terminal (command server).

For an HTTPS server T3 shows no icon for, the gateway looks one up from the product's own site (`server/mcp-icons.mts`): `mcp.` and `api.` endpoints map to their domain (`mcp.linear.app` → `linear.app`), Google's MCP hosts to their product's icon on `ssl.gstatic.com`, then its site (`gmailmcp.googleapis.com` → `mail.google.com`), `api.githubcopilot.com` to `github.com`, `mcp.notion.com` to `notion.so`, `*.metabaseapp.com` to `metabase.com`; any other host is tried as itself, then its domain. The fetch is `server/site-icons.mts`'s, public HTTPS only; [PRIVACY.md](../PRIVACY.md#site-and-mcp-server-icons) has its limits and caching.

## Built-in `bot` MCP server & `threebot_docs`

Every Bot automatically receives Threebot's own local `bot` MCP server (`POST /mcp/bot`, Streamable HTTP, loopback-only, forwarding headers refused). Since v0.2, each Bot authenticates with a scoped, revocable bearer token (`server/mcp-token-broker.mts` / per-Bot HMAC bearer) instead of sharing a single master secret — see [SANDBOX.md](SANDBOX.md).

The `bot` server exposes:

- **Vault (`vault_*`):** `vault_list`, `vault_fill_password`, `vault_fill_username`, `vault_save_login`, `vault_secret_file`, `vault_save_contact`.
- **Memory (`memory_search`):** Read-only ranked search over the Bot's `MEMORY.md`, `memory/notes/`, `memory/log.md`, and shared memory.
- **Routine progress (`routine_progress_read`, `routine_progress_save`):** Per-routine checkpoint note under `.bot/routines/`.
- **Projects board (`projects_*`):** Available when **Settings → Beta → Projects board** is enabled.
- **Local docs (`threebot_docs`):** Read-only tool (`{ action: "list" | "search" | "read", query?: string, slug?: string }`) serving the exact bundled offline docs for the running Threebot version (iOS/Android setup, remote access, routines, gate scripts, themes, troubleshooting, and MCP guides) with bounded output and strict slug validation.

## T3 Labs MCP Gateway & Curated MCP Store

- **T3 Labs MCP Gateway:** When T3 Code enables `mcpGateway.*`, Threebot lists managed gateway connectors (`GET /api/mcp/gateway`) and runs their OAuth lifecycle through `POST /api/mcp/gateway/{start,complete,sign-out}` without ever exposing credentials to the browser.
- **Curated MCP Store (`swk-tools/threebot-catalog`):** Browse **Official Verified** HTTP OAuth servers and **Reviewed Community** `stdio` servers directly inside **Settings → MCP servers**. See [MCP Store, Bot Templates & T3 Labs MCP Gateway](catalog-templates.md).

## Gateway routes

| Route | Does |
|---|---|
| `GET /api/mcp` | `{ supported, servers, projects, icons, gateway? }` for this machine. `icons` are the ones T3's gateway list carried. |
| `GET /api/mcp/suggested/icons` | `{ icons }`: the suggested connectors' logos by name, found from each one's URL. |
| `GET /api/mcp/icons` | `{ icons }`: each server's icon by name, T3's (`mcpGateway.serverIcons`) else one the gateway found from the server's address. |
| `GET /api/mcp/gateway` | Lists servers from T3 Labs MCP Gateway (`mcpGateway.*`). |
| `POST /api/mcp/gateway/start` / `complete` / `sign-out` | OAuth sign-in and sign-out lifecycle for T3 Labs MCP Gateway servers. |
| `PUT` / `DELETE /api/mcp/servers/:name` | Add, replace, switch or remove a global server. |
| `PUT` / `DELETE /api/mcp/projects/:projectId/servers/:name` | Give a Bot its own server, or `{ enabled }` to switch a global one; DELETE goes back to inheriting. |
| `POST /api/mcp/verify` | Staged `initialize` + `tools/list` for `{ name, projectId?, input }`; never saves. |
| `POST /api/mcp/sync` | Sync MCP server definitions across directly paired machines in the fleet. |
| `GET /api/mcp/projects/:projectId/effective` | `tools.list` for the Bot. |
| `GET /api/mcp/machines/:environmentId` | A linked machine's servers, read-only. |
| `POST /api/mcp/sign-in/start` / `check` / `complete` | T3's sign-in flow; `check` says whether the agent already finished it. |
