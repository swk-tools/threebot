# Routines

Automate recurring Bot work on top of T3 Code's scheduler — with natural-language schedules, quiet `(pass)` runs, Fallback Model Chains, Zero-Token Gate Scripts, persistent progress notes, and inline editing.

## How Routines Work

Every Threebot routine is a real **T3 Code scheduled task**. A routine can run in one of three places:

- **In the Bot's main chat:** Posts directly in the main conversation and uses the Bot's normal notification settings.
- **In its own dedicated conversation (`freshSession`):** Runs in a separate T3 thread so routine noise never clutters your main chat; the main chat shows a single concise report line (`Completed`, `Passed quietly`, `Failed`, `Needs attention`, or `Running…`) with an **Open** button.
- **In a fresh thread per run (`new_thread`):** Starts a brand-new thread each execution while still reporting back to the owning Bot.

## Natural-Language Schedules

Ask any Bot in chat — for example:

- *"Check my GitHub notifications every weekday at 8:30am and summarize anything blocking a release."*
- *"Every 2 hours during business hours, scan the support queue and alert me only if a P0 ticket arrives."*
- *"Every Sunday night at 9pm, tidy your memory notes."*

The Bot creates the task via `schedule_task` using your timezone from **Settings → Timezone** (defaulting to the server's local timezone). You can also create and manage routines directly in **Bot Details → Routines**.

## Quiet `(pass)` Runs

When a routine runs outside the Bot's main chat and finds nothing worth interrupting you about, it finishes with `(pass)` alone or at the end of its last line:

```text
Nothing new in the inbox since 08:00. (pass)
```

- Threebot records the run as **Passed quietly** (`passed` in routine history).
- **No push notification** and **no in-app alert** are raised.
- Checklist or status lines that merely contain the word — such as `- lint (pass)` — are **not** treated as silent passes, so real status reports always come through normally.

## Fallback Model Chains

Long-running schedules shouldn't break just because one provider hits a rate limit, quota cap, or outage.

- Configure a **Fallback Model Chain** per routine in **Bot Details → Routines** with up to **6 models** across up to **3 provider families** (for example: Claude → Codex → Gemini via Antigravity → local Ollama).
- When a run fails due to a transient provider error, rate limit, or usage cap, the runner advances down the chain to the next available model and records which model executed the run.
- **Consecutive failure recovery:** If a routine accumulates three or more consecutive observed failures (`consecutiveObservedFailures`), **Bot Details → Routines** surfaces a recovery card showing the latest error with quick actions: **Try another model** (updates the model without triggering an immediate run), **View history**, **Open conversation**, and **Run now**.

## Zero-Token Gate Scripts (`T3_GATE_STATE_FILE`)

A **Zero-Token Gate Script** runs a fast local command *before* waking up an AI model. If nothing has changed, the run exits early and spends **zero tokens**.

### How the Gate Contract Works

1. Threebot/T3 executes your gate command on the schedule tick with a persistent per-routine state path exported in **`T3_GATE_STATE_FILE`**.
2. **Proceed (wake the Bot):** Exit `0` when work needs to happen. Anything printed to `stdout` is passed to the routine as fresh context so the Bot does not have to re-run the same check.
3. **Skip (zero tokens):** Exit non-zero (quiet skip) when there is nothing new. No model session is started and no tokens are consumed.

### Example: Stateful RSS / API Change Gate

```sh
#!/bin/sh
set -eu

STATE_FILE="${T3_GATE_STATE_FILE:?T3_GATE_STATE_FILE is required}"
PREV_ETAG=""
[ -f "$STATE_FILE" ] && PREV_ETAG="$(cat "$STATE_FILE")"

HEADERS="$(curl -fsSI https://api.github.com/repos/swk-tools/threebot/releases/latest)"
NEW_ETAG="$(printf '%s\n' "$HEADERS" | awk -F': ' 'tolower($1)=="etag" {gsub(/\r/,"",$2); print $2}')"

if [ -n "$NEW_ETAG" ] && [ "$NEW_ETAG" = "$PREV_ETAG" ]; then
  # Nothing changed — skip the LLM run completely (zero tokens).
  exit 1
fi

printf '%s\n' "$NEW_ETAG" > "$STATE_FILE"
printf 'New release detected (ETag %s). Fetch release notes and summarize changes.\n' "$NEW_ETAG"
exit 0
```

Keep gate scripts fast, read-only toward external systems, and secret-free (read API tokens via Vault or environment configuration, never hardcode credentials in the script).

## Progress Notes

Because routines commonly start in fresh sessions (`freshSession`), multi-part workflows keep one compact progress note per routine in the Bot's folder (`.bot/routines/<safe-id>.md`):

- **Bot tools (`bot` MCP server):**
  - `routine_progress_read` — read the current checkpoint at the start of a run.
  - `routine_progress_save` — replace the entire note with the updated position (passing `""` clears it).
- **Guardrails:** Capped at **8 KB** (~2,000 tokens), stripped/rejected if it contains control characters or secrets (passwords, keys, tokens belong in the Vault), and strictly scoped to the owning Bot's folder.
- **Best practice:** Store a cursor/position (*"Triaged issues up to #264; #261 waiting on CI"*), not a full history log — every run's report already stays in chat and routine history.
- **Inspect & clear in the UI:** View or clear a routine's progress note directly in **Bot Details → Routines** (backed by `GET` and `DELETE /api/bots/<slug>/routines/<id>/progress`, with optimistic conflict protection if a run just updated it).

## Inline Editing, Alerts & Run History

- **Inline editing:** In **Bot Details → Routines**, edit a routine's **title**, **instruction prompt**, **schedule**, **model / fallback chain**, and **gate script** in place without deleting and recreating the task.
- **Per-routine alerts:** Own-thread and new-thread routines start with **Finished**, **Failed**, and **Waiting** push alerts turned off by default so enabling routines never causes alert fatigue. Toggle each alert level per routine (`PUT /api/routine-alerts/<taskId>`).
- **Run history:** Threebot keeps up to **200 recent observations** per routine in `threebot.db` (`GET /api/routine-history`), linking directly to the exact run's thread and assistant reply.
- **Manual trigger:** Click **Run now** to test a routine immediately without altering its schedule.
