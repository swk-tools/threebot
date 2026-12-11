// "Import from your existing agents": MCP servers your other agents use, their sessions (adopted as Bots
// with history intact), and OpenClaw / Hermes workspaces (Hermes: `~/.hermes` and each of its profiles).
// Everything is previewed first and imported only when picked. Tabs whose T3 feature is missing are left out.
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { useT } from "../i18n";
import {
  t3Extensions, useT3Features,
  type AgentMcpImportPlan, type AgentSession, type WorkspacePreview, type WorkspaceSource,
} from "../lib/t3Extensions";

type Tab = "mcp" | "sessions" | "openclaw" | "hermes";
const AGENTS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode" };
const agentName = (agent: string) => AGENTS[agent] ?? agent;
const PLACEHOLDERS: Record<WorkspaceSource, string> = { openclaw: "~/.openclaw/workspace", hermes: "~/.hermes" };
const SKIP_REASONS: Record<string, string> = { link: "a link (never followed)", outside: "outside the folder", "too-large": "too large", unsupported: "not a text file", limit: "over the import limit", unreadable: "unreadable" };

function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ value: T | null; error: string | null; loading: boolean }>({ value: null, error: null, loading: true });
  useEffect(() => {
    let live = true;
    setState({ value: null, error: null, loading: true });
    load().then((value) => { if (live) setState({ value, error: null, loading: false }); },
      (error: unknown) => { if (live) setState({ value: null, error: error instanceof Error ? error.message : "Couldn't load it.", loading: false }); });
    return () => { live = false; };
  }, deps);
  return state;
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex items-start gap-2 rounded-xl border border-line p-2.5 hover:bg-hover">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="min-w-0 flex-1">{children}</span>
    </label>
  );
}
const toggle = (list: string[], key: string, on: boolean) => on ? [...new Set([...list, key])] : list.filter((item) => item !== key);

function McpTab({ onDone }: { onDone: (message: string) => void }) {
  const { value, error, loading } = useLoad(() => t3Extensions.agentMcpServers(), []);
  const [picked, setPicked] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (loading) return <Spinner />;
  if (error) return <p className="text-[13px] text-danger" role="alert">{error}</p>;
  const servers: AgentMcpImportPlan[] = value?.servers ?? [];
  if (!servers.length) return <p className="text-[13px] text-muted">None of your agents has an MCP server T3 Code can bring over.</p>;
  const ready = picked.length > 0 && picked.every((key) => servers.find((plan) => plan.key === key)?.valuesToEnter.every((name) => values[key]?.[name]?.trim()));
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const result = await t3Extensions.importAgentMcpServers(picked.map((key) => ({ key, values: values[key] ?? {} })));
      if (result.supported === false || !Array.isArray(result.saved)) {
        setFailure("This T3 Code version doesn't support importing MCP servers yet.");
        return;
      }
      onDone(`Imported ${result.saved.join(", ")}.`);
    } catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {servers.map((plan) => (
        <Check key={plan.key} checked={picked.includes(plan.key)} onChange={(on) => setPicked(toggle(picked, plan.key, on))}>
          <span className="block text-[13.5px] font-medium">{plan.name}<span className="ms-2 text-[12px] font-normal text-muted">from {agentName(plan.agent)}</span></span>
          <span className="block truncate font-mono text-[11.5px] text-muted">{plan.transport === "stdio" ? [plan.command, ...(plan.args ?? [])].join(" ") : plan.url}</span>
          {plan.warnings.map((warning) => <span key={warning} className="mt-1 flex items-start gap-1 text-[12px] text-muted"><AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />{warning}</span>)}
          {picked.includes(plan.key) && plan.valuesToEnter.map((name) => (
            <input key={name} type="password" autoComplete="off" aria-label={`${name} for ${plan.name}`} placeholder={name} value={values[plan.key]?.[name] ?? ""}
              onChange={(event) => setValues({ ...values, [plan.key]: { ...values[plan.key], [name]: event.target.value } })}
              className="mt-1 w-full rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
          ))}
        </Check>
      ))}
      {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
      <div className="flex justify-end"><Pill disabled={!ready || busy} onClick={() => void run()}>{busy ? "Importing…" : "Import servers"}</Pill></div>
    </div>
  );
}

function SessionsTab({ onDone }: { onDone: (message: string) => void }) {
  const { value, error, loading } = useLoad(() => t3Extensions.agentSessions(), []);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (loading) return <p className="flex items-center gap-2 text-[13px] text-muted"><Spinner />Looking for sessions…</p>;
  if (error) return <p className="text-[13px] text-danger" role="alert">{error}</p>;
  const sessions: AgentSession[] = value?.sessions ?? [];
  if (!sessions.length) return <p className="text-[13px] text-muted">No Claude, Codex or OpenCode sessions found.</p>;
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const result = await t3Extensions.importAgentSessions(picked);
      if (result.supported === false || !Array.isArray(result.bots)) {
        setFailure("This T3 Code version doesn't support importing agent sessions yet.");
        return;
      }
      onDone(`Adopted ${result.bots.length} session${result.bots.length === 1 ? "" : "s"} as Bots.`);
    }
    catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {sessions.map((session) => (
        <Check key={session.id} checked={picked.includes(session.id)} onChange={(on) => setPicked(toggle(picked, session.id, on))}>
          <span className="block truncate text-[13.5px] font-medium">{session.title}</span>
          <span className="block truncate text-[12px] text-muted">{agentName(session.agent)} · {session.messageCount} messages{session.workspaceRoot ? ` · ${session.workspaceRoot}` : ""}</span>
        </Check>
      ))}
      {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
      <div className="flex justify-end"><Pill disabled={!picked.length || busy} onClick={() => void run()}>{busy ? "Importing…" : "Adopt as Bots"}</Pill></div>
    </div>
  );
}

function WorkspaceTab({ source, onDone }: { source: WorkspaceSource; onDone: (message: string) => void }) {
  const t = useT();
  const [root, setRoot] = useState("");
  const [asked, setAsked] = useState("");
  const { value, error, loading } = useLoad(() => t3Extensions.previewWorkspace(source, asked || undefined), [source, asked]);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const preview: WorkspacePreview | null = value?.preview ?? null;
  useEffect(() => setPicked(preview?.bots.map((bot) => bot.key) ?? []), [preview]);
  const run = async () => {
    setBusy(true); setFailure(null);
    try { const { imported } = await t3Extensions.importWorkspace(source, picked, asked || undefined); onDone(`Imported ${imported.map((bot) => bot.name).join(", ")}.`); }
    catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {source === "hermes" && <p className="text-[12.5px] text-muted">{t("apps.importHermesHint")}</p>}
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); setAsked(root.trim()); }}>
        <input aria-label="Folder" value={root} onChange={(event) => setRoot(event.target.value)} placeholder={PLACEHOLDERS[source]}
          className="min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
        <Pill variant="soft" type="submit">Look</Pill>
      </form>
      {loading ? <Spinner /> : error ? <p className="text-[13px] text-danger" role="alert">{error}</p> : preview && (
        <>
          {!preview.bots.length && <p className="text-[13px] text-muted">Nothing to import in {preview.root}.</p>}
          {preview.bots.map((bot) => (
            <Check key={bot.key} checked={picked.includes(bot.key)} onChange={(on) => setPicked(toggle(picked, bot.key, on))}>
              <span className="block text-[13.5px] font-medium">{bot.name}</span>
              <span className="block text-[12px] text-muted">{bot.instructions ? "Instructions" : "No instructions"} · {bot.memory.length} memory file{bot.memory.length === 1 ? "" : "s"} · {bot.skills.length} skill{bot.skills.length === 1 ? "" : "s"}</span>
              {bot.instructions && <span className="mt-1 line-clamp-3 block whitespace-pre-wrap text-[12px] text-muted">{bot.instructions.slice(0, 400)}</span>}
            </Check>
          ))}
          {preview.skipped.length > 0 && (
            <details className="text-[12px] text-muted"><summary>Skipped {preview.skipped.length}</summary>
              <ul>{preview.skipped.map((skip) => <li key={`${skip.path}-${skip.reason}`}>{skip.path}: {skip.reason === "secret" ? t("apps.importSkipSecret") : SKIP_REASONS[skip.reason] ?? skip.reason}</li>)}</ul>
            </details>
          )}
          {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
          {preview.bots.length > 0 && <div className="flex justify-end"><Pill disabled={!picked.length || busy} onClick={() => void run()}>{busy ? "Importing…" : "Import"}</Pill></div>}
        </>
      )}
    </div>
  );
}

export function ImportWorkspaceDialog({ onClose, initialTab }: { onClose: () => void; initialTab?: Tab }) {
  const { features } = useT3Features();
  const tabs: Array<{ id: Tab; label: string }> = [
    ...(features.agentMcpServers !== "unsupported" ? [{ id: "mcp" as const, label: "MCP servers" }] : []),
    ...(features.agentSessions !== "unsupported" ? [{ id: "sessions" as const, label: "Sessions" }] : []),
    { id: "openclaw", label: "OpenClaw" },
    { id: "hermes", label: "Hermes" },
  ];
  const [tab, setTab] = useState<Tab>(initialTab ?? tabs[0].id);
  const [done, setDone] = useState<string | null>(null);
  const current = tabs.some((item) => item.id === tab) ? tab : tabs[0].id;
  return (
    <Modal onClose={onClose} title="Import from your existing agents" className="w-[520px]">
      <div className="dialog-body space-y-3 px-5 pb-5">
        <div role="tablist" className="flex gap-1">
          {tabs.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={current === item.id} onClick={() => { setTab(item.id); setDone(null); }}
              className={clsx("rounded-full px-3 py-1 text-[13px]", current === item.id ? "bg-active font-medium" : "text-muted hover:bg-hover")}>{item.label}</button>
          ))}
        </div>
        {done ? <p className="text-[13.5px]" role="status">{done}</p>
          : current === "mcp" ? <McpTab onDone={setDone} />
          : current === "sessions" ? <SessionsTab onDone={setDone} />
          : <WorkspaceTab key={current} source={current} onDone={setDone} />}
      </div>
    </Modal>
  );
}
