// Settings → General → Privacy, and the one quiet question that asks for them. Off until the user says yes.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { X } from "lucide-react";
import { api, type TelemetryStatus } from "../lib/api";
import { rememberStatsAskedHere } from "../lib/statsReminder";
import { toast } from "../store";
import { Group, Row } from "./SettingsParts";
import { Modal, Pill, Spinner, Switch } from "./ui";

export const PRIVACY_URL = "https://github.com/swk-tools/threebot/blob/main/PRIVACY.md";
const SUMMARY = "Once a day, a random install ID, the Threebot, T3 Code and Node versions, your OS, how many Bots and routines you have (in ranges), which features are on, and how many tokens your Bots used per model. Never messages, names, titles, files, Vault items, apps, emails or addresses.";

function blockedText(blockedBy: TelemetryStatus["blockedBy"]) {
  return blockedBy === "DO_NOT_TRACK" ? "Off because DO_NOT_TRACK is set on the computer running Threebot." : "Off because THREEBOT_TELEMETRY=0 is set on the computer running Threebot.";
}

/** The exact JSON of the next ping, gathered on request. */
export function NextPing() {
  const [state, setState] = useState<{ kind: "loading" } | { kind: "ready"; json: string } | { kind: "error" }>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    api.telemetryPreview().then((value) => { if (live) setState({ kind: "ready", json: JSON.stringify(value, null, 2) }); }).catch(() => { if (live) setState({ kind: "error" }); });
    return () => { live = false; };
  }, []);
  if (state.kind === "loading") return <div role="status" className="grid h-20 place-items-center"><Spinner /></div>;
  if (state.kind === "error") return <p role="alert" className="text-[12.5px] text-danger">Couldn't build the preview.</p>;
  return <pre aria-label="Next usage stats ping" className="scroll-thin max-h-72 overflow-auto rounded-xl border border-line bg-app p-3 font-mono text-[11.5px] leading-[1.5]">{state.json}</pre>;
}

export function UsageStatsPane({ title }: { title?: string }) {
  const [status, setStatus] = useState<TelemetryStatus | null>(null);
  const [error, setError] = useState(false);
  const [showing, setShowing] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.telemetry().then(setStatus, () => setError(true)); }, []);
  const act = async (change: () => Promise<TelemetryStatus>) => {
    setBusy(true);
    try { setStatus(await change()); setShowing(false); } catch (e) { toast(e instanceof Error ? e.message : "Couldn't save"); } finally { setBusy(false); }
  };
  if (error) return <p role="alert" className="text-[13px] text-danger">Couldn't load usage stats settings.</p>;
  if (!status) return <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  const lastSent = status.lastSentAt ? new Date(status.lastSentAt).toLocaleString() : "Never";
  return <>
    <Group title={title}>
      <Row title="Share anonymous usage stats" desc={status.blockedBy ? blockedText(status.blockedBy) : SUMMARY}>
        <Switch checked={status.enabled} onChange={(on) => { if (!busy && !status.blockedBy) void act(() => api.setTelemetry(on)); }} label="Share anonymous usage stats" />
      </Row>
      <Row title="Last sent" desc={status.enabled && !status.endpoint ? "This version has no collector set up yet, so nothing is sent." : status.lastError && status.enabled ? `Last try didn't go through. It tries again tomorrow.` : undefined}><span className="text-[13px] text-muted">{lastSent}</span></Row>
      <Row title="Install ID" desc={<span className="font-mono">{status.installId}</span>}>
        <Pill variant="soft" disabled={busy} onClick={() => void act(api.resetTelemetryId)}>Reset</Pill>
      </Row>
      <Row title="Next ping">{!showing && <Pill variant="soft" onClick={() => setShowing(true)}>See what's sent</Pill>}</Row>
      {showing && <div className="p-4"><NextPing /></div>}
    </Group>
    <p className="-mt-4 mb-6 pl-3.5 pt-2 text-[12.5px] text-muted">Anonymous stats help decide what to build and which versions still need support. They're off unless you turn them on. <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">What's collected</a></p>
  </>;
}

/**
 * The one quiet stats question for installs that didn't answer it in the first-run wizard (updates from a
 * version without stats, or a wizard left early): a small card at the foot of the Bot list, never a modal
 * on launch. Share, No thanks and × all answer it for good; SidebarReminders decides when it shows.
 */
export function StatsReminder({ large = false, onDone }: { large?: boolean; onDone: () => void }) {
  const [details, setDetails] = useState(false);
  const [showing, setShowing] = useState(false);
  const answer = (share: boolean) => {
    rememberStatsAskedHere();
    onDone();
    void api.setTelemetry(share).catch(() => { /* This browser remembers the answer; Settings → General → Privacy can still change it. */ });
  };
  return <>
    <div className={clsx("stats-reminder mb-2 flex shrink-0 items-center gap-1 rounded-xl border border-line bg-elevated/60 py-1.5 ps-3 pe-1", large ? "mx-4" : "mx-2")} role="note" aria-label="Share anonymous usage stats">
      <p className="min-w-0 flex-1 truncate text-[12.5px] text-muted">Share usage stats?</p>
      <button type="button" onClick={() => setDetails(true)} className="inline-flex h-7 shrink-0 items-center rounded-full px-2 text-[12.5px] text-muted hover:bg-hover hover:text-fg">Details</button>
      <button type="button" data-stats-share onClick={() => answer(true)} className="inline-flex h-7 shrink-0 items-center rounded-full bg-pill-soft px-2.5 text-[12.5px] font-medium text-fg hover:bg-active">Share</button>
      <button type="button" onClick={() => answer(false)} aria-label="No thanks" title="No thanks"
        className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
        <X size={14} aria-hidden="true" />
      </button>
    </div>
    {details && <Modal onClose={() => setDetails(false)} title="Share anonymous usage stats?" className="w-[min(520px,94vw)]">
      <div className="px-5 pb-5">
        <p className="text-[13.5px] text-muted">{SUMMARY}</p>
        <p className="mt-2 text-[13px] text-muted">You can change this any time in Settings → General → Privacy. <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Privacy details</a></p>
        <div className="mt-4">{showing ? <NextPing /> : <button type="button" className="text-[13px] text-muted underline underline-offset-2 hover:text-fg" onClick={() => setShowing(true)}>See what's sent</button>}</div>
        <div className="mt-5 flex justify-end gap-2">
          <Pill variant="soft" onClick={() => answer(false)}>No thanks</Pill>
          <Pill onClick={() => answer(true)}>Share</Pill>
        </div>
      </div>
    </Modal>}
  </>;
}
