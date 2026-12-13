# Privacy

Threebot runs on your own computer and keeps your Bots, chats, files and Vault there. The only thing it can send to the Threebot project is an anonymous usage-stats ping, and only if you turn it on.

## Usage stats

**Off by default.** Threebot asks once: new installs on the last step of setup (the switch starts off), and other installs with a small card at the foot of the Bot list after a Bot first answers (**Share**, or × for no). Both places include an inline **Preview payload** toggle so you can inspect the exact JSON before opting in. Change it any time in **Settings → General → Privacy**, which also shows the exact JSON of the next ping (**See what's sent**) and when the last one went out.

**Forced off** when the computer running Threebot sets `DO_NOT_TRACK=1` or `THREEBOT_TELEMETRY=0`, whatever the setting says.

When on, the Threebot gateway (not your browser) sends at most one ping a day. If it fails, it waits until the next day; it never slows down or blocks Threebot.

### What a ping contains

| Field | Example | What it is |
|---|---|---|
| `schema` | `1` | Ping format version |
| `installId` | `3f6c2a51-…` | A random ID made on your computer. Not derived from your hostname, user or IP. **Reset** in Settings makes a new one. |
| `threebot` | `0.1.5` | Threebot version |
| `t3code` | `0.1.7` | T3 Code version (or `null` if T3 Code didn't answer) |
| `node` | `22.18.0` | Node version |
| `os`, `arch` | `linux`, `arm64` | Operating system and processor type |
| `installType` | `runtime` | Optional install method: `exe` (Windows installer/launcher), `runtime` (managed `~/.threebot/runtime`), or `source` (git checkout) |
| `bots` | `2-5` | How many Bots, as a range: `0`, `1`, `2-5`, `6-10`, `11+` |
| `routines` | `1` | How many routines your Bots have, same ranges |
| `features` | `{ "projects": true, "autoUpdate": false, "freshSessionRoutines": false }` | Whether the Projects board (beta), Update automatically, and fresh-session routines are on |
| `tokens` | `{ "claude-opus-5-5": { "turns": 12, "inputTokens": 480000, "cachedInputTokens": 410000, "cacheCreationTokens": 20000, "outputTokens": 9000 } }` | Tokens your Bots' threads used since the last ping, per model id, as T3 Code counted them. Left out when your T3 Code doesn't report token usage (before 0.1.5). |

A full example:

```json
{
  "schema": 1,
  "installId": "3f6c2a51-8d1e-4b7a-9c0f-2e5d7a1b4c93",
  "threebot": "0.1.5",
  "t3code": "0.1.7",
  "node": "22.18.0",
  "os": "linux",
  "arch": "arm64",
  "installType": "runtime",
  "bots": "2-5",
  "routines": "1",
  "features": { "projects": true, "autoUpdate": true, "freshSessionRoutines": false },
  "tokens": {
    "claude-opus-5-5": { "turns": 12, "inputTokens": 480000, "cachedInputTokens": 410000, "cacheCreationTokens": 20000, "outputTokens": 9000 }
  }
}
```

### Never sent

Messages, prompts or replies, thread or routine titles, Bot names, file names or paths, Vault items, connected apps or accounts, project names, hostnames, usernames, emails, IP addresses, or anything typed into Threebot. Version strings and model ids that don't look like versions or ids are replaced with `other` before sending.

### Where it goes

To `https://stats.swk.tools`, a small collector in this repository ([`telemetry/`](telemetry)): a Cloudflare Worker that checks every ping against the format above, drops any other field, keeps one ping per install ID per day, and stores no IP addresses or request headers. Pings are kept for at most 400 days; a daily job deletes older ones.

## Site and MCP server icons

To show logos, the Threebot gateway (not your browser) fetches a site's own icon from that site: for a login in your Vault, a connected app, an MCP server that T3 Code shows no icon for, and the few suggested connectors listed in Settings → MCP servers (their sites, such as tuyo.com, github.com and notion.so, are asked when that page opens, cached as below, whether or not you add one). No icon service is asked, so none learns which sites, apps or servers you use.

- **What it asks for:** the site's home page, to read its `<link rel="icon">` tags, then that icon or `/favicon.ico`, `/favicon.svg` or `/favicon.png`. Plain `GET` requests with no cookies, no credentials, no referrer, and the user agent `Threebot (site icon)`. An MCP server's own address, headers and tokens are never sent: the gateway asks the product's public site, such as `slack.com` for `mcp.slack.com` or `github.com` for `api.githubcopilot.com`. For Google's MCP servers (`gmailmcp.googleapis.com` and the like) it first fetches that product's icon from Google's static host, `ssl.gstatic.com`.
- **Only public HTTPS sites.** Every hop of a redirect must be HTTPS to a name whose addresses are all public, and the connection goes only to the address that was checked. Loopback, private (RFC 1918), link-local, cloud metadata, carrier-grade NAT and IPv6 private and mapped addresses are refused, so an icon lookup can't reach your local network. MCP servers on a plain-HTTP, IP or local address get no lookup at all.
- **Size and time limits:** at most 3 redirects, 8 seconds per request, 512 KB of page and 1 MB of image. An image is re-encoded as a small PNG (an `.ico` is checked to be one), so nothing else from the site reaches your browser.
- **Cached** on the computer running Threebot (`bots/.botapp/site-icons`) and in memory: a found icon for 30 days, a site without one for a day, and a site that didn't answer for 5 minutes. A list of MCP servers never waits more than a few seconds for icons; slower ones show on the next visit.

Icons T3 Code finds itself come from T3 Code, which asks the MCP server it already signs in to and its site's favicon.

## Petdex avatars

Threebot contacts Petdex only from your browser, and only while you use the Petdex tab of the avatar editor. Opening that tab downloads Petdex's pet list from `https://petdex.dev/api/manifest` (about 2 MB, once per page load) so you can search it; picking a pet downloads that one pet's sprite sheet from `assets.petdex.dev`. Both downloads carry no cookies and no referrer. The Threebot gateway never contacts Petdex: it stores a small copy of the picked pet with the Bot, so showing the avatar later never contacts Petdex again.

## Optional gateway delivery for reviewed drafts

By default, Threebot never contacts an email or SMS service: approving an email or SMS draft only prepares a local `mailto:` or `sms:` link on your device. If you explicitly configure optional Resend (`THREEBOT_RESEND_API_KEY`, `THREEBOT_MAIL_FROM`) or Twilio (`THREEBOT_TWILIO_ACCOUNT_SID`, `THREEBOT_TWILIO_AUTH_TOKEN`, `THREEBOT_SMS_FROM`) environment variables on your gateway and approve a draft, the gateway sends that single reviewed message to `api.resend.com` or `api.twilio.com`. Credentials remain in the gateway environment and are never sent to the browser or to Bots. See [docs/self-hosting.md](docs/self-hosting.md#optional-gateway-delivery-for-reviewed-drafts).
