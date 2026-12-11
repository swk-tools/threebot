# Hermes gateway client: protocol and card parity

Threebot can act as a UI client for existing `hermes gateway` instances (NousResearch/hermes-agent).
You can connect one or more of them, with or without T3 Code. This page records which Hermes wire
protocol Threebot speaks and how each Hermes event, prompt and button shows up in Threebot. It also
lists what isn't covered yet.

Citations are `file:line` in `NousResearch/hermes-agent` as audited on 2026-12-11.

## Transport

A running `hermes gateway` exposes two listeners a client can use:

| Listener | Default | Protocol | Auth | Threebot |
|---|---|---|---|---|
| **B. API server** (`api_server` platform) | `127.0.0.1:8642` | HTTP + SSE: `/v1/runs`, `/api/sessions`, `/api/jobs`, `/health`, `/p/<profile>/…` | `Authorization: Bearer <API_SERVER_KEY>`, 16+ characters, required even on loopback (`gateway/platforms/api_server.py:1411-1429,3836-3865`) | **Used** |
| A. Gateway webapp | `:9120` `/api/ws` | WebSocket JSON-RPC, subprotocol `hermes-gateway-v1` | Single-use ticket minted with the dashboard session token | Follow-up (see [Not yet](#not-yet)) |

**Why Listener B.** It needs only the key a NAS owner already set (`API_SERVER_KEY` in `~/.hermes/.env`).
It's plain HTTP that Node can proxy without a browser Origin, so CORS doesn't apply
(`api_server.py:628-630`). It also multiplexes profiles under `/p/<profile>/`, each with its own
key (`api_server.py:1387-1425`). The browser never talks to Hermes: Threebot's gateway holds the key
and sends the browser normalized events (`shared/hermes.mts`).

## Connecting

| What | How | Where |
|---|---|---|
| Add by hand | URL and API key in **Settings → Hermes**, or from the first-run screen when T3 Code isn't installed. A remote profile is written into the address, as `http://nas:8642/p/work`, with that profile's key | `server/hermes/connections.mts` |
| Test | `GET /health` (open), then `GET /health/detailed` (checks the key: 401 shows as *Wrong key*), then `GET /v1/models` | `manager.probeTarget` |
| Auto-discovery (read-only) | Reads only `~/.hermes/gateway_state.json` (pid, `platforms.api_server.metrics.{host,port}`, `served_profiles`) and `.env` (`API_SERVER_KEY`, `API_SERVER_HOST`/`PORT`), for the main home and each `~/.hermes/profiles/<name>/`. **Never opens `state.db` and never starts Hermes.** A multiplexed profile goes through the running gateway's `/p/<name>/` with that profile's own key | `server/hermes/discovery.mts` |
| Secrets | Keys live in `<data>/.botapp/hermes/tokens.json` (mode 600) and are never sent back. They're added to the gateway's secret masker and scrubbed from every string sent to a browser, a push or a log | `connections.mts`, `manager.mask` |
| Status | A probe every 10s: `online` / `offline` / `unauthorized` / `disabled`. *Working* comes from `active_agents` and live runs; *needs you* from pending prompts | `manager.probe` |

## Endpoint map

| Threebot action | Hermes call (Listener B) |
|---|---|
| List conversations | `GET /api/sessions?limit=50`; hidden and archived sessions are left out |
| Open a transcript | `GET /api/sessions/{id}/messages?limit=200&order=latest&tool_preview_chars=400`, plus any run still streaming |
| New chat / **Start over** | `POST /api/sessions {"title", "source":"api_server"}` |
| Send | `POST /v1/runs {"input", "session_id"}` with `Idempotency-Key`, which returns 202 `{run_id}` |
| Follow a turn | `GET /v1/runs/{id}/events` (SSE: `id: <seq>`, with the event name in `data.event`). It resumes with `Last-Event-ID`, and replays are de-duplicated by `seq`. When the stream ends without a terminal event, Threebot checks `GET /v1/runs/{id}` |
| Stop | `POST /v1/runs/{id}/stop` |
| Approve | `POST /v1/runs/{id}/approval {"request_id": prompt_id, "execution_generation", "choice"}`, with exactly these keys (`api_server_runs.py`, §4.1) |
| Answer a question | `POST /v1/runs/{id}/clarify {"request_id", "execution_generation", "answer"}` (`""` means skip) |
| Model picker | `GET /v1/models`; switch with `POST /api/sessions/{id}/model {"model"}` |
| Cron | Polls `GET /api/jobs?include_disabled=true`. A change in `last_run_at`/`last_status` adds a row and sends a push |

## Event → UI parity matrix

Each run event becomes a `HermesItem` in `server/hermes/translate.mts`, and
`web/src/hermes/HermesCards.tsx` renders it. Rendering is the same at 1440×900 and 390×844.

| Hermes event / prompt | Fields used | Threebot UI | Buttons / round-trip |
|---|---|---|---|
| `message.delta` | `delta` | Assistant bubble that streams in (Markdown) | — |
| `message.interim` (not `already_streamed`) | `text` | Assistant bubble for mid-turn commentary | — |
| `reasoning.available` / `reasoning.delta` | `text` | Collapsed **Thinking** row | Expand/collapse (local) |
| `tool.started` → `tool.completed` / `tool.failed` | `tool`, `preview`, `tool_call_id`, `error` | Tool line with running → done/failed state and output preview | — |
| `subagent.start` / `progress` / `complete` | `subagent_id`, `goal`, `text`, `status`, `summary` | Subagent card (running → done/failed, with summary) | — |

> **Subagents today.** The card is ready, but at upstream `7847a8e` the `/v1/runs` authority path forwards only text and tool lifecycle events (`api_server_runs.py`, `session_api_turn.py`), so live delegations show as tool lines until the gateway forwards `subagent.*` there.
| `approval.request` | `prompt_id`, `execution_generation`, `command`, `description`, `choices` | **Approval card**: the command, the reason, and buttons for each offered choice | **Allow once** / **Allow this session** / **Always allow** / **Deny** → `/approval`. Only offered choices are shown; others are refused with 400 |
| `approval.settled` | `prompt_id` | The card turns *Answered* (ours) or *Expired* (timed out or answered elsewhere). Approvals fail closed after `approvals.timeout`, 300s by default (`approval/gateway_wait.py:78-135`) | — |
| `clarify.request` | `prompt_id`, `execution_generation`, `question`, `choices`, `multi_select` | **Question card**: numbered options and **Something else…** free text | Option or text → `/clarify`. Times out after 90s |
| `clarify.settled` | `prompt_id` | The card settles | — |
| `run.queued` | `message` | Info notice | — |
| `replay.truncated` | — | Warning notice: earlier progress is gone | — |
| `run.completed` | `output`, `usage` | Final reply, a **tokens** line, and a push *"<bot> replied"* with a reply preview | — |
| `run.failed` | `error` / `turn_exit_reason` | Error row and the composer comes back | — |
| `run.cancelled` / `run.interrupted` | — | Running tools stop and pending cards turn *Cancelled* | — |
| Cron job finished (`/api/jobs`) | `name`, `last_status`, `last_error` | Row in the bot's **Cron** conversation, plus a push | — |
| **Anything else** | the whole event, masked and trimmed to 600 characters | **Fallback card** with the event type and a summary. Nothing is dropped silently, matching PR #247 | If the name ends in `.request`/`.prompt` and has a `prompt_id`, it **waits**: it counts in Needs You, says to answer in Hermes, and has **Dismiss**. A later `*.settled`/`resolved`/`cancelled`/`expired` with the same id settles it |
| Silent events | `run.started`, `run.steered`, `message.started`, `*.responded`, `heartbeat` | Nothing to show | — |

### Threebot surfaces

| Surface | Hermes behavior |
|---|---|
| Sidebar | Each connection is a Bot under **Hermes**, with its avatar color, live *working* dots, a *needs you* dot, its link state and the last preview |
| Needs You | A **Needs you · N** row above the Hermes bots that opens the first conversation waiting on you |
| Push (PWA) | *"<bot> needs you"* when a prompt arrives, the reply preview when a turn finishes, and cron finished/failed. Opening one goes to `/?hermes=<bot>&session=<id>` |
| Chat header | Conversation picker, model picker (when `/v1/models` answers), and a ⋯ menu with **New chat** and **Start over** |
| Settings → Hermes | Add, test, edit (name, URL, key; leaving the key blank keeps it), turn on/off and remove connections, plus *Found on this computer* |
| No T3 Code | The gateway boots in setup mode (`needsT3Setup`). Once a Hermes connection exists, the T3 setup screen and wizard stay closed and the T3-only **Machines** pane is hidden. With both, T3 and Hermes Bots share the sidebar (hybrid mode) |

## Not yet

These features exist only on Listener A (`/api/ws`, `hermes-gateway-v1`). Until Threebot speaks
that protocol, they're unavailable or fall back as noted.

| Hermes feature | Listener A API | Today in Threebot |
|---|---|---|
| `/compress`, branch, rewind | `session.mutate` | **Compress** is hidden: the server answers 501. **Start over** works as a new conversation |
| `secret` / `sudo` prompts | server→client requests (`contracts/server_requests.py:248-265`) | Listener B never sends them, because the agent gets a "no interactive prompt" result. The `secret` card type is built and ready for when Listener A is added |
| Multi-select clarify | `clarify.request.multi_select` | Shown as single choice plus free text; a JSON array typed as free text is passed through as-is |
| Live progress of turns started elsewhere (Telegram, CLI) | `sessions.changed`, `session.info` | The status dot comes from `active_agents`. Transcripts update when reopened |
| **Rooms between Hermeses** | `groups.*` (hosted rooms + RoomLink), `bot_relay.*`, or Bot Chat DMs (`api_server_bot_chat.py`) | Not wired. The planned path: a Threebot Room relays turns between Hermes Bots by posting into each one's canonical `"Bot Chat"` session (`GET /api/sessions?title=Bot+Chat&include_hidden=true`, then `POST /v1/runs` with `author: {is_bot: true}`), which works on Listener B |
| Memory, skills, Vault and Library for Hermes Bots | `/v1/skills` (B, read-only); memory on A only | Not shown yet |
| `tool.progress`, `todo.updated`, `status.update`, `notification.show` | A only | Listener B doesn't send them. If one shows up, it gets the fallback card |

## Tests

- `server/hermes.test.mts` runs against a mock `hermes gateway` API server (`server/hermes/mock-gateway.mts`). It covers:
  - Translation and replay dedupe.
  - The token file mode, and that tokens are never listed.
  - Discovery: it never touches `state.db`, uses a profile's own key under `/p/<name>/`, and sends no Origin.
  - Several gateways, a wrong key, an outage and recovery.
  - Streaming deltas, then the stored transcript.
  - Approval round-trip with the exact keys, an invalid choice, a stale answer, and deny.
  - Clarify round-trip, and Stop while waiting.
  - Unknown fallback, dismiss, and subagent.
  - A dropped stream resuming with `Last-Event-ID`.
  - A failed run, cron rows and pushes, the model switch, Start over, and Compress returning 501.
  - Secret masking everywhere, and the real gateway booting with no T3 Code.
- `web/tests/hermes-cards.test.mts` renders every row type in the real React tree at phone width, clicks each button and checks the body it posts.
- `server/i18n.test.mts` checks that every Hermes string exists in all 8 locales with matching placeholders.
- `scripts/hermes-mock.mts` starts the mock with a fixed key for trying the UI by hand.
