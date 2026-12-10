<p align="center"><img src="docs/assets/threebot.png" width="128" alt="The Threebot ball" /></p>

<h1 align="center">Threebot</h1>

<p align="center"><b>Your Bot is a T3 thread.</b><br />Open-source, self-hosted personal AI agents on T3 Code — a Grok Bot &amp; OpenClaw alternative on your own subscriptions or local models, with $0 markup.</p>

<p align="center"><a href="https://threebot.dev/"><b>Website</b></a> · <a href="https://threebot.dev/docs/">Docs</a> · <a href="https://threebot.dev/llms.txt">llms.txt</a> · <a href="ROADMAP.md">Roadmap</a> · <a href="https://t3.codes">T3 Code</a></p>

![The ball looking over the Threebot desktop app](docs/assets/hero.webp)

**Threebot** is an open-source, self-hosted personal AI agents app built on [T3 Code](https://github.com/pingdotgg/t3code). It's a self-hosted **Grok Bot replacement** and **OpenClaw alternative** that runs on your own machine using the AI subscriptions or local models you already pay for — with **$0 markup**.

Each Bot is a long-lived T3 thread with a face, plain Markdown memory, scheduled routines, an encrypted login vault, connected apps, multi-Bot Rooms, and an installable messaging app on your phone. Nothing new to pay for — Threebot doesn't resell AI; your Bots use the providers T3 Code already has.

| First the Bot | Then its thread, with the same face |
|---|---|
| ![Create New Bot](web/public/welcome/img/create.webp) | ![The same icon in T3 Code's sidebar](web/public/welcome/img/thread.webp) |

| The desktop app | It asks on your phone |
|---|---|
| ![Ship's chat, subagents and details](web/public/welcome/img/desktop.webp) | ![A question with small Send and Not yet buttons](web/public/welcome/img/ask.webp) |

| Connect your apps | A vault for its logins |
|---|---|
| ![Connect apps with real logos](web/public/welcome/img/connect.webp) | ![The Vault](web/public/welcome/img/vault-logos.webp) |

| Routines | Choose the model |
|---|---|
| ![Do this every weekday at 8](web/public/welcome/img/routine-chat.webp) | ![Threebot's model selector](web/public/welcome/img/model-sheet.webp) |

The screens are real runs on sample data.

## Threebot vs Grok Bot & OpenClaw

| | Threebot | Grok Bot | OpenClaw |
|---|---|---|---|
| **Hosting & privacy** | Self-hosted on your Mac, Linux, or Windows machine; local folders, Markdown memory, and local SQLite in `~/.threebot` | Cloud-hosted by xAI | Self-hosted on your own machine or server |
| **Models & pricing** | Bring your own T3 Code subscriptions (Claude, Codex, Cursor, Grok Build, OpenCode, Antigravity, Pi, etc.) or local models; $0 markup | Tied to xAI's hosted offering and billing | Bring your own API keys, supported subscription sign-ins, or local models |
| **Underlying runtime** | Built directly on [T3 Code](https://t3.codes) — every Bot is a real T3 thread you can open, inspect, or take over anytime | Proprietary hosted agent backend | Standalone agent runtime |
| **Memory & vault** | Plain Markdown (`MEMORY.md`, topic notes, shared memory) with `memory_search`, plus an AES-256-GCM Vault that fills website logins without exposing passwords to the model | Vendor-managed memory and connected accounts | Local workspace files and skill/provider config |
| **Mobile & multi-machine** | Installable messaging PWA (Tailscale, Cloudflare Tunnel, or Cloudflare Access) with push deep links, Rooms, Needs You inbox, and linked T3 machines with failover | Hosted web / mobile app | Messaging channel bridges (Telegram, WhatsApp, Discord, etc.) and web UI |
| **License** | MIT open source | Closed source | MIT open source |

## Run it

You need Node 22.18 or newer (on Windows, Node comes bundled with the installer). Don't have [T3 Code](https://t3.codes) yet? `threebot up` — and the Threebot app's first-run setup — installs T3 Code automatically and walks you through connecting an AI provider.

```sh
curl -fsSL https://threebot.dev/install.sh | sh
threebot up
```

On Windows, download `Threebot-Setup-<version>.exe` from [releases](https://github.com/swk-tools/threebot/releases) for a one-click install with no admin prompt, or the portable bundle (`Threebot-<version>-win64.zip`): unzip it and double-click `Threebot.exe`. Both install into `%LOCALAPPDATA%\Programs\Threebot`, add Start Menu and Startup shortcuts, start the gateway and open the app; Node and the icon come with them. If T3 Code isn't installed yet, Threebot offers a one-click install right inside the app and guides you through connecting your AI provider. Or use PowerShell:

```powershell
irm https://raw.githubusercontent.com/swk-tools/threebot/main/install.ps1 | iex
threebot up
```

The installer downloads the latest [release](https://github.com/swk-tools/threebot/releases), checks it against the release's SHA-256 sums and installs it in `~/.threebot`. `threebot up` installs and starts T3 Code if it isn't on this machine yet, issues a token, starts Threebot as a background service (launchd on macOS, systemd on Linux, the Startup folder on Windows) and prints its address, <http://127.0.0.1:3780>. Open it to connect an AI provider (or use the ones T3 Code already has) and create your first Bot.

Already run T3 Desktop or your own `t3 serve`? Use `threebot up --no-start-t3` so Threebot never installs a T3 background service (`--no-install-t3` also skips downloading T3 Code). On a VPS or in a container without a user service manager, `threebot up` starts `t3 serve` in the background instead, and saves the token even if T3 Code can't start yet. With no desktop, `threebot up` prints an SSH tunnel command for opening Threebot from your computer, and terminal sign-in commands for Claude, Codex and OpenCode.

To use it on your phone, open **Settings → Remote access**:

- **Tailscale**, one click: a private `https://…ts.net` link only you can open, from your own devices.
- **Cloudflare**, one click after setting a password: a public `trycloudflare.com` link that works anywhere, with no Cloudflare account.
- **Your own domain with Google sign-in**, through Cloudflare Access: [the guide](docs/cloudflare-access.md).

**Settings → Updates** shows new releases and installs them, like T3 Code: it downloads and checks the new version, restarts the service, and goes back to the old one if the new one doesn't start. From a terminal, run `threebot update`. `threebot help` lists the other commands.

**Settings → Usage stats** can share anonymous usage stats (versions, Bot and routine counts in ranges, and token counts per model). They are off unless you turn them on, and Settings shows the exact data before it's sent. [PRIVACY.md](PRIVACY.md) lists every field.

Threebot listens on `127.0.0.1` by default, with no sign-in. [The self-hosting guide](docs/self-hosting.md) covers remote access and [separate user profiles](docs/self-hosting.md#user-profiles).

### From source

```sh
git clone https://github.com/swk-tools/threebot.git
cd threebot
npm run setup

cp .env.example .env
t3 auth session issue --ttl 30d --label threebot --token-only   # paste into T3_TOKEN
npm start
```

If T3 Code isn't on port 3773, set `T3_URL` in `.env`. A checkout updates with `git pull && npm run setup`.

A Bot is a T3 thread, so it runs on whatever T3 Code runs: Claude, Codex, Cursor, Grok Build, OpenCode, Antigravity, Muse Code, Pi, fx, ACP agents such as Hermes, and local models. See [docs/harnesses.md](docs/harnesses.md) for harness-specific MCP setup notes.

## What's in it

**On top of T3 Code**

| In Threebot | In T3 Code |
|---|---|
| A Bot | A long-lived thread in its own project |
| Subagents | T3 subagents and delegated threads (local or remote) |
| Thread Groups | T3 Thread Groups across local and linked machines |
| Routines | Scheduled tasks |
| A Bot's computer | The T3 browser, with Take control |
| The model in Bot details | Your T3 providers |

Everything stays a normal T3 thread, so you can open any of it in T3 Code at any time.

**Added by Threebot**

- **Messaging PWA & mobile craft.** Installable phone and desktop app with themes, swipe-to-reply, left-edge swipe navigation, PWA Share Target ("Share to a Bot"), push notifications that deep-link straight to the pending card, partial-quote replies, and `@` mentions of your Bots.
- **Needs You inbox & Command Palette (`Cmd+K`).** Unified attention inbox across all Bots, subagents, and failures with inline Approve, Deny, and Answer actions — plus a fuzzy `Cmd+K` launcher (`>` commands, switch model, run routine, or jump to any Bot, Room, or message).
- **Rooms.** Multi-Bot group chats with Roundtable (sequential, cross-mentioning waves) and Panel (parallel) modes, inline approval/question cards, and file attachments.
- **Multi-machine & failover.** Pair multiple machines over T3 Linked Environments or Tailscale, run Bots and delegated work across machines, hand off threads natively, group cross-machine work with T3 Thread Groups, and fail over Bots between synced Threebot nodes.
- **Memory & search.** Per-Bot `MEMORY.md`, topic notes, deletion tombstones, and a shared memory file — with live snapshot budget warnings, optional automatic tidy routines, and a local read-only `memory_search` MCP tool.
- **Routines.** Natural-language schedules, quiet `(pass)` runs when nothing needs attention, per-routine progress notes, and inline editing of title, prompt, and schedule.
- **MCP servers & Skills.** Manage MCP servers with real logos and per-harness compatibility notes, inspect cross-harness Bot skills in Details › Skills, and export/import Bots as portable ZIP archives.
- **Instructions.** Tell each Bot how to work in your own words, in Details › Instructions. Threebot keeps them apart from what it writes itself, and the Bot reads them at the start of every session. You can give a Bot its role when you create it, and a Bot can pass one to a helper it creates.
- **Vault.** Encrypted logins Bots can collect via T3 secure requests and type into websites without reading the password.
- **Connected apps.** Connect apps with MCP servers in Settings → MCP servers: add any remote or local server, or pick a suggested one such as Tuyo, GitHub or Notion, then sign in with your own account. If you already run [Executor](https://executor.sh), you can also switch on its connected apps in Settings → Labs (experimental, off by default).
- **Independent Bots.** A Bot decides and acts on its own, then tells you what it did. It stops to ask only for what's yours to decide, like your money or your identity, and for anything on your Always Ask list. See [SECURITY.md](SECURITY.md).
- **Projects (Labs, off by default).** One live board for everything you are working on: projects, to-dos, your machines and what runs on each, repos, notes and links, split into areas like work and personal. Bots read and edit it with their own tools, every change appears on your screen as it happens, and every item has a link you can hand to a Bot. Switch it on in Settings → Labs.
- **A tidy T3 sidebar (Labs, off by default).** If you talk to your Bots in Threebot, their threads don't need to sit in T3 Code's active list. Switch on **Settle Bot threads in T3 Code** in Settings → Labs and Threebot settles each Bot thread, its subagents and its routines once they go quiet. A new message wakes a thread as usual, and it is settled again once it's quiet. Threads that are working, waiting on you, pinned, snoozed or watching a PR are left alone.
- **Avatars.** Live weather ball (storms, aurora, a moon when asleep), 22 objects from [Open Bot Avatar](https://github.com/DominikScholz/open-bot-avatar) by Dominik Scholz, Bot-drawn custom vector objects, or animated [Petdex](https://petdex.dev) pets (opt-in browser picker, stored locally with the Bot).

## How it works

The browser app talks only to a small Node gateway, and the gateway talks to T3 Code. Each Bot is a plain folder with its config, memory, standing instructions, and library, paired with a T3 project and thread. For Projects, Rooms, Routine History, and the Audit Log, the gateway uses Node's built-in SQLite (`node:sqlite`, WAL mode, zero native dependencies), streaming gateway state updates to open pages over Server-Sent Events and proxying T3 Code threads over WebSockets. See [docs/architecture.md](docs/architecture.md).

```sh
npm run check   # web tests, build, server tests, fixture and asset checks
```

## Status

Active open-source project with regular daily releases and contributors (currently `v0.1.40`, requires T3 Code 0.1.6 or later). T3's API still moves, so occasional adjustments follow T3 updates. See [ROADMAP.md](ROADMAP.md) for what's next and [CONTRIBUTING.md](CONTRIBUTING.md) to get involved — issues and pull requests are welcome.

## Credits

Threebot stands on [T3 Code](https://t3.codes) ([GitHub](https://github.com/pingdotgg/t3code)), made by T3 Tools Inc. and [its contributors](https://github.com/pingdotgg/t3code/graphs/contributors). The threads, subagents, scheduled tasks, browser, secure requests and MCP tools are all theirs. Thank you.

Connected apps use T3 Code's MCP servers, and optionally [Executor](https://executor.sh). The type is [Rubik](https://fonts.google.com/specimen/Rubik). The film's music is "House Vibes" by Alejandro Magaña from [Mixkit](https://mixkit.co), with sound effects from Pixabay, made with [HyperFrames](https://hyperframes.heygen.com). The full list, including every open source library, is in [NOTICE](NOTICE).

Threebot is an independent project, not affiliated with or endorsed by T3 Tools Inc. MIT licensed; see [LICENSE](LICENSE).
