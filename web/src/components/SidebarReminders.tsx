import { useEffect, useState } from "react";
import { useApp } from "../store";
import { api } from "../lib/api";
import { hasCompletedReply } from "../lib/starReminder";
import { rememberStatsAskedHere, statsAskedHere } from "../lib/statsReminder";
import { StarReminder } from "./StarReminder";
import { StatsReminder } from "./UsageStats";

/**
 * The quiet cards at the foot of the Bot list, one at a time: the usage stats question when it was never
 * answered, otherwise the GitHub star. Both wait for a Bot's first real reply. Once the stats card was
 * answered, neither shows again this session, so the two never follow each other.
 */
export function SidebarReminders({ large = false, suppressed = false }: { large?: boolean; suppressed?: boolean }) {
  const used = useApp((s) => hasCompletedReply(s.bots, s.threads, s.previews));
  const [stats, setStats] = useState<"unknown" | "due" | "answered" | "not-due">(() => statsAskedHere() ? "not-due" : "unknown");
  useEffect(() => {
    if (!used || suppressed || stats !== "unknown") return;
    // The first-run wizard may have answered it since this mounted.
    if (statsAskedHere()) { setStats("not-due"); return; }
    let live = true;
    api.telemetry().then((status) => {
      if (!live) return;
      if (status.asked) rememberStatsAskedHere();
      setStats(!status.asked && !status.blockedBy ? "due" : "not-due");
    }).catch(() => { if (live) setStats("not-due"); /* Ask another time. */ });
    return () => { live = false; };
  }, [used, suppressed, stats]);
  if (suppressed || stats === "answered") return null;
  if (stats === "due") return <StatsReminder large={large} onDone={() => setStats("answered")} />;
  // Still asking the gateway: show nothing rather than a star card the stats card would replace.
  if (stats === "unknown" && used) return null;
  return <StarReminder large={large} />;
}
