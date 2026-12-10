# Threebot roadmap

Threebot turns T3 Code threads into personal Bots that live on your own machines and run on your own subscriptions. This page says where it's heading, so you can pick work that fits. It's a direction, not a promise of dates.

## Principles

- **Bots are threads, not roles.** New features build on T3 Code's primitives (threads, routines, projects, environments) instead of duplicating them.
- **Self-hosted first.** Your Bots, files, memory and Vault stay on your machines. Anything that reaches a third-party service is opt-in and listed in [PRIVACY.md](PRIVACY.md).
- **Small changes, with a test.** See [CONTRIBUTING.md](CONTRIBUTING.md).

## Recently shipped in `v0.1.41`

- **Standalone headless T3 Code setup & 5-step First-Run Wizard:** auto-installs T3 Code if missing, signs into AI providers directly in-browser via T3's `provider.install.*` / `provider.auth.*` RPCs (`+ Add provider` in Model Picker), and falls back cleanly on headless VPS/containers.
- **Unified Curated Catalog & Bot Templates v2:** public [`swk-tools/threebot-catalog`](https://github.com/swk-tools/threebot-catalog) with offline fallback, Official Verified HTTP OAuth & reviewed Community stdio MCP store, T3 Labs MCP Gateway toggle, 14 shareable `threebot-template-v2` starter Bots, and OpenClaw / Kinbot / agent-session importers.
- **T3-parity Visualizations & Usage Dashboard:** live interactive inline `html_render` with active-theme bridge and WCAG 3:1 contrast, 50–200% reflow zoom, standalone `.html`/PNG export, Mermaid & Markdown table PNG exports, sandboxed code previews, pre-send Image Annotator, and a Grok-Bot–style weekly Usage Dashboard (`By source` / `By Bot` / `By lab`).
- **Deep Themes & Customizability:** Open VSX theme browser, VS Code JSONC + Shiki import, 100 KB sanitized Custom CSS, wallpapers, typography/density, per-Bot accent tinting, and Match T3 Code theme.
- **Flicker-free streaming, Trust Primitives & Routine power-ups:** streaming Markdown stabilizer, interactive grouped tool rows, collapsed 1-line Request Receipts with verified `"Threebot request"` seal, Context Meter + `/compact`, Native Read Aloud TTS + custom STT, Routine Fallback Model Chains, Zero-Token Gate Scripts, and full feature-detected T3 RPC pack (Guest Shares, Workflows, Speech Tuning, Thread Tags, Snooze, History Prefetch, Host Resources).
- **Security hardening & Memory Taint Guard:** prefix-only strict CSP sandboxes, streaming secret masking with 10s reveal, gateway-owned signed Bot policies, `<!-- yours -->` owner memory locks + external-taint review queue, login backoff, and phone OAuth PKCE proxy.
- **8 built-in languages, always-current local docs (`threebot_docs` MCP) & Nightly channel:** English, Spanish, Brazilian Portuguese, French, German, Japanese, Simplified Chinese, and Korean; offline `/api/docs` + synced docs site; opt-in Stable/Nightly dual-channel updates with automatic rollback.

## Next / in progress

- **Canonical `.bot/skills/` cross-harness sync** ([#265](https://github.com/swk-tools/threebot/pull/265)): project Bot skills cleanly across Claude, Codex, Gemini, and other harnesses from a single canonical folder.
- **Multi-machine, phase 2:** a Bot can live on any of your machines, not only the one running Threebot, and one Threebot spans all of them instead of a separate install per machine.
- **Make a Bot from a project on another machine:** the remote half of "make a Bot from an existing project".
- **Custom animated avatar uploads:** upload custom GIF/WebP Bot avatars directly in Bot details alongside weather balls, Open Bot Avatar, Bot-drawn vectors, and Petdex.

## Later / exploring

- **A sandboxed desktop per Bot** ([#37](https://github.com/swk-tools/threebot/issues/37)): watch a Bot work, or take control, on this machine or a linked one.
- **1Password as an optional Vault source:** read logins from a dedicated 1Password vault through a service account.

## Not planned

- **A hosted cloud version.** Threebot runs where your T3 Code runs.
- **Features that duplicate T3 Code itself.** Those belong upstream in [pingdotgg/t3code](https://github.com/pingdotgg/t3code).

## Help wanted

Issues labelled [`help wanted`](https://github.com/swk-tools/threebot/labels/help%20wanted) and [`good first issue`](https://github.com/swk-tools/threebot/labels/good%20first%20issue) are open for anyone. For something bigger, open an issue with a short proposal first, like #174 did, and you'll get a yes or no before you build it.

## How changes ship

PRs that are ready for review are reviewed, tested and merged continuously. Stable releases bundle tested changes with notes that credit everyone who contributed, and opt-in Nightly builds are available from **Settings → Updates**. Security fixes ship right away.
