// The one quiet "Share anonymous usage stats?" question for installs that didn't answer it in the first-run
// wizard. The gateway keeps the answer (telemetry `asked`); this browser keeps it too, so a failed save still
// never asks twice here.
export const STATS_ASKED_KEY = "bot.statsReminder.asked";

export function statsAskedHere(): boolean {
  try { return localStorage.getItem(STATS_ASKED_KEY) === "1"; } catch { return false; }
}

export function rememberStatsAskedHere() {
  try { localStorage.setItem(STATS_ASKED_KEY, "1"); } catch { /* Storage may be unavailable; the gateway keeps it. */ }
}
