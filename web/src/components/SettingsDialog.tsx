import { createContext, Fragment, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { Bell, Bot as BotIcon, ChevronDown, ChevronRight, Download, FlaskConical, FolderGit2, Gauge, Globe, LayoutGrid, Library, Mic, Network, Pencil, Settings as Gear, Shield, Sparkles, Trash2, Upload, UserRound, Vault, Palette, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { UsagePanel } from "./UsagePanel";
import { useUsagePeak } from "./useUsagePeak";
import { SkillsView } from "./SkillsView";
import { ModelPicker } from "./ModelPicker";
import { VaultPane } from "./Vault";
import { IconButton, Modal, Pill, Spinner, Switch } from "./ui";
import { Group, Row, Select } from "./SettingsParts";
import { UpdatesPane, useUpdateNotice } from "./RemoteAccess";
import { RemoteAccessPane } from "./RemoteAccessPane";
import { UsageStatsPane } from "./UsageStats";
import { MachinesPane } from "./MachinesPane";
import { BotImportPreview } from "./BotArchive";
import { AppsPane } from "./AppsPane";
import { ThemeCustomizer } from "./ThemeCustomizer";
import { ProviderUsageLimits } from "./ProviderUsageLimits";
import { SpeechTuningPanel } from "./SpeechTuningPanel";
import { HostResourcesBadge } from "./HostResourcesBadge";
import { GithubFeedbackSettings, ReportBugLink } from "./FeedbackCard";
import { setSquareCorners, squareCorners } from "../lib/corners";
import { activeThemeLabel, applyThemePreferences, resolveThemePreferences, saveThemePreferences } from "../lib/themeEngine";
import { useGrokBotUi } from "../lib/useUiStyle";
import { BUILTIN_PALETTE_IDS, type ThemeAppearance, type ThemePreferences } from "../../../shared/theme-preferences.mts";
import { LOCALE_LIST, useLocale, useT, type MessageKey } from "../i18n";
import { fullscreenSupported, fullscreenWanted, setFullscreen } from "../lib/fullscreen";
import { setKeyboardShortcutsMode, useKeyboardShortcutsMode, type KeyboardShortcutsMode } from "../lib/shortcuts";
import { fastDrawingModel } from "../lib/avatarDrawing";
import { defaultModel, forgetDeviceCopy, openDialog, saveFallbackModel, saveSettings, toast, useApp } from "../store";
import { api, signOutTarget } from "../lib/api";
import { disablePushNotifications, enablePushNotifications, pushDeviceStatus, type PushDeviceStatus } from "../lib/push";
import { t3http } from "../lib/t3";
import type { ModelSelection, Settings } from "../lib/types";
import { saveVoiceSettings } from "../lib/voiceChat";
import { cloudTranscription, PROVIDER_LABELS, saveCloudTranscription, type CloudProvider, type CloudTranscription, type CloudTranscriptionPatch } from "../lib/cloudSpeech";
import { useVoiceSettings, voiceLanguageOptions } from "./voiceSettings";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";

type Pane = { id: string; labelKey: MessageKey; icon: React.ReactNode };
/**
 * The one list of Settings panes. Desktop draws it as the sidebar nav and phones as the Settings home,
 * so every pane is reachable on both and each setting lives in exactly one pane.
 */
const PANE_GROUPS: Pane[][] = [
  [
    { id: "account", labelKey: "settings.pane.account", icon: <UserRound size={16} /> },
    { id: "general", labelKey: "settings.pane.general", icon: <Gear size={16} /> },
    { id: "usage", labelKey: "settings.pane.usage", icon: <Gauge size={16} /> },
    { id: "vault", labelKey: "settings.pane.vault", icon: <Vault size={16} /> },
  ],
  [
    { id: "permissions", labelKey: "settings.pane.permissions", icon: <Shield size={16} /> },
    { id: "models", labelKey: "settings.pane.models", icon: <Sparkles size={16} /> },
    { id: "bots", labelKey: "settings.pane.bots", icon: <BotIcon size={16} /> },
    { id: "skills", labelKey: "nav.skills", icon: <Library size={16} /> },
    { id: "machines", labelKey: "settings.pane.machines", icon: <Network size={16} /> },
    { id: "apps", labelKey: "settings.pane.apps", icon: <LayoutGrid size={16} /> },
  ],
  [
    { id: "voice", labelKey: "settings.voice.sectionTitle", icon: <Mic size={16} /> },
    { id: "appearance", labelKey: "settings.pane.appearance", icon: <Palette size={16} /> },
    { id: "notifications", labelKey: "settings.pane.notifications", icon: <Bell size={16} /> },
    { id: "access", labelKey: "settings.pane.access", icon: <Globe size={16} /> },
  ],
  [
    { id: "updates", labelKey: "settings.pane.updates", icon: <Download size={16} /> },
    { id: "beta", labelKey: "settings.pane.labs", icon: <FlaskConical size={16} /> },
  ],
];
const PANES = PANE_GROUPS.flat();
const GROKBOT_PRIMARY_IDS = ["general", "account", "usage", "bots", "permissions", "vault"] as const;
const GROKBOT_PRIMARY_SET = new Set<string>(GROKBOT_PRIMARY_IDS);
const GROKBOT_PRIMARY_PANES: Pane[] = GROKBOT_PRIMARY_IDS.map((id) => PANES.find((p) => p.id === id)!).filter(Boolean);
const GROKBOT_MORE_PANES: Pane[] = PANES.filter((p) => !GROKBOT_PRIMARY_SET.has(p.id));
/** Panes that were folded into others; links elsewhere in the app may still name them. */
const MOVED_PANES: Record<string, string> = { computer: "machines", "usage-stats": "general", timezone: "general", mcp: "apps" };

const mobileQuery = () => typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_LAYOUT_QUERY) : null;
function useMobileLayout() {
  return useSyncExternalStore((changed) => {
    const query = mobileQuery();
    query?.addEventListener("change", changed);
    return () => query?.removeEventListener("change", changed);
  }, () => mobileQuery()?.matches ?? false);
}

function useSignOut() {
  const t = useT();
  const [signingOut, setSigningOut] = useState(false);
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try { const target = await signOutTarget(); await forgetDeviceCopy(); await api.logout(); location.href = target; }
    catch { setSigningOut(false); toast(t("settings.signOutError")); }
  };
  return { signingOut, signOut: () => void signOut() };
}

type SaveSettings = (patch: Partial<Settings>) => Promise<boolean>;
const SettingsSave = createContext<SaveSettings>(async () => false);

export function SettingsDialog() {
  const t = useT();
  const grokBotUi = useGrokBotUi();
  const requested = useApp((s) => s.settingsPane);
  const mobile = useMobileLayout();
  // Desktop always has the nav, so it opens on a pane rather than the phone's Settings home.
  const pane = requested === "overview" ? (mobile ? "overview" : "general") : MOVED_PANES[requested] ?? requested;
  const settings = useApp((s) => s.settings);
  const content = useRef<HTMLDivElement>(null);
  const overviewScroll = useRef(0);
  const previousPane = useRef(pane);
  const [moreNavOpen, setMoreNavOpen] = useState(() => !GROKBOT_PRIMARY_SET.has(pane));
  useEffect(() => {
    if (!GROKBOT_PRIMARY_SET.has(pane)) setMoreNavOpen(true);
  }, [pane]);
  const navigatePane = (settingsPane: string) => { if (pane === "overview") overviewScroll.current = content.current?.scrollTop ?? 0; useApp.setState({ settingsPane }); };
  useLayoutEffect(() => { if (pane === "overview" && previousPane.current !== "overview" && content.current) content.current.scrollTop = overviewScroll.current; previousPane.current = pane; }, [pane]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const save: SaveSettings = async (patch) => {
    setPending(true);
    setError("");
    try {
      await saveSettings(patch);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settings.saveError");
      setError(message);
      toast(message);
      return false;
    } finally { setPending(false); }
  };
  const paneEntry = PANES.find((p) => p.id === pane);
  const paneTitle = pane === "bots" && grokBotUi ? "Bot" : paneEntry ? t(paneEntry.labelKey) : t("settings.title");
  const modalTitle = pane === "overview"
    ? <span className="sr-only">{t("settings.title")}</span>
    : paneTitle;
  const framelessDesktop = grokBotUi && !mobile;
  return (
    <SettingsSave.Provider value={save}>
      <Modal
        onClose={() => openDialog(null)}
        title={framelessDesktop ? undefined : modalTitle}
        label={paneTitle}
        initialFocus={framelessDesktop ? content : undefined}
        onBack={mobile && pane !== "overview" ? () => navigatePane("overview") : undefined}
        className={`settings-modal ${framelessDesktop ? "settings-modal-grokbot h-[min(600px,86vh)] w-[min(820px,92vw)]" : "h-[min(640px,88vh)] w-[min(880px,94vw)]"} ${pane === "appearance" ? "settings-appearance" : ""}`}
      >
        <div className="relative flex h-full min-h-0 flex-col sm:flex-row">
          <nav aria-label={t("settings.categoriesAria")} className="settings-nav scroll-thin flex shrink-0 gap-1 overflow-x-auto border-b border-line p-2 pr-12 sm:block sm:w-[196px] sm:overflow-y-auto sm:border-r sm:border-b-0 sm:p-3">
            {grokBotUi ? (
              <>
                <div className="contents sm:flex sm:flex-col sm:gap-0.5">
                  {GROKBOT_PRIMARY_PANES.map((p) => (
                    <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                      className={clsx("flex h-9 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-[14px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                      <span className="text-muted">{p.icon}</span>{p.id === "bots" ? "Bot" : t(p.labelKey)}
                    </button>
                  ))}
                </div>
                <div className="hidden sm:mt-3 sm:block sm:border-t sm:border-line sm:pt-2">
                  <button
                    type="button"
                    aria-expanded={moreNavOpen}
                    onClick={() => setMoreNavOpen((v) => !v)}
                    className="flex h-8 w-full items-center gap-2 rounded-[8px] px-2.5 text-[12.5px] text-faint hover:bg-hover hover:text-muted"
                  >
                    {moreNavOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>{t("common.more")}</span>
                  </button>
                  {moreNavOpen && (
                    <div className="mt-1 flex flex-col gap-0.5">
                      {GROKBOT_MORE_PANES.map((p) => (
                        <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                          className={clsx("flex h-8 shrink-0 items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                          <span className="text-muted">{p.icon}</span>{t(p.labelKey)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              PANE_GROUPS.map((group, index) => <div key={index} className={clsx("contents sm:block", index > 0 && "sm:mt-2 sm:border-t sm:border-line sm:pt-2")}>
                {group.map((p) => (
                  <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                    className={clsx("flex h-9 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-[14px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                    <span className="text-muted">{p.icon}</span>{t(p.labelKey)}
                  </button>
                ))}
              </div>)
            )}
          </nav>
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {framelessDesktop && (
              <IconButton
                onClick={() => openDialog(null)}
                aria-label="Close"
                className="grok-settings-close absolute top-3.5 right-3.5 z-10 size-7"
              >
                <X size={15} />
              </IconButton>
            )}
            {pending && <div role="status" className="shrink-0 px-4 py-2 text-[13px] text-muted">{t("common.saving")}</div>}
            {error && <div role="alert" className="shrink-0 px-4 py-2 text-[13px] text-danger">{t("settings.saveErrorInline", { error })}</div>}
            <div ref={content} key={pane} tabIndex={framelessDesktop ? -1 : undefined} className={clsx("settings-content scroll-thin min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 outline-none", framelessDesktop ? "sm:px-7 sm:py-6" : "sm:px-8 sm:py-6")}>
              {framelessDesktop && (
                <h2 className="grok-settings-heading mb-5 text-[20px] font-medium tracking-[-0.01em] text-fg">{paneTitle}</h2>
              )}
              {!settings ? <div role="status" className="grid h-32 place-items-center"><Spinner /></div> : <fieldset disabled={pending} className="min-w-0">
                {pane === "overview" && <SettingsHome s={settings} onPane={navigatePane} />}
                {pane === "account" && <Account s={settings} />}
                {pane === "general" && (grokBotUi ? <GrokGeneral s={settings} onPane={navigatePane} /> : <General s={settings} />)}
                {pane === "voice" && <VoicePane />}
                {pane === "models" && <><Group><ModelRows s={settings} /></Group><div className="mt-4 empty:hidden"><ProviderUsageLimits /></div></>}
                {pane === "bots" && (grokBotUi ? <><Group title="Models"><ModelRows s={settings} /></Group><BotsPane /></> : <BotsPane />)}
                {pane === "skills" && <SkillsView mode="overview" />}
                {pane === "machines" && <><ThisComputer s={settings} /><MachinesPane save={save} /></>}
                {pane === "apps" && <AppsPane />}
                {pane === "permissions" && <Permissions s={settings} />}
                {pane === "notifications" && <NotificationsPane />}
                {pane === "vault" && <VaultPane />}
                {pane === "access" && <RemoteAccessPane />}
                {pane === "updates" && <UpdatesPane t3={<T3Version />} />}
                {pane === "beta" && <Beta s={settings} />}
                {pane === "usage" && <UsagePanel />}
                {pane === "appearance" && <Appearance s={settings} />}
              </fieldset>}
            </div>
          </div>
        </div>
      </Modal>
    </SettingsSave.Provider>
  );
}

/** Phones' Settings home: the same panes as the desktop nav, with a summary beside each. */
function SettingsHome({ s, onPane: pane }: { s: Settings; onPane: (pane: string) => void }) {
  const t = useT();
  const { locale } = useLocale();
  const timezone = s.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rules = s.rules.alwaysAsk.length + s.rules.allowWithoutAsking.length;
  const { signingOut, signOut } = useSignOut();
  const usagePeak = useUsagePeak();
  const update = useUpdateNotice();
  const summary: Record<string, { description?: string; detail?: string }> = {
    general: { detail: `${LOCALE_LIST.find((item) => item.code === locale)?.nativeName ?? locale} · ${timezone}` },
    usage: { detail: usagePeak === null ? undefined : `${usagePeak}%` },
    vault: { description: t("settings.vault.desc") },
    permissions: { description: `${s.autoReview !== false ? t("settings.permissions.autoReview") : t("settings.permissions.fullAccess")} · ${rules} rules` },
    models: { description: t("settings.models.desc") },
    bots: { description: t("settings.bots.desc") },
    skills: { description: t("bots.skills.sharedLibrarySubtitle") },
    machines: { description: t("settings.machines.desc") },
    apps: { description: t("settings.apps.desc") },
    appearance: { detail: appearanceSummary(s, t) },
    notifications: { description: t("settings.notifications.desc") },
    access: { description: t("settings.remoteAccess.desc") },
    updates: { detail: update ? t("settings.updates.availableDetail", { version: update.version }) : undefined },
    beta: { description: t("settings.labs.desc") },
  };
  return <div className="settings-home pt-16">
    {PANE_GROUPS.map((group, index) => <Fragment key={index}>
      <Group>
        {group.map((p) => p.id === "account"
          ? <button key={p.id} onClick={() => pane("account")} className="settings-home-row flex w-full items-center gap-3 px-5 py-4 text-left"><span className="grid size-10 shrink-0 place-items-center rounded-full border border-line-strong bg-app text-[18px] font-semibold">{(s.userName || t("common.you"))[0].toUpperCase()}</span><span className="min-w-0 flex-1"><span className="block text-[14.5px]">{s.userName || t("common.you")}</span><span className="mt-0.5 block text-[13px] text-muted">{t("settings.pane.account")}</span></span><ChevronRight size={20} className="shrink-0 text-muted" /></button>
          : <SettingsHomeLink key={p.id} title={t(p.labelKey)} {...summary[p.id]} onClick={() => pane(p.id)} />)}
      </Group>
    </Fragment>)}
    <Group><SettingsHomeLink title={signingOut ? t("common.signingOut") : t("common.signOut")} disabled={signingOut} onClick={signOut} /></Group>
  </div>;
}

const isBuiltinPalette = (id: string): id is Settings["palette"] => (BUILTIN_PALETTE_IDS as readonly string[]).includes(id);

function appearanceSummary(s: Settings, t: ReturnType<typeof useT>) {
  const prefs = resolveThemePreferences({ theme: s.theme, palette: s.palette });
  const mode = prefs.appearance === "system" ? t("settings.appearance.themeSystem") : prefs.appearance === "dark" ? t("settings.appearance.themeDark") : t("settings.appearance.themeLight");
  return `${mode} · ${activeThemeLabel(prefs)}`;
}

function SettingsHomeLink({ title, description, detail, onClick, disabled = false }: { title: string; description?: string; detail?: string; disabled?: boolean; onClick: () => void }) {
  return <button disabled={disabled} onClick={onClick} className="settings-home-row flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover"><span className="min-w-0 flex-1"><span className="block text-[14.5px]">{title}</span>{description && <span className="mt-0.5 block text-[13px] leading-5 text-muted">{description}</span>}</span>{detail && <span className="min-w-0 truncate text-[14px] text-muted">{detail}</span>}<ChevronRight size={18} className="shrink-0 text-muted" /></button>;
}

function Account({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const [name, setName] = useState(s.userName);
  useEffect(() => setName(s.userName), [s.userName]);
  const { signingOut, signOut } = useSignOut();
  const saveName = async () => {
    if (name.trim() !== s.userName && !(await save({ userName: name.trim() }))) setName(s.userName);
    else setName(name.trim());
  };
  return <Group>
    <Row title={t("settings.general.yourName")} desc={t("settings.general.yourNameDesc")}>
      <input aria-label={t("settings.general.yourName")} value={name} onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { e.stopPropagation(); setName(s.userName); } }} placeholder={t("settings.general.yourNamePlaceholder")} className="settings-input w-48" />
    </Row>
    <Row title={t("common.signOut")}>
      <Pill variant="soft" disabled={signingOut} onClick={signOut}>{signingOut ? t("common.signingOut") : t("common.signOut")}</Pill>
    </Row>
  </Group>;
}

function GrokGeneral({ s, onPane }: { s: Settings; onPane: (pane: string) => void }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const { locale, setLocale } = useLocale();
  const shortcutsMode = useKeyboardShortcutsMode();
  const activeBotColor = useApp((state) =>
    state.selected ? (state.bots[state.selected]?.color ?? state.historicalBots[state.selected]?.color ?? null) : null,
  );
  const [prefs, setPrefs] = useState(() => resolveThemePreferences({ theme: s.theme, palette: s.palette }));
  const languageOptions = LOCALE_LIST.map((item): [string, string] => [
    item.code,
    item.nativeName === item.englishName ? item.nativeName : `${item.nativeName} (${item.englishName})`,
  ]);
  const shortcutOptions: readonly (readonly [KeyboardShortcutsMode, string])[] = [
    ["auto", t("settings.general.keyboardShortcutsAuto")],
    ["always", t("settings.general.keyboardShortcutsAlways")],
    ["off", t("settings.general.keyboardShortcutsOff")],
  ];
  const changeTheme = (appearance: ThemeAppearance) => {
    const next = saveThemePreferences({ ...prefs, appearance });
    setPrefs(next);
    applyThemePreferences(next, { activeBotColor, accent: s.accent });
    window.dispatchEvent(new Event("threebot:theme-prefs-changed"));
    void save({ theme: appearance });
  };
  const changeLocale = (next: string) => {
    setLocale(next);
    void save({ locale: next }).catch(() => {});
  };
  return (
    <>
      <Group title={t("settings.pane.appearance")}>
        <Row title="Theme">
          <Select<ThemeAppearance>
            label="Theme"
            value={prefs.appearance}
            onChange={changeTheme}
            options={[
              ["system", "Follow system"],
              ["light", t("settings.appearance.themeLight")],
              ["dark", t("settings.appearance.themeDark")],
            ]}
          />
        </Row>
        <Row title="Accent">
          <Select<"bot" | "black">
            label="Accent"
            value={s.accent === "black" ? "black" : "bot"}
            onChange={(accent) => void save({ accent })}
            options={[
              ["bot", t("settings.appearance.accentBot")],
              ["black", t("settings.appearance.accentBlack")],
            ]}
          />
        </Row>
        <Row title={t("settings.language.title")}>
          <Select label={t("settings.language.title")} value={locale} onChange={changeLocale} options={languageOptions} />
        </Row>
        <Row title="Theme & style" desc={`Active: ${activeThemeLabel(prefs)}`}>
          <Pill variant="soft" onClick={() => onPane("appearance")}>Customize…</Pill>
        </Row>
      </Group>
      <Group title="Input">
        <Row title={t("settings.general.keyboardShortcuts")}>
          <Select label={t("settings.general.keyboardShortcuts")} value={shortcutsMode} onChange={setKeyboardShortcutsMode} options={shortcutOptions} />
        </Row>
        <Row title="Microphone">
          <Pill variant="soft" onClick={() => onPane("voice")}>Configure…</Pill>
        </Row>
      </Group>
      <Group title={t("settings.pane.updates")}>
        <Row title={t("settings.pane.updates")}>
          <Pill variant="soft" onClick={() => onPane("updates")}>Check for updates</Pill>
        </Row>
      </Group>
      <UsageStatsPane title={t("settings.general.privacyTitle")} />
      <p className="pl-3.5 text-[12.5px] text-muted">
        <ReportBugLink label={t("settings.general.reportBug")} />
      </p>
    </>
  );
}

function General({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const { locale, setLocale } = useLocale();
  const shortcutsMode = useKeyboardShortcutsMode();
  const knownTimezones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const tzs = [...new Set([s.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC", ...knownTimezones])].filter(Boolean);
  const languageOptions = LOCALE_LIST.map((item): [string, string] => [
    item.code,
    item.nativeName === item.englishName ? item.nativeName : `${item.nativeName} (${item.englishName})`,
  ]);
  const shortcutOptions: readonly (readonly [KeyboardShortcutsMode, string])[] = [
    ["auto", t("settings.general.keyboardShortcutsAuto")],
    ["always", t("settings.general.keyboardShortcutsAlways")],
    ["off", t("settings.general.keyboardShortcutsOff")],
  ];
  const changeLocale = (next: string) => {
    setLocale(next);
    void save({ locale: next }).catch(() => { /* Local preference is already persisted in localStorage. */ });
  };
  return (
    <>
      <Group>
        <Row title={t("settings.language.title")} desc={t("settings.language.desc")}>
          <Select label={t("settings.language.title")} value={locale} onChange={changeLocale} options={languageOptions} />
        </Row>
        <Row title={t("settings.timezone.title")} desc={t("settings.timezone.desc")}>
          <Select label={t("settings.timezone.title")} value={s.timezone || ""} onChange={(v) => save({ timezone: v })} options={[["", t("settings.timezone.computerDefault")], ...tzs.map((z): [string, string] => [z, z])]} />
        </Row>
        <Row title={t("settings.general.keyboardShortcuts")} desc={t("settings.general.keyboardShortcutsDesc")}>
          <Select label={t("settings.general.keyboardShortcuts")} value={shortcutsMode} onChange={setKeyboardShortcutsMode} options={shortcutOptions} />
        </Row>
      </Group>
      <UsageStatsPane title={t("settings.general.privacyTitle")} />
      <p className="pl-3.5 text-[12.5px] text-muted">
        <ReportBugLink label={t("settings.general.reportBug")} />
      </p>
    </>
  );
}

function VoicePane() {
  const t = useT();
  const voiceSettings = useVoiceSettings();
  return <>
    <Group>
      <Row title={t("settings.voice.languageTitle")} desc={t("settings.voice.languageDesc")}>
        <Select label={t("settings.voice.languageTitle")} value={voiceSettings.lang} onChange={(lang) => saveVoiceSettings({ lang, voice: null })} options={voiceLanguageOptions()} />
      </Row>
      <T3DictationRow />
    </Group>
    <div className="mb-6 empty:hidden rounded-[18px] bg-card px-5 py-4"><SpeechTuningPanel /></div>
  </>;
}

/** The Models pane: the default, backup and avatar drawing models. */
function ModelRows({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const providers = useApp((state) => state.providers);
  const providersLoaded = useApp((state) => state.providersLoaded);
  const providerSummary = !providersLoaded
    ? "Connect Claude, Codex, Antigravity, OpenCode, or local models through T3 Code."
    : providers.length > 0
      ? `${providers.length} ready: ${providers.map((p) => p.displayName).join(", ")}.`
      : "No AI provider is signed in yet. Follow the setup guide to connect one.";
  return <>
    <Row title={t("setup.providers.title")} desc={providerSummary}>
      <Pill variant="soft" onClick={() => openDialog("setup")}>Set up providers</Pill>
    </Row>
    <Row title={t("settings.models.defaultTitle")} desc={t("settings.models.defaultDesc")}>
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
  const t = useT();
  const available = useApp((state) => state.runtimeFeatures.voiceTranscription);
  const voiceSettings = useVoiceSettings();
  if (!available) return null;
  return <Row title={t("settings.voice.t3DictationTitle")} desc={t("settings.voice.t3DictationDesc")}>
    <Switch checked={voiceSettings.t3} onChange={(t3) => saveVoiceSettings({ t3 })} label={t("settings.voice.t3DictationTitle")} />
  </Row>;
}

function BackupModelRow() {
  const t = useT();
  const fallback = useApp((state) => state.fallbackModel);
  const change = (selection: ModelSelection | null) => saveFallbackModel(selection).catch((error) => toast(error instanceof Error ? error.message : "Couldn't save the backup model"));
  return <Row title={t("settings.models.backupTitle")} desc={t("settings.models.backupDesc")}>
    <div className="backup-model-actions flex items-center gap-2">
      <ModelPicker value={fallback} onChange={(selection) => void change(selection)} />
      {fallback && <Pill variant="ghost" onClick={() => void change(null)}>{t("settings.models.backupTurnOff")}</Pill>}
    </div>
  </Row>;
}

/** Draws new avatar objects. Automatic is a fast model from what T3 offers; see lib/avatarDrawing. */
function AvatarDrawingModelRow({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const providers = useApp((state) => state.providers);
  const chosen = s.avatarDrawingModel ?? null;
  const automatic = fastDrawingModel(providers);
  const what = t("settings.models.avatarDrawingDesc");
  return <Row title={t("settings.models.avatarDrawingTitle")} desc={chosen ? `${what} Automatic picks a fast model instead.` : automatic ? `${what} Automatic picks a fast model: GPT-6 Luna (Fast), else Claude Haiku.` : `${what} No fast model is available, so each Bot draws with its own model.`}>
    <div className="backup-model-actions flex items-center gap-2">
      <ModelPicker value={chosen ?? automatic} onChange={(selection) => save({ avatarDrawingModel: selection })} />
      {chosen && <Pill variant="ghost" onClick={() => save({ avatarDrawingModel: null })}>{t("common.automatic")}</Pill>}
    </div>
  </Row>;
}

function Appearance({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const activeBotColor = useApp((state) =>
    state.selected ? (state.bots[state.selected]?.color ?? state.historicalBots[state.selected]?.color ?? null) : null,
  );
  // One source of truth for the pane: this device's theme preferences, seeded from the account theme and palette.
  const [initial] = useState(() => resolveThemePreferences({ theme: s.theme, palette: s.palette }));
  const onChange = (next: ThemePreferences, previous: ThemePreferences) => {
    window.dispatchEvent(new Event("threebot:theme-prefs-changed"));
    // Mirror mode and built-in palette to the account so other devices and the overview stay in step.
    const patch: Partial<Settings> = {};
    if (next.appearance !== previous.appearance) patch.theme = next.appearance;
    if (next.activeThemeId !== previous.activeThemeId && isBuiltinPalette(next.activeThemeId)) patch.palette = next.activeThemeId;
    if (Object.keys(patch).length > 0) void save(patch);
  };
  return <div className="appearance-pane pt-4">
    <ThemeCustomizer
      defaultPreferences={initial}
      activeBotColor={activeBotColor}
      onChange={onChange}
      accent={s.accent}
      onAccentChange={(accent) => void save({ accent })}
      deviceSettings={<>
        <Group title={t("settings.appearance.chat")}>
          <Row title={t("settings.appearance.showToolActivity")} desc={t("settings.appearance.showToolActivityDesc")}>
            <Switch checked={s.showToolActivity === true} onChange={(showToolActivity) => save({ showToolActivity })} label={t("settings.appearance.showToolActivity")} />
          </Row>
        </Group>
        <DeviceGroup />
      </>}
    />
  </div>;
}

function DeviceGroup() {
  const t = useT();
  const [square, setSquare] = useState(squareCorners);
  const [full, setFull] = useState(fullscreenWanted);
  return <Group title={t("settings.appearance.thisDevice")}>
    <Row title={t("settings.appearance.squareCorners")} desc={t("settings.appearance.squareCornersDesc")}><Switch checked={square} onChange={(next) => { setSquareCorners(next); setSquare(next); }} label={t("settings.appearance.squareCorners")} /></Row>
    {fullscreenSupported() && <Row title={t("settings.appearance.fullScreen")} desc={t("settings.appearance.fullScreenDesc")}><Switch checked={full} onChange={(next) => { setFullscreen(next); setFull(next); }} label={t("settings.appearance.fullScreen")} /></Row>}
  </Group>;
}

function RuleList({ title, desc, rules, onChange }: { title: string; desc: string; rules: string[]; onChange: (r: string[]) => Promise<boolean> }) {
  const t = useT();
  const [editor, setEditor] = useState<"add" | number | null>(null);
  const [draft, setDraft] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const placeholder = title === t("settings.permissions.alwaysAskTitle") ? "Purchases over $50" : "Emails to my team at acme.com";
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
        <Pill variant="soft" onClick={(event) => open(event.currentTarget, "add")} disabled={editor !== null || rules.length >= 20}>{t("settings.permissions.addRule")}</Pill>
      </div>
      <div className="settings-card overflow-hidden rounded-[18px]">
        {rules.length === 0 && editor !== "add" && <p className="px-5 py-3.5 text-[14.5px] text-muted">{t("settings.permissions.noRulesYet")}</p>}
        {rules.map((rule, index) => (
          <div key={index}>
            <div hidden={editor === index} className="group flex items-center gap-2 px-5 py-3.5 text-[14.5px]">
              <span className="settings-rule-text min-w-0 flex-1 whitespace-pre-wrap">{rule}</span>
              <IconButton className="settings-rule-actions" disabled={editor !== null} onClick={(event) => open(event.currentTarget, index)} aria-label="Edit rule"><Pencil size={14} /></IconButton>
              <IconButton className="settings-rule-actions" disabled={editor !== null} onClick={() => onChange(rules.filter((_, i) => i !== index))} aria-label="Delete rule"><Trash2 size={14} /></IconButton>
            </div>
            {editor === index && ruleEditor(t("common.save"))}
          </div>
        ))}
        {editor === "add" && ruleEditor("Add rule")}
      </div>
    </div>
  );
}

function RuleEditor({ draft, setDraft, commit, cancel, placeholder, saveLabel }: { placeholder: string; draft: string; setDraft: (v: string) => void; commit: () => void; cancel: () => void; saveLabel: string }) {
  const t = useT();
  const id = useId();
  return (
    <form className="settings-rule-editor flex flex-col gap-2.5 px-5 py-4" onSubmit={(event) => { event.preventDefault(); commit(); }} onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      cancel();
    }}>
      <label htmlFor={id} className="text-[14.5px]">{t("settings.permissions.appliesTo")}</label>
      <textarea id={id} aria-describedby={`${id}-hint`} autoFocus value={draft} maxLength={1000} onChange={(event) => setDraft(event.target.value)} placeholder={placeholder} rows={3} className="settings-input w-full resize-y py-2" />
      <p id={`${id}-hint`} className="text-[13px] text-muted">{t("settings.permissions.ruleHint")}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Pill variant="soft" onClick={cancel}>{t("common.cancel")}</Pill>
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
  const t = useT();
  const save = useContext(SettingsSave);
  const rules = s.rules ?? { alwaysAsk: [], allowWithoutAsking: [] };
  return (
    <>
      <Group>
        <Row title={t("settings.permissions.approvalsTitle")} desc={t("settings.permissions.approvalsDesc")}>
          <Select label={t("settings.permissions.approvalsTitle")} value={s.autoReview !== false ? "auto" : "full"} onChange={(v) => save({ autoReview: v === "auto" })} options={[["auto", t("settings.permissions.autoReview")], ["full", t("settings.permissions.fullAccess")]]} />
        </Row>
        <Row title={t("settings.permissions.chatPermissionsTitle")} desc={t("settings.permissions.chatPermissionsDesc")}>
          <Switch checked={s.chatPermissions !== false} onChange={(v) => save({ chatPermissions: v })} label={t("settings.permissions.chatPermissionsTitle")} />
        </Row>
      </Group>
      <RuleList title={t("settings.permissions.alwaysAskTitle")} desc={t("settings.permissions.alwaysAskDesc")} rules={rules.alwaysAsk} onChange={(r) => save({ rules: { ...rules, alwaysAsk: r } })} />
      <RuleList title={t("settings.permissions.allowWithoutAskingTitle")} desc={t("settings.permissions.allowWithoutAskingDesc")} rules={rules.allowWithoutAsking} onChange={(r) => save({ rules: { ...rules, allowWithoutAsking: r } })} />
      <p className="permissions-boundary">{t("settings.permissions.boundary")}</p>
    </>
  );
}

/** Labs: experimental, opt-in features, each with its own switch. Saved on the server (as `beta`): they change what Bots get. */
const BETA_FEATURES = [
  { key: "projects", title: "Projects board", desc: "A live board of your projects, to-dos, machines and what runs where, kept up to date by you and your Bots." },
  { key: "settleBotThreads", title: "Settle Bot threads in T3 Code", desc: "Keeps T3 Code's sidebar for your own threads. Bot threads, their subagents and their routines are settled once they go quiet; a new message wakes one as usual. Threebot still shows every Bot." },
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
      <Group title="GitHub issue feedback">
        <GithubFeedbackSettings
          mode={s.githubFeedback ?? "ask"}
          onChange={(githubFeedback) => void save({ githubFeedback })}
        />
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
  const t = useT();
  return <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-danger/10 p-3.5 text-[13px] text-danger"><span className="flex-1">{t("settings.computer.loadError")}</span><Pill variant="soft" onClick={retry}>{t("common.retry")}</Pill></div>;
}

/** Machines → This computer: the computer Threebot and T3 Code run on. T3 Code's version is under Updates. */
function ThisComputer({ s }: { s: Settings }) {
  const t = useT();
  const { state, retry } = useEnvironment();
  const botsRoot = useApp((s) => s.botsRoot);
  const connection = useApp((s) => s.connection);
  return (
    <>
      {state.kind === "error" && <EnvironmentError retry={retry} />}
      <Group title={t("settings.machines.thisComputer")}>
        <Row title={state.kind === "ready" ? state.value.label : "Server"} desc={t("settings.computer.serverDesc")}>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <HostResourcesBadge />
            <span className={clsx("shrink-0 rounded-full px-2.5 py-1 text-[12px]", connection === "open" ? "bg-success/15 text-success" : "bg-attention/15 text-attention")}>{connection === "open" ? t("common.connected") : connection === "connecting" ? "Connecting" : t("common.disconnected")}</span>
          </div>
        </Row>
        <Row title={t("settings.computer.botsFolder")} desc={botsRoot || t("common.notReported")} />
      </Group>
      <RemoteDesktop desktop={s.desktop ?? null} />
    </>
  );
}

/** A desktop the Bots share (for example noVNC), shown in the Computer view instead of T3's browser. */
function RemoteDesktop({ desktop }: { desktop: Settings["desktop"] }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const [url, setUrl] = useState(desktop?.url ?? "");
  const [howTo, setHowTo] = useState(desktop?.howTo ?? "");
  useEffect(() => { setUrl(desktop?.url ?? ""); setHowTo(desktop?.howTo ?? ""); }, [desktop?.url, desktop?.howTo]);
  const changed = url.trim() !== (desktop?.url ?? "") || howTo.trim() !== (desktop?.howTo ?? "");
  return (
    <Group title={t("settings.computer.remoteDesktopTitle")}>
      <div className="space-y-3 px-4 py-3.5 text-[13px]">
        <p className="text-muted">{t("settings.computer.remoteDesktopDesc")}</p>
        <input aria-label="Remote desktop address" type="url" inputMode="url" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://my-server.ts.net:6080/vnc.html?autoconnect=1&resize=scale" className="h-9 w-full rounded-lg border border-line bg-elevated px-2.5 outline-none" />
        <textarea aria-label="How Bots drive the remote desktop" value={howTo} onChange={(e) => setHowTo(e.target.value)} rows={4} placeholder="How Bots drive it, e.g. Chrome over CDP at http://127.0.0.1:9333; other apps with DISPLAY=:20 xdotool and scrot." className="w-full rounded-lg border border-line bg-elevated px-2.5 py-2 outline-none" />
        <div className="flex gap-2">
          <Pill variant="soft" disabled={!url.trim() || !changed} onClick={() => void save({ desktop: { url: url.trim(), howTo: howTo.trim() } })}>{t("common.save")}</Pill>
          {desktop && <Pill variant="soft" onClick={() => void save({ desktop: null })}>{t("settings.computer.useT3Browser")}</Pill>}
        </div>
      </div>
    </Group>
  );
}

/** Settings → Bots: every Bot and its folder; projects can become Bots here, and Bots made from projects can turn back. */
function BotsPane() {
  const t = useT();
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
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">{t("settings.bots.adoptProjectTitle")}</span><span className="mt-0.5 block text-[13px] text-muted">{t("settings.bots.adoptProjectDesc")}</span></span>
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
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">{t("bots.archive.importButton")}</span><span id={importDescription} className="mt-0.5 block text-[13px] leading-5 text-muted">{t("bots.archive.importDesc")}</span></span>
          <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted" />
        </button>
      </Group>
      <Group title={t("settings.bots.yourBots")}>
        {list.length === 0 ? <Row title="No Bots yet" /> : list.map((bot) => (
          <div key={bot.slug} className="settings-bot-row flex items-center gap-3 px-5 py-3">
            <span className="grid size-8 shrink-0 place-items-center overflow-hidden"><Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={32} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[14.5px]"><span className="truncate">{bot.name}</span>{bot.adopted && <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11.5px] text-muted">{t("settings.bots.fromProjectBadge")}</span>}</div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={bot.workspaceRoot}>{bot.workspaceRoot}</div>
            </div>
            {bot.adopted && <Pill variant="soft" onClick={() => openDialog({ kind: "delete-bot", slug: bot.slug })}>{t("nav.turnBackIntoProject")}</Pill>}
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
