// Settings → Machines: every machine T3 links or Tailscale discovers, zero-code direct pairing
// via T3's peerLinks.pairClient, where Bots do coding work, and Threebot peer-node sync/failover.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Laptop, RefreshCw, Server, Sparkles } from "lucide-react";
import { api } from "../lib/api";
import type { CodingMachine, CodingWork, Machine } from "../lib/types";
import { Group, Row, Select } from "./SettingsParts";
import { Pill, Spinner } from "./ui";
import { MACHINE_STATUS, machineDot } from "./MachineBadge";
import { HostResourcesBadge } from "./HostResourcesBadge";
import { loadMachines, refreshBots, toast, useApp } from "../store";

export const LOCAL: CodingMachine = { environmentId: "local", label: "This machine" };

function ago(at: string | null) {
  if (!at) return "Never";
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return "Never";
  if (minutes < 2) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return new Date(at).toLocaleDateString();
}

const ROUTE: Record<Machine["route"], string> = {
  local: "Threebot runs here",
  direct: "Direct: live threads, files, MCP & handoffs",
  linked: "Through T3's link: read and message threads",
  none: "Not linked yet (link in T3 Code or pair directly)",
};

/** A machine select for "Where coding work runs": this machine, or one T3 links. */
export function MachineSelect({ label, value, onChange, machines, allowEmpty, inSettings }: {
  label: string; value: CodingMachine | null; onChange: (machine: CodingMachine | null) => void; machines: Machine[]; allowEmpty?: string; inSettings?: boolean;
}) {
  const options: CodingMachine[] = [LOCAL, ...machines.filter((m) => !m.local).map((m) => ({ environmentId: m.environmentId, label: m.label }))];
  // A saved machine T3 no longer lists stays selectable, so the setting isn't lost without a word.
  if (value && !options.some((o) => o.environmentId === value.environmentId)) options.push({ ...value, label: `${value.label} (not linked)` });
  const change = (id: string) => onChange(options.find((option) => option.environmentId === id) ?? null);
  if (inSettings) {
    const pairs: (readonly [string, string])[] = options.map((option) => [option.environmentId, option.label]);
    if (allowEmpty !== undefined) pairs.unshift(["", allowEmpty]);
    return <Select label={label} className="max-w-48" value={value?.environmentId ?? ""} onChange={change} options={pairs} />;
  }
  return <select aria-label={label} value={value?.environmentId ?? ""} onChange={(event) => change(event.target.value)}
    className="h-8 max-w-48 rounded-lg border border-line bg-elevated px-2 text-[13px] outline-none">
    {allowEmpty !== undefined && <option value="">{allowEmpty}</option>}
    {options.map((option) => <option key={option.environmentId} value={option.environmentId}>{option.label}</option>)}
  </select>;
}

/** Preferred machine, and where work goes while it's away. `inherit` adds "use the default" (per Bot). */
export function CodingWorkRows({ value, onChange, machines, inherit, inSettings }: { value: CodingWork | null; onChange: (work: CodingWork | null) => void; machines: Machine[]; inherit?: string; inSettings?: boolean }) {
  const custom = !inherit || value !== null;
  const preferred = custom ? value?.preferred ?? LOCAL : null;
  return <>
    <Row title="Preferred machine" desc="Bots start coding work (repos, builds, tests) here when it's reachable.">
      <MachineSelect inSettings={inSettings} label="Preferred machine" value={preferred} machines={machines} allowEmpty={inherit}
        onChange={(machine) => onChange(machine ? { preferred: machine, fallback: machine.environmentId === LOCAL.environmentId ? null : value?.fallback ?? LOCAL } : null)} />
    </Row>
    {preferred && preferred.environmentId !== LOCAL.environmentId && <Row title="Otherwise" desc={`Where the work goes while ${preferred.label} is asleep or offline.`}>
      <MachineSelect inSettings={inSettings} label="Fallback machine" value={value?.fallback ?? LOCAL} machines={machines.filter((m) => m.environmentId !== preferred.environmentId)}
        onChange={(machine) => onChange({ preferred, fallback: machine ?? LOCAL })} />
    </Row>}
  </>;
}

function PairRow({ machine }: { machine: Machine }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const autoPair = async () => {
    setBusy(true);
    try { await api.autoPairMachine(machine.environmentId); toast(`Connected directly to ${machine.label}`); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't auto-connect"); setOpen(true); }
    finally { setBusy(false); }
  };
  const pair = async () => {
    setBusy(true);
    try { await api.pairMachine(machine.environmentId, code.trim()); setOpen(false); setCode(""); toast(`Paired with ${machine.label}`); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't pair"); }
    finally { setBusy(false); }
  };
  const unpair = async () => {
    setBusy(true);
    try { await api.unpairMachine(machine.environmentId); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't unpair"); }
    finally { setBusy(false); }
  };
  if (machine.paired) return <Pill variant="ghost" disabled={busy} onClick={() => void unpair()}>Unpair</Pill>;
  if (machine.route === "direct") return null;
  if (open) {
    return <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); void pair(); }}>
      <input aria-label={`Pairing code from ${machine.label}`} autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder="Pairing code" className="settings-input w-32" />
      <Pill type="submit" disabled={busy || !code.trim()}>{busy ? "Pairing…" : "Pair"}</Pill>
    </form>;
  }
  if (machine.canAutoPair) {
    return <div className="flex items-center gap-1.5">
      <Pill variant="soft" disabled={busy} onClick={() => void autoPair()} title="Connect directly using T3's peer link (no code needed)">
        <Sparkles size={13} /> {busy ? "Connecting…" : "Connect"}
      </Pill>
    </div>;
  }
  return <Pill variant="soft" disabled={machine.status !== "online"} onClick={() => setOpen(true)} title={machine.status === "online" ? "Show files and live threads from this machine" : "Pair while the machine is online"}>Pair</Pill>;
}

function MachineRow({ machine }: { machine: Machine }) {
  const Icon = machine.laptop ? Laptop : Server;
  const details = [
    machine.local ? "This machine" : machine.status === "online" ? "Seen just now" : `Last seen ${ago(machine.lastSeenAt).toLowerCase()}`,
    machine.t3Version ? `T3 Code ${machine.t3Version}` : "T3 version unknown",
    machine.threebotVersion ? `Threebot ${machine.threebotVersion}` : machine.local ? null : "No Threebot detected",
    machine.tailscaleHost ? "Tailscale" : null,
    machine.canHandoff ? "Handoff ready" : null,
  ].filter(Boolean).join(" · ");
  return <div className="machine-row flex items-start gap-3 px-5 py-3.5" data-machine={machine.environmentId} data-machine-status={machine.status}>
    <span className="mt-0.5 grid size-8 flex-none place-items-center rounded-[10px] border border-line text-muted"><Icon size={16} /></span>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-[14.5px]">
        <span className="font-medium">{machine.label}</span>
        <span className={clsx("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px]", machine.status === "online" ? "bg-success/15 text-success" : machine.status === "asleep" ? "bg-attention/15 text-attention" : "bg-danger/15 text-danger")}>
          <span aria-hidden="true" className={clsx("size-1.5 rounded-full", machineDot(machine.status))} />{MACHINE_STATUS[machine.status]}
        </span>
        {machine.local && <HostResourcesBadge />}
      </div>
      <div className="mt-0.5 text-[12.5px] text-muted">{details}</div>
      <div className="mt-0.5 text-[12px] text-muted">{ROUTE[machine.route]}</div>
    </div>
    {!machine.local && <PairRow machine={machine} />}
  </div>;
}

function ClusterSyncGroup({ machines }: { machines: Machine[] }) {
  const [cluster, setCluster] = useState<{ enabled: boolean; peers: Array<{ id: string; label: string; url: string; lastSyncedAt: string | null; lastError: string | null }> } | null>(null);
  const [joinCode, setJoinCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [joining, setJoining] = useState(false);
  const [peerUrl, setPeerUrl] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = () => void api.clusterStatus().then(setCluster).catch(() => {});
  useEffect(() => { reload(); }, []);

  const candidates = machines.filter((m) => !m.local && m.threebotUrl);
  useEffect(() => {
    if (!peerUrl && candidates[0]?.threebotUrl) setPeerUrl(candidates[0].threebotUrl);
  }, [candidates, peerUrl]);

  if (!cluster?.enabled) return null;

  const makeCode = async () => {
    setBusy(true);
    try { setJoinCode(await api.clusterCreateJoinCode()); }
    catch (e) { toast(e instanceof Error ? e.message : "Couldn't create join code"); }
    finally { setBusy(false); }
  };
  const submitJoin = async () => {
    setBusy(true);
    try {
      await api.clusterJoin(peerUrl.trim(), codeInput.trim());
      setJoining(false); setCodeInput("");
      toast("Joined Threebot failover cluster");
      reload();
      void refreshBots();
    } catch (e) { toast(e instanceof Error ? e.message : "Couldn't join node"); }
    finally { setBusy(false); }
  };
  const syncNow = async () => {
    setBusy(true);
    try {
      const { results } = await api.clusterSync();
      const ok = results.filter((r) => !r.error).length;
      toast(results.length ? `Synced with ${ok}/${results.length} node${results.length === 1 ? "" : "s"}` : "No peer nodes to sync yet");
      reload();
      void refreshBots();
    } catch (e) { toast(e instanceof Error ? e.message : "Sync failed"); }
    finally { setBusy(false); }
  };

  return <Group title="Threebot node sync & failover">
    <div className="px-5 py-3.5 text-[12.5px] text-muted">
      Sync Bot profiles, memory, context snapshots and encrypted Vault across your Threebot nodes so you can continue talking on another machine if one goes offline.
    </div>
    {cluster.peers.map((peer) => (
      <div key={peer.url} className="flex items-center gap-3 border-t border-line px-5 py-3 text-[13px]">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{peer.label}</div>
          <div className="truncate font-mono text-[11.5px] text-muted">{peer.url} · {peer.lastError ? peer.lastError : `Synced ${ago(peer.lastSyncedAt).toLowerCase()}`}</div>
        </div>
        <Pill variant="ghost" disabled={busy} onClick={() => void api.clusterRemovePeer(peer.url).then(reload)}>Remove</Pill>
      </div>
    ))}
    {joinCode && (
      <div className="border-t border-line px-5 py-3 text-[12.5px]">
        <div className="text-muted">Enter this one-time code on your other Threebot node (valid 10 min):</div>
        <div className="mt-1.5 select-all font-mono text-[14px] font-medium">{joinCode.code}</div>
      </div>
    )}
    {joining && (
      <form className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3" onSubmit={(e) => { e.preventDefault(); void submitJoin(); }}>
        <input aria-label="Peer Threebot HTTPS URL" value={peerUrl} onChange={(e) => setPeerUrl(e.target.value)} placeholder="https://truenas.ts.net:8443" className="settings-input min-w-48 flex-1" />
        <input aria-label="Join code" value={codeInput} onChange={(e) => setCodeInput(e.target.value)} placeholder="TB-XXXXXX-..." className="settings-input w-44 font-mono" />
        <Pill type="submit" disabled={busy || !peerUrl.trim() || !codeInput.trim()}>{busy ? "Joining…" : "Join"}</Pill>
        <Pill variant="ghost" type="button" onClick={() => setJoining(false)}>Cancel</Pill>
      </form>
    )}
    <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
      <Pill variant="soft" disabled={busy} onClick={() => void makeCode()}>Generate join code</Pill>
      <Pill variant="soft" disabled={busy} onClick={() => setJoining((v) => !v)}>Join another node</Pill>
      {cluster.peers.length > 0 && <Pill variant="ghost" disabled={busy} onClick={() => void syncNow()}><RefreshCw size={13} /> Sync now</Pill>}
    </div>
  </Group>;
}

export function MachinesPane({ save }: { save: (patch: { codingWork: CodingWork | null }) => Promise<boolean> }) {
  const machines = useApp((s) => s.machines);
  const settings = useApp((s) => s.settings);
  const [state, setState] = useState<{ loading: boolean; linksSupported: boolean }>({ loading: true, linksSupported: true });
  useEffect(() => { void loadMachines(true).then((result) => setState({ loading: false, linksSupported: result?.linksSupported ?? false })); }, []);
  const list = machines ?? [];
  return <>
    <p className="mb-4 text-[13px] text-muted">The computers your T3 Code links or Tailscale discovers. Threads and Bots can run on or move between any connected machine.</p>
    {!state.loading && !state.linksSupported && <div role="note" className="mb-4 rounded-xl bg-active p-3.5 text-[13px] text-muted">This T3 Code doesn't share its linked machines (it needs T3 Code 0.1.9 or later). Machines in T3_ENVIRONMENTS_FILE still work.</div>}
    <Group title="Machines">
      {machines === null ? <div role="status" className="grid h-20 place-items-center"><Spinner /></div> : list.map((machine) => <MachineRow key={machine.environmentId} machine={machine} />)}
      {machines !== null && list.length === 1 && <div className="px-5 py-3.5 text-[12.5px] text-muted">No other machines yet. Link one in T3 Code (Settings → Connections → Linked environments) and it shows up here.</div>}
    </Group>
    <Group title="Where coding work runs">
      <CodingWorkRows inSettings value={settings?.codingWork ?? null} machines={list} onChange={(codingWork) => void save({ codingWork })} />
    </Group>
    <ClusterSyncGroup machines={list} />
    <p className="text-[12.5px] text-muted">Each Bot can choose differently in its details. Full-access T3 links connect directly in one click; manual pairing codes from <code>t3 auth pairing create</code> still work too.</p>
  </>;
}
