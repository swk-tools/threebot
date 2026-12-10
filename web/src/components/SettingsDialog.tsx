import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { DEFAULT_PALETTE, PALETTES, paletteLabel } from "../lib/themes";
import clsx from "clsx";
import { Activity, Bell, Blocks, Bot as BotIcon, Sun, Moon, ChevronRight, Download, FlaskConical, FolderGit2, Globe, Monitor, Network, Pencil, Plug, Settings as Gear, Shield, Trash2, Upload, Vault, Palette } from "lucide-react";
import { Avatar } from "./Avatar";
import { UsagePanel } from "./UsagePanel";
import { useUsagePeak } from "./useUsagePeak";
import { SkillsDialog } from "./SkillsDialog";
import { ModelPicker } from "./ModelPicker";
import { VaultPane } from "./Vault";
import { ConnectApps } from "./ConnectApps";
import { IconButton, Modal, Pill, Spinner, Switch } from "./ui";
import { Group, Row, Select } from "./SettingsParts";
import { UpdatesPane, useUpdateNotice } from "./RemoteAccess";
import { RemoteAccessPane } from "./RemoteAccessPane";
import { UsageStatsPane } from "./UsageStats";
import { MachinesPane } from "./MachinesPane";
import { BotImportPreview } from "./BotArchive";
import { McpServersPane } from "./McpServers";
import { setSquareCorners, squareCorners } from "../lib/corners";
import { fullscreenSupported, fullscreenWanted, setFullscreen } from "../lib/fullscreen";
import { fastDrawingModel } from "../lib/avatarDrawing";
import { defaultModel, forgetDeviceCopy, openDialog, saveFallbackModel, saveSettings, toast, useApp, useExecutorOn } from "../store";
import { api, signOutTarget } from "../lib/api";
import { disablePushNotifications, enablePushNotifications, pushDeviceStatus, type PushDeviceStatus } from "../lib/push";
import { t3http } from "../lib/t3";
import type { ModelSelection, Settings } from "../lib/types";
import { saveVoiceSettings } from "../lib/voiceChat";
import { cloudTranscription, PROVIDER_LABELS, saveCloudTranscription, type CloudProvider, type CloudTranscription, type CloudTranscriptionPatch } from "../lib/cloudSpeech";
import { useVoiceSettings, voiceLanguageOptions } from "./voiceSettings";

const PANES = [
  { id: "general", label: "General", icon: <Gear size={16} /> },
  { id: "bots", label: "Bots", icon: <BotIcon size={16} /> },
  { id: "appearance", label: "Appearance", icon: <Palette size={16} /> },
  { id: "computer", label: "Computer", icon: <Monitor size={16} /> },
  { id: "machines", label: "Machines", icon: <Network size={16} /> },
  { id: "mcp", label: "MCP servers", icon: <Blocks size={16} /> },
  { id: "permissions", label: "Permissions", icon: <Shield size={16} /> },
  { id: "notifications", label: "Notifications", icon: <Bell size={16} /> },
  { id: "vault", label: "Vault", icon: <Vault size={16} /> },
  { id: "access", label: "Remote access", icon: <Globe size={16} /> },
  { id: "updates", label: "Updates", icon: <Download size={16} /> },
  { id: "beta", label: "Labs", icon: <FlaskConical size={16} /> },
  { id: "usage-stats", label: "Usage stats", icon: <Activity size={16} /> },
];

type SaveSettings = (patch: Partial<Settings>) => Promise<boolean>;
const SettingsSave = createContext<SaveSettings>(async () => false);

export function SettingsDialog() {
  const pane = useApp((s) => s.settingsPane);
  const settings = useApp((s) => s.settings);
  const content = useRef<HTMLDivElement>(null);
  const overviewScroll = useRef(0);
  const previousPane = useRef(pane);
  const navigatePane = (settingsPane: string) => { if (pane === "overview") overviewScroll.current = content.current?.scrollTop ?? 0; useApp.setState({ settingsPane }); };
  useLayoutEffect(() => { if (pane === "overview" && previousPane.current !== "overview" && content.current) content.current.scrollTop = overviewScroll.current; previousPane.current = pane; }, [pane]);
  const [apps, setApps] = useState(false);
  const [skills, setSkills] = useState(false);
  // Connect apps is Executor's: a Labs feature (Settings → Labs), off unless switched on.
  const executorOn = useExecutorOn();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const save: SaveSettings = async (patch) => {
    setPending(true);
    setError("");
    try {
      await saveSettings(patch);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Couldn't save settings";
      setError(message);
      toast(message);
      return false;
    } finally { setPending(false); }
  };
  return (
    <SettingsSave.Provider value={save}>
      <Modal onClose={() => openDialog(null)} title={pane === "overview" ? <span className="sr-only">Settings</span> : pane === "vault" ? "Vault" : pane === "usage" ? "Usage" : pane === "appearance" ? "Appearance" : pane === "account" ? "Account" : pane === "timezone" ? "Time Zone" : pane === "models" ? "Models" : PANES.find((p) => p.id === pane)?.label ?? "Settings"} onBack={pane !== "overview" ? () => navigatePane("overview") : undefined} className={`settings-modal h-[min(640px,88vh)] w-[min(880px,94vw)] ${pane === "appearance" ? "settings-appearance" : ""}`}>
        <div className="relative flex h-full min-h-0 flex-col sm:flex-row">
          <nav aria-label="Settings categories" className="settings-nav scroll-thin flex shrink-0 gap-1 overflow-x-auto border-b border-line p-2 pr-12 sm:block sm:w-[200px] sm:overflow-visible sm:border-r sm:border-b-0 sm:p-3">
            {PANES.map((p) => (
              <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                className={clsx("flex h-9 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-[14px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                <span className="text-muted">{p.icon}</span>{p.label}
              </button>
            ))}
            {executorOn && <button onClick={() => setApps(true)} className="flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-[14px] hover:bg-hover sm:w-full"><Plug size={16} className="text-muted" />Connect apps</button>}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {pending && <div role="status" className="shrink-0 px-4 py-2 text-[13px] text-muted">Saving…</div>}
            {error && <div role="alert" className="shrink-0 px-4 py-2 text-[13px] text-danger">Couldn't save: {error}</div>}
            <div ref={content} key={pane} className="settings-content scroll-thin min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-8 sm:py-6">
              {!settings ? <div role="status" className="grid h-32 place-items-center"><Spinner /></div> : <fieldset disabled={pending} className="min-w-0">
                {pane === "overview" && <SettingsHome s={settings} onPane={navigatePane} onApps={executorOn ? () => setApps(true) : undefined} onSkills={() => setSkills(true)} />}
                {pane === "general" && <General s={settings} />}
                {pane === "account" && <General s={settings} accountOnly />}
                {pane === "timezone" && <TimeZoneSettings s={settings} />}
                {pane === "models" && <Group><ModelRows s={settings} /></Group>}
                {pane === "computer" && <Computer s={settings} />}
                {pane === "bots" && <BotsPane />}
                {pane === "machines" && <MachinesPane save={save} />}
                {pane === "mcp" && <McpServersPane />}
                {pane === "permissions" && <Permissions s={settings} />}
                {pane === "notifications" && <NotificationsPane />}
                {pane === "vault" && <VaultPane />}
                {pane === "access" && <RemoteAccessPane />}
                {pane === "updates" && <UpdatesPane t3={<T3Version />} />}
                {pane === "beta" && <Beta s={settings} />}
                {pane === "usage-stats" && <UsageStatsPane />}
                {pane === "usage" && <UsagePanel />}
                {pane === "appearance" && <Appearance s={settings} />}
              </fieldset>}
            </div>
          </div>
        </div>
      </Modal>
      {skills && <SkillsDialog onClose={() => setSkills(false)} />}
      {apps && executorOn && <ConnectApps onClose={() => setApps(false)} onBack={() => setApps(false)} />}
    </SettingsSave.Provider>
  );
}

function SettingsHome({ s, onApps, onSkills, onPane: pane }: { s: Settings; onApps?: () => void; onSkills: () => void; onPane: (pane: string) => void }) {
  const save = useContext(SettingsSave);
  const timezone = s.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rules = s.rules.alwaysAsk.length + s.rules.allowWithoutAsking.length;
  const [signingOut, setSigningOut] = useState(false);
  const voiceSettings = useVoiceSettings();
  const usagePeak = useUsagePeak();
  const update = useUpdateNotice();
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try { const target = await signOutTarget(); await forgetDeviceCopy(); await api.logout(); location.href = target; }
    catch { setSigningOut(false); toast("Couldn't sign out. Try again."); }
  };
  return <div className="settings-home pt-16">
    <Group>
      <button onClick={() => pane("account")} className="settings-home-row flex w-full items-center gap-3 px-5 py-4 text-left"><span className="grid size-10 shrink-0 place-items-center rounded-full border border-line-strong bg-app text-[18px] font-semibold">{(s.userName || "You")[0].toUpperCase()}</span><span className="min-w-0 flex-1"><span className="block text-[14.5px]">{s.userName || "You"}</span><span className="mt-0.5 block text-[13px] text-muted">Account</span></span><ChevronRight size={20} className="shrink-0 text-muted" /></button>
      <SettingsHomeLink title="Usage" detail={usagePeak === null ? undefined : `${usagePeak}%`} onClick={() => pane("usage")} />
      <SettingsHomeLink title="Vault" description="Logins and contact info your Bots can use" onClick={() => pane("vault")} />
    </Group>
    {onApps && <Group><SettingsHomeLink title="Connect apps" description="Search plugins" onClick={onApps} /></Group>}
    <Group title="Bot">
      <SettingsHomeLink title="Permissions" description={`${s.autoReview !== false ? "Auto-review" : "Full access"} · ${rules} rules`} onClick={() => pane("permissions")} />
      <Row title="Set Time Zone Automatically" desc="Use this device’s time zone in Bot settings."><Switch checked={!s.timezone} onChange={(auto) => save({ timezone: auto ? "" : timezone })} label="Set Time Zone Automatically" /></Row>
      <SettingsHomeLink title="Time Zone" detail={timezone} disabled={!s.timezone} onClick={() => pane("timezone")} />
      <SettingsHomeLink title="Models" description="Default, backup and avatar drawing models" onClick={() => pane("models")} />
      <SettingsHomeLink title="Bots" description="Make a Bot from one of your projects" onClick={() => pane("bots")} />
      <SettingsHomeLink title="Bot Computer" onClick={() => pane("computer")} />
      <SettingsHomeLink title="Machines" description="Your linked computers and where coding work runs" onClick={() => pane("machines")} />
      <SettingsHomeLink title="MCP servers" description="Tools your Bots use, and their sign-ins" onClick={() => pane("mcp")} />
    </Group>
    <Group title="Voice">
      <Row title="Voice language" desc="Used for dictation and voice calls.">
        <Select label="Voice language" value={voiceSettings.lang} onChange={(lang) => saveVoiceSettings({ lang, voice: null })} options={voiceLanguageOptions()} />
      </Row>
      <T3DictationRow />
    </Group>
    <Group><SettingsHomeLink title="Appearance" detail={`${s.theme === "system" ? "System" : s.theme === "dark" ? "Dark" : "Light"} · ${paletteLabel(s.palette)}`} onClick={() => pane("appearance")} /></Group>
    <Group><SettingsHomeLink title="Notifications" description="Push on this device, devices and a test notification" onClick={() => pane("notifications")} /></Group>
    <Group><SettingsHomeLink title="Remote access" description="Open Threebot on your phone and other computers" onClick={() => pane("access")} /></Group>
    <Group><SettingsHomeLink title="Skills" onClick={onSkills} /><SettingsHomeLink title="Updates" detail={update ? `${update.version} available` : undefined} onClick={() => pane("updates")} /><SettingsHomeLink title="Labs" description="Try experimental features" onClick={() => pane("beta")} /><SettingsHomeLink title="Usage stats" description="Anonymous, off unless you turn them on" onClick={() => pane("usage-stats")} /></Group>
    <Group><SettingsHomeLink title={signingOut ? "Signing out…" : "Sign Out"} disabled={signingOut} onClick={() => void signOut()} /></Group>
  </div>;
}

function SettingsHomeLink({ title, description, detail, onClick, disabled = false }: { title: string; description?: string; detail?: string; disabled?: boolean; onClick: () => void }) {
  return <button disabled={disabled} onClick={onClick} className="settings-home-row flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover"><span className="min-w-0 flex-1"><span className="block text-[14.5px]">{title}</span>{description && <span className="mt-0.5 block text-[13px] leading-5 text-muted">{description}</span>}</span>{detail && <span className="min-w-0 truncate text-[14px] text-muted">{detail}</span>}<ChevronRight size={18} className="shrink-0 text-muted" /></button>;
}

function General({ s, accountOnly = false }: { s: Settings; accountOnly?: boolean }) {
  const save = useContext(SettingsSave);
  const [name, setName] = useState(s.userName);
  useEffect(() => setName(s.userName), [s.userName]);
  const voiceSettings = useVoiceSettings();
  const knownTimezones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const tzs = [...new Set([s.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC", ...knownTimezones])].filter(Boolean);
  const saveName = async () => {
    if (name.trim() !== s.userName && !(await save({ userName: name.trim() }))) setName(s.userName);
    else setName(name.trim());
  };
  return (
    <>
      <Group title="Account">
        <Row title="Your name" desc="Your Bots use it when they talk to you.">
          <input aria-label="Your name" value={name} onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { e.stopPropagation(); setName(s.userName); } }} placeholder="Enter your name" className="settings-input w-48" />
        </Row>
      </Group>
      {!accountOnly && <Group title="Bot">
        <Row title="Timezone" desc="Display preference. T3 routines use the server’s time zone.">
          <Select label="Timezone" value={s.timezone || ""} onChange={(v) => save({ timezone: v })} options={[["", "Computer default"], ...tzs.map((z): [string, string] => [z, z])]} />
        </Row>
        <ModelRows s={s} />
      </Group>}
      {!accountOnly && <Group title="Voice">
        <Row title="Voice language" desc="Used for dictation and voice calls.">
          <Select label="Voice language" value={voiceSettings.lang} onChange={(lang) => saveVoiceSettings({ lang, voice: null })} options={voiceLanguageOptions()} />
        </Row>
        <T3DictationRow />
      </Group>}
    </>
  );
}

/** In General on desktop, and on their own as Models from the Settings overview (the only way in on a phone). */
function ModelRows({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const providers = useApp((state) => state.providers);
  const providersLoaded = useApp((state) => state.providersLoaded);
  const providerSummary = !providersLoaded
    ? "Connect Claude, Codex, Antigravity, OpenCode, or local models through T3 Code."
    : providers.length > 0
      ? `${providers.length} ready: ${providers.map((p) => p.displayName).join(", ")}.`
      : "No AI provider is signed in yet. Follow the setup guide to connect one.";
  return <>
    <Row title="AI providers" desc={providerSummary}>
      <Pill variant="soft" onClick={() => openDialog("setup")}>Set up providers</Pill>
    </Row>
    <Row title="Default model" desc="Used for new Bots. Each Bot can switch in its details.">
      <ModelPicker value={s.defaultModel ?? defaultModel()} onChange={(m) => save({ defaultModel: m })} />
    </Row>
    <BackupModelRow />
    <AvatarDrawingModelRow s={s} />
  </>;
}

const MODEL_LABELS: Record<string, string> = {
  "gpt-live-transcribe": "gpt-live-transcribe (recommended)",
  "gpt-4o-transcribe": "gpt-4o-transcribe (phrase by phrase)",
};

/** Dictation through OpenAI or Gemini. The gateway keeps the key encrypted and never sends it back. */
function CloudDictationRows() {
  const [state, setState] = useState<CloudTranscription | null>(null);
  const [failed, setFailed] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  // What the menu shows: a provider can be picked before its key is saved and it can be turned on.
  const [picked, setPicked] = useState<CloudProvider | null | undefined>(undefined);
  useEffect(() => { cloudTranscription().then(setState, () => setFailed(true)); }, []);
  const apply = async (patch: CloudTranscriptionPatch) => {
    setBusy(true);
    try { setState(await saveCloudTranscription(patch)); return true; }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't save"); return false; }
    finally { setBusy(false); }
  };
  if (failed) return <Row title="Cloud transcription" desc="Couldn't load this setting from the gateway." />;
  if (!state) return null;
  const provider = picked === undefined ? state.provider : picked;
  return <>
    <Row title={<span className="inline-flex items-center gap-2">Transcribe with OpenAI or Gemini<span className="rounded-full border border-line px-1.5 text-[11px] leading-[18px] text-muted">Beta</span></span>} desc="Dictation records here and the gateway sends the audio to the provider you pick. Better with mixed languages (it expects your voice language and English). Off keeps the browser or T3 Code.">
      <Select<"" | CloudProvider> label="Cloud transcription" value={provider ?? ""} onChange={(value) => {
        const next = value || null;
        setPicked(next);
        if (next === null || state.hasKey[next]) void apply({ provider: next });
      }} options={[["", "Off"], ["openai", "OpenAI"], ["gemini", "Gemini"]]} />
    </Row>
    {provider && <Row title={`${PROVIDER_LABELS[provider]} API key`} desc={state.hasKey[provider] ? "Saved and encrypted on the gateway. Paste a new one to replace it." : `Paste a key from ${provider === "openai" ? "platform.openai.com" : "aistudio.google.com"} to turn this on.`}>
      <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (!key.trim()) return; void apply({ apiKey: { provider, value: key }, provider }).then((ok) => { if (ok) setKey(""); }); }}>
        <input type="password" autoComplete="off" aria-label={`${PROVIDER_LABELS[provider]} API key`} value={key} onChange={(event) => setKey(event.target.value)} placeholder={state.hasKey[provider] ? "••••••••" : "API key"} className="settings-input w-44" />
        <Pill type="submit" variant="soft" disabled={busy || !key.trim()}>Save</Pill>
        {state.hasKey[provider] && state.provider !== provider && <Pill variant="ghost" disabled={busy} onClick={() => void apply({ apiKey: { provider, value: "" } })}>Remove</Pill>}
      </form>
    </Row>}
    {provider && state.provider === provider && <Row title="Transcription model" desc={provider === "openai" ? "Text appears while you speak: gpt-live-transcribe writes word by word and handles mixed languages best; the others write each phrase when you pause. gpt-4o-transcribe and gpt-4o-mini-transcribe stop working on 26 February 2027." : "Gemini writes the text when you stop recording."}>
      <Select label="Transcription model" value={state.models[provider]} onChange={(model) => void apply({ model })} options={state.options[provider].map((model) => [model, MODEL_LABELS[model] ?? model] as const)} />
    </Row>}
  </>;
}

/** Only T3 Code servers that advertise transcription (0.1.8 nightly and later) offer this. */
function T3DictationRow() {
  const available = useApp((state) => state.runtimeFeatures.voiceTranscription);
  const voiceSettings = useVoiceSettings();
  if (!available) return null;
  return <Row title="Transcribe on T3 Code" desc="Dictation records here and your T3 Code server transcribes it, then discards the audio. Used automatically when this browser has no voice input.">
    <Switch checked={voiceSettings.t3} onChange={(t3) => saveVoiceSettings({ t3 })} label="Transcribe on T3 Code" />
  </Row>;
}

function BackupModelRow() {
  const fallback = useApp((state) => state.fallbackModel);
  const change = (selection: ModelSelection | null) => saveFallbackModel(selection).catch((error) => toast(error instanceof Error ? error.message : "Couldn't save the backup model"));
  return <Row title="Backup model" desc="T3 uses it for new threads when the default model is out of usage. Routines in their own conversation keep their model.">
    <div className="backup-model-actions flex items-center gap-2">
      <ModelPicker value={fallback} onChange={(selection) => void change(selection)} />
      {fallback && <Pill variant="ghost" onClick={() => void change(null)}>Turn off</Pill>}
    </div>
  </Row>;
}

/** Draws new avatar objects. Automatic is a fast model from what T3 offers; see lib/avatarDrawing. */
function AvatarDrawingModelRow({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const providers = useApp((state) => state.providers);
  const chosen = s.avatarDrawingModel ?? null;
  const automatic = fastDrawingModel(providers);
  const what = "Draws the avatars you describe in a Bot's avatar editor, under Drawn by your Bots.";
  return <Row title="Avatar drawing model" desc={chosen ? `${what} Automatic picks a fast model instead.` : automatic ? `${what} Automatic picks a fast model: GPT-6 Luna (Fast), else Claude Haiku.` : `${what} No fast model is available, so each Bot draws with its own model.`}>
    <div className="backup-model-actions flex items-center gap-2">
      <ModelPicker value={chosen ?? automatic} onChange={(selection) => save({ avatarDrawingModel: selection })} />
      {chosen && <Pill variant="ghost" onClick={() => save({ avatarDrawingModel: null })}>Automatic</Pill>}
    </div>
  </Row>;
}

function TimeZoneSettings({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ["UTC"];
  const options = [...new Set([s.timezone, "UTC", ...zones])].filter(Boolean).map((zone): [string, string] => [zone, zone]);
  return <Group><Row title="Time Zone" desc="Display preference. T3 routines use the server’s time zone."><Select label="Time Zone" value={s.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone} onChange={(timezone) => save({ timezone })} options={options} /></Row></Group>;
}

function Appearance({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const themes = [["system", "Follow System", <svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" /><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" /></svg>], ["light", "Light", <Sun size={28} />], ["dark", "Dark", <Moon size={28} fill="currentColor" />]] satisfies [Settings["theme"], string, React.ReactNode][];
  const accents = [["black", "Black"], ["bot", "Bot color"]] satisfies [Settings["accent"], string][];
  const palette = s.palette ?? DEFAULT_PALETTE;
  return <><div className="appearance-panel"><div className="appearance-themes" role="radiogroup" aria-label="Theme">{themes.map(([theme, label, icon]) => <button key={theme} role="radio" aria-checked={s.theme === theme} onClick={() => save({ theme })}><span className="appearance-tile">{icon}</span><span>{label}</span></button>)}</div>
    <div className="appearance-palettes" role="radiogroup" aria-label="Colors">{PALETTES.map((item) => { const dark = document.documentElement.classList.contains("dark"); const [bg, accent] = (dark ? item.dark : item.light) ?? item.dark; return <button key={item.id} role="radio" aria-checked={palette === item.id} onClick={() => save({ palette: item.id })}><span className="appearance-tile appearance-swatch" style={{ background: bg }}><span style={{ background: accent }} />{!item.light && <small>Dark only</small>}</span><span>{item.label}</span></button>; })}</div>
    <div className="appearance-accents" role="radiogroup" aria-label="Accent">{accents.map(([accent, label]) => <button key={accent} role="radio" aria-checked={s.accent === accent} onClick={() => save({ accent })}><span className="appearance-tile"><span className={accent === "bot" ? "appearance-spectrum" : "appearance-black"} /></span><span>{label}</span></button>)}</div></div>
    <DeviceGroup /></>;
}

function DeviceGroup() {
  const [square, setSquare] = useState(squareCorners);
  const [full, setFull] = useState(fullscreenWanted);
  return <Group title="This device">
    <Row title="Square corners" desc="Make every rounded corner square."><Switch checked={square} onChange={(next) => { setSquareCorners(next); setSquare(next); }} label="Square corners" /></Row>
    {fullscreenSupported() && <Row title="Full screen" desc="Hide the status bar. Comes back after a tap if you leave the app."><Switch checked={full} onChange={(next) => { setFullscreen(next); setFull(next); }} label="Full screen" /></Row>}
  </Group>;
}

function RuleList({ title, desc, rules, onChange }: { title: string; desc: string; rules: string[]; onChange: (r: string[]) => Promise<boolean> }) {
  const [editor, setEditor] = useState<"add" | number | null>(null);
  const [draft, setDraft] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const placeholder = title === "Always Ask" ? "Purchases over $50" : "Emails to my team at acme.com";
  const open = (button: HTMLButtonElement, index: "add" | number) => {
    opener.current = button;
    setDraft(index === "add" ? "" : rules[index]);
    setEditor(index);
  };
  const cancel = () => setEditor(null);
  useLayoutEffect(() => {
    if (editor !== null || !opener.current) return;
    opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [editor]);
  const commit = async () => {
    const value = draft.trim();
    if (editor === null || !value) return;
    const next = editor === "add" ? [...rules, value] : rules.map((rule, index) => index === editor ? value : rule);
    if (await onChange(next)) setEditor(null);
  };
  const ruleEditor = (saveLabel: string) => <RuleEditor draft={draft} setDraft={setDraft} commit={commit} cancel={cancel} placeholder={placeholder} saveLabel={saveLabel} />;
  return (
    <div className="mb-6">
      <div className="mb-2 flex items-end gap-3 pl-3.5">
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px]">{title}</div>
          <div className="text-[13px] text-muted">{desc}</div>
        </div>
        <Pill variant="soft" onClick={(event) => open(event.currentTarget, "add")} disabled={editor !== null || rules.length >= 20}>Add Rule</Pill>
      </div>
      <div className="settings-card overflow-hidden rounded-[18px]">
        {rules.length === 0 && editor !== "add" && <p className="px-5 py-3.5 text-[14.5px] text-muted">No rules yet</p>}
        {rules.map((rule, index) => (
          <div key={index}>
            <div hidden={editor === index} className="group flex items-center gap-2 px-5 py-3.5 text-[14.5px]">
              <span className="settings-rule-text min-w-0 flex-1 whitespace-pre-wrap">{rule}</span>
              <IconButton className="settings-rule-actions" disabled={editor !== null} onClick={(event) => open(event.currentTarget, index)} aria-label="Edit rule"><Pencil size={14} /></IconButton>
              <IconButton className="settings-rule-actions" disabled={editor !== null} onClick={() => onChange(rules.filter((_, i) => i !== index))} aria-label="Delete rule"><Trash2 size={14} /></IconButton>
            </div>
            {editor === index && ruleEditor("Save")}
          </div>
        ))}
        {editor === "add" && ruleEditor("Add rule")}
      </div>
    </div>
  );
}

function RuleEditor({ draft, setDraft, commit, cancel, placeholder, saveLabel }: { placeholder: string; draft: string; setDraft: (v: string) => void; commit: () => void; cancel: () => void; saveLabel: string }) {
  const id = useId();
  return (
    <form className="settings-rule-editor flex flex-col gap-2.5 px-5 py-4" onSubmit={(event) => { event.preventDefault(); commit(); }} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      cancel();
    }}>
      <label htmlFor={id} className="text-[14.5px]">Applies to</label>
      <textarea id={id} aria-describedby={`${id}-hint`} autoFocus value={draft} maxLength={1000} onChange={(event) => setDraft(event.target.value)} placeholder={placeholder} rows={3} className="settings-input w-full resize-y py-2" />
      <p id={`${id}-hint`} className="text-[13px] text-muted">Name the action and who or what it affects, like “Emails to team@example.com”.</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Pill variant="soft" onClick={cancel}>Cancel</Pill>
        <Pill type="submit" disabled={!draft.trim()}>{saveLabel}</Pill>
      </div>
    </form>
  );
}

/** Why this device cannot enable push, in the order the browser hits the walls. */
function pushBlocker(status: PushDeviceStatus): string {
  if (!status.secure) return "Push needs HTTPS. Open Threebot through its HTTPS address (Tailscale or Cloudflare).";
  if (!status.supported) {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    return ios
      ? "On iPhone and iPad, add Threebot to the Home Screen first, then open it from there."
      : "This browser cannot receive push notifications; it still shows page notifications while open.";
  }
  if (status.permission === "denied") return "Notifications are blocked for this site. Allow them in the browser's settings, then come back.";
  return "";
}

function NotificationsPane() {
  const [status, setStatus] = useState<PushDeviceStatus | null>(null);
  const [devices, setDevices] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const refresh = async () => {
    const device = await pushDeviceStatus();
    // On only when the gateway confirms it holds this endpoint: one it refused, forgot or can't be
    // asked about shows Off, and the switch can register it again.
    let registered = false;
    try {
      const response = await fetch(`/api/push${device.endpoint ? `?endpoint=${encodeURIComponent(device.endpoint)}` : ""}`, { cache: "no-store" });
      if (response.ok) {
        const body = await response.json() as { devices?: unknown; registered?: unknown };
        if (typeof body.devices === "number") setDevices(body.devices);
        registered = body.registered === true;
      }
    } catch { /* the device count is informational */ }
    setStatus({ ...device, subscribed: device.subscribed && registered });
  };
  useEffect(() => { void refresh(); }, []);
  const enable = async () => {
    setBusy(true);
    setProblem("");
    const result = await enablePushNotifications();
    setBusy(false);
    if (!result.ok) setProblem(result.reason ?? "Couldn't enable push notifications.");
    await refresh();
  };
  const disable = async () => {
    setBusy(true);
    setProblem("");
    const result = await disablePushNotifications();
    setBusy(false);
    if (!result.ok) setProblem(result.reason ?? "Couldn't disable push notifications.");
    await refresh();
  };
  const test = async () => {
    setBusy(true);
    setProblem("");
    try {
      const response = await fetch("/api/push/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: status?.endpoint }),
      });
      if (!response.ok) throw new Error(`The gateway answered ${response.status}.`);
      const body = await response.json() as { sent?: unknown };
      toast(typeof body.sent === "number" && body.sent > 0 ? "Test notification sent to this device" : "This device did not accept the test");
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  if (!status) return <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  const permission = status.permission === "granted" ? "Allowed" : status.permission === "denied" ? "Blocked" : status.permission === "default" ? "Not asked yet" : "Not available";
  const blocker = pushBlocker(status);
  return (
    <>
      <p className="mb-5 text-[13px] leading-6 text-muted">Push reaches this browser or installed app when Threebot is closed. Each Bot has its own Notifications switch in Details.</p>
      {blocker && <div role="status" className="mb-5 rounded-xl bg-active p-3.5 text-[13px] leading-5 text-muted">{blocker}</div>}
      <Group title="This device">
        <Row title="Push notifications" desc={!status.secure || !status.supported ? "Unavailable on this device." : status.subscribed ? "On for this device." : "Off for this device."}>
          <Switch
            checked={status.subscribed}
            disabled={busy || !status.supported || !status.secure || status.permission === "denied"}
            describedBy={problem ? "push-problem" : undefined}
            onChange={(on) => void (on ? enable() : disable())}
            label="Push notifications on this device"
          />
        </Row>
        <Row title="Permission" desc={status.permission === "denied" ? "Allow notifications for this site in the browser's settings, then come back." : "The browser's permission for this site."}>
          <span className="text-[13px] text-muted">{permission}</span>
        </Row>
        <Row title="Devices" desc="Browsers and installed apps that receive this server's pushes.">
          <span className="text-[13px] text-muted">{devices ?? "—"}</span>
        </Row>
        {status.subscribed && (
          <Row title="Test notification" desc="Check that notifications pop up on this device.">
            <Pill variant="soft" disabled={busy || status.permission !== "granted"} aria-describedby={problem ? "push-problem" : undefined} onClick={() => void test()}>
              Send test
            </Pill>
          </Row>
        )}
      </Group>
      <div id="push-problem" role="alert" aria-live="assertive" className={problem ? "mb-5 rounded-xl bg-danger/10 p-3.5 text-[13px] leading-5 text-danger" : "sr-only"}>
        {problem}
      </div>
      {status.supported && status.secure && !status.subscribed && <p className="text-[12.5px] leading-5 text-muted">If this browser refuses to register, its push service is the problem. Some Chromium browsers (for example Brave) need their push-service setting on; otherwise use Chrome or your phone.</p>}
    </>
  );
}

function Permissions({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const rules = s.rules ?? { alwaysAsk: [], allowWithoutAsking: [] };
  return (
    <>
      <Group>
        <Row title="Approvals" desc="Use provider approval checks before actions run.">
          <Select label="Approvals" value={s.autoReview !== false ? "auto" : "full"} onChange={(v) => save({ autoReview: v === "auto" })} options={[["auto", "Auto-review"], ["full", "Full access"]]} />
        </Row>
        <Row title="Chats can give permissions" desc="Threads your Bots and other chats start or message act on those requests as if you'd typed them, without asking you to confirm again.">
          <Switch checked={s.chatPermissions !== false} onChange={(v) => save({ chatPermissions: v })} label="Chats can give permissions" />
        </Row>
      </Group>
      <RuleList title="Always Ask" desc="Stop and ask when an action matches these rules" rules={rules.alwaysAsk} onChange={(r) => save({ rules: { ...rules, alwaysAsk: r } })} />
      <RuleList title="Allow without Asking" desc="Continue automatically when an action matches these rules" rules={rules.allowWithoutAsking} onChange={(r) => save({ rules: { ...rules, allowWithoutAsking: r } })} />
      <p className="permissions-boundary">Rules are instructions for your Bots. Provider approval policies determine which actions require confirmation.</p>
    </>
  );
}

/** Labs: experimental, opt-in features, each with its own switch. Saved on the server (as `beta`): they change what Bots get. */
const BETA_FEATURES = [
  { key: "projects", title: "Projects board", desc: "A live board of your projects, to-dos, machines and what runs where, kept up to date by you and your Bots." },
  { key: "settleBotThreads", title: "Settle Bot threads in T3 Code", desc: "Keeps T3 Code's sidebar for your own threads. Bot threads, their subagents and their routines are settled once they go quiet; a new message wakes one as usual. Threebot still shows every Bot." },
  { key: "executor", title: "Executor connected apps", desc: "For people who already run Executor. Adds Connect apps and gives your Bots your Executor's apps. MCP servers stay the default way to connect apps. Off removes Executor from your Bots' next sessions; nothing in Executor is deleted." },
  { key: "profiles", title: "User profiles", desc: "Separate profiles on this computer, each with its own Bots, rooms, settings and Vault and its own T3 Code environment. Adds a profile switcher to the sidebar. Profiles open only on this device." },
] as const;
/** The other profiles answer at <id>.threebot.localhost; only the default profile turns profiles on or off. */
const onOtherProfile = () => location.hostname.endsWith(".threebot.localhost");

function Beta({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const beta: Settings["beta"] = s.beta ?? { projects: false };
  return (
    <>
      <p className="mb-4 text-[13px] text-muted">Features that are still taking shape. Switching one off hides it from you and your Bots; nothing is deleted.</p>
      <Group>
        {BETA_FEATURES.filter((f) => f.key !== "profiles" || !onOtherProfile()).map((f) => (
          <Row key={f.key} title={<span className="inline-flex items-center gap-2">{f.title}<span className="rounded-full border border-line px-1.5 text-[11px] leading-[18px] text-muted">Labs</span></span>} desc={f.desc}>
            <Switch checked={beta[f.key] === true} onChange={(v) => save({ beta: { ...beta, [f.key]: v } })} label={f.title} />
          </Row>
        ))}
      </Group>
      <Group title="Cloud transcription">
        <CloudDictationRows />
      </Group>
    </>
  );
}

type Environment = { label: string; serverVersion: string; protocol: string };
type EnvironmentState = { kind: "loading" } | { kind: "ready"; value: Environment } | { kind: "error" };

function useEnvironment() {
  const [state, setState] = useState<EnvironmentState>({ kind: "loading" });
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    t3http<unknown>("/.well-known/t3/environment", { signal: controller.signal }).then((value) => {
      if (!value || typeof value !== "object") throw new Error("Missing computer information");
      const label = "label" in value && typeof value.label === "string" ? value.label : "Server";
      const serverVersion = "serverVersion" in value && typeof value.serverVersion === "string" ? value.serverVersion : "Not reported";
      const protocol = "orchestrationProtocolVersion" in value && (typeof value.orchestrationProtocolVersion === "string" || typeof value.orchestrationProtocolVersion === "number") ? String(value.orchestrationProtocolVersion) : "Not reported";
      if (!controller.signal.aborted) setState({ kind: "ready", value: { label, serverVersion, protocol } });
    }).catch(() => { if (!controller.signal.aborted) setState({ kind: "error" }); });
    return () => controller.abort();
  }, [attempt]);
  return { state, retry: () => retry((n) => n + 1) };
}

function EnvironmentError({ retry }: { retry: () => void }) {
  return <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-danger/10 p-3.5 text-[13px] text-danger"><span className="flex-1">Couldn't load computer information.</span><Pill variant="soft" onClick={retry}>Retry</Pill></div>;
}

function Computer({ s }: { s: Settings }) {
  const { state, retry } = useEnvironment();
  const botsRoot = useApp((s) => s.botsRoot);
  const connection = useApp((s) => s.connection);
  return (
    <>
      {state.kind === "error" && <EnvironmentError retry={retry} />}
      <Group title="Bot's computer">
        <Row title={state.kind === "ready" ? state.value.label : "Server"} desc="All your Bots share this computer: its files, browser and sign-ins.">
          <span className={clsx("shrink-0 rounded-full px-2.5 py-1 text-[12px]", connection === "open" ? "bg-success/15 text-success" : "bg-attention/15 text-attention")}>{connection === "open" ? "Connected" : connection === "connecting" ? "Connecting" : "Disconnected"}</span>
        </Row>
        <Row title="Bots folder" desc={botsRoot || "Not reported"} />
        <Row title="Agent runtime" desc={state.kind === "loading" ? "Loading…" : state.kind === "ready" ? `T3 Code ${state.value.serverVersion}` : "Unavailable"} />
      </Group>
      <RemoteDesktop desktop={s.desktop ?? null} />
    </>
  );
}

/** A desktop the Bots share (for example noVNC), shown in the Computer view instead of T3's browser. */
function RemoteDesktop({ desktop }: { desktop: Settings["desktop"] }) {
  const save = useContext(SettingsSave);
  const [url, setUrl] = useState(desktop?.url ?? "");
  const [howTo, setHowTo] = useState(desktop?.howTo ?? "");
  useEffect(() => { setUrl(desktop?.url ?? ""); setHowTo(desktop?.howTo ?? ""); }, [desktop?.url, desktop?.howTo]);
  const changed = url.trim() !== (desktop?.url ?? "") || howTo.trim() !== (desktop?.howTo ?? "");
  return (
    <Group title="Remote desktop">
      <div className="space-y-3 px-4 py-3.5 text-[13px]">
        <p className="text-muted">Show a desktop your Bots share, such as noVNC on a virtual screen, in the Computer view instead of T3's browser. The note goes into every Bot's instructions.</p>
        <input aria-label="Remote desktop address" type="url" inputMode="url" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://my-server.ts.net:6080/vnc.html?autoconnect=1&resize=scale" className="h-9 w-full rounded-lg border border-line bg-elevated px-2.5 outline-none" />
        <textarea aria-label="How Bots drive the remote desktop" value={howTo} onChange={(e) => setHowTo(e.target.value)} rows={4} placeholder="How Bots drive it, e.g. Chrome over CDP at http://127.0.0.1:9333; other apps with DISPLAY=:20 xdotool and scrot." className="w-full rounded-lg border border-line bg-elevated px-2.5 py-2 outline-none" />
        <div className="flex gap-2">
          <Pill variant="soft" disabled={!url.trim() || !changed} onClick={() => void save({ desktop: { url: url.trim(), howTo: howTo.trim() } })}>Save</Pill>
          {desktop && <Pill variant="soft" onClick={() => void save({ desktop: null })}>Use T3's browser</Pill>}
        </div>
      </div>
    </Group>
  );
}

/** Settings → Bots: every Bot and its folder; projects can become Bots here, and Bots made from projects can turn back. */
function BotsPane() {
  const bots = useApp((s) => s.bots);
  const list = Object.values(bots).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const [importing, setImporting] = useState(false);
  // The ZIP dialog is a sibling modal; bring focus back to the row that opened it.
  const importTrigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const importDescription = useId();
  useEffect(() => {
    if (importing || !returnFocus.current) return;
    returnFocus.current = false;
    importTrigger.current?.focus({ preventScroll: true });
  }, [importing]);
  return (
    <>
      <Group>
        <button onClick={() => openDialog("adopt-project")} className="settings-adopt flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-active"><FolderGit2 size={17} /></span>
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">Make a Bot from a project</span><span className="mt-0.5 block text-[13px] text-muted">Pick one of this computer's T3 projects. The Bot works in its folder, and git never sees its files.</span></span>
          <ChevronRight size={18} className="shrink-0 text-muted" />
        </button>
        {/* Same ZIP flow as New Bot's Import Bot…, so both entry points share the dialog. */}
        <button
          ref={importTrigger}
          type="button"
          aria-label="Import Bot from ZIP file"
          aria-describedby={importDescription}
          onClick={() => { returnFocus.current = true; setImporting(true); }}
          className="settings-import flex min-h-11 w-full items-center gap-3 border-t border-line px-5 py-3.5 text-left hover:bg-hover"
        >
          <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-xl bg-active"><Upload size={17} /></span>
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">Import Bot…</span><span id={importDescription} className="mt-0.5 block text-[13px] leading-5 text-muted">Create a Bot from a ZIP exported from another Threebot. You review its instructions, memory and skills before anything is written.</span></span>
          <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted" />
        </button>
      </Group>
      <Group title="Your Bots">
        {list.length === 0 ? <Row title="No Bots yet" /> : list.map((bot) => (
          <div key={bot.slug} className="settings-bot-row flex items-center gap-3 px-5 py-3">
            <span className="grid size-8 shrink-0 place-items-center overflow-hidden"><Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={32} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[14.5px]"><span className="truncate">{bot.name}</span>{bot.adopted && <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11.5px] text-muted">From a project</span>}</div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={bot.workspaceRoot}>{bot.workspaceRoot}</div>
            </div>
            {bot.adopted && <Pill variant="soft" onClick={() => openDialog({ kind: "delete-bot", slug: bot.slug })}>Turn back into a plain project</Pill>}
          </div>
        ))}
      </Group>
      {importing && <BotImportPreview onClose={() => setImporting(false)} onComplete={() => setImporting(false)} />}
    </>
  );
}

function T3Version() {
  const { state, retry } = useEnvironment();
  return <>
    {state.kind === "error" && <EnvironmentError retry={retry} />}
    <Row title="T3 Code" desc={state.kind === "loading" ? "Loading…" : state.kind === "ready" ? `Server ${state.value.serverVersion} · protocol ${state.value.protocol}` : "Unavailable"}>
      <BotIcon size={15} className="shrink-0 text-muted" />
    </Row>
  </>;
}
