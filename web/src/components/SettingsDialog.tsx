import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { Bell, Bot as BotIcon, ChevronDown, ChevronRight, Download, FlaskConical, Gauge, Globe, LayoutGrid, Library, Mic, Network, Palette, Search, Settings as Gear, Shield, Sparkles, UserRound, Vault, X } from "lucide-react";
import { LOCALE_LIST, useLocale, useT, type MessageKey } from "../i18n";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import type { Settings } from "../lib/types";
import { useGrokBotUi } from "../lib/useUiStyle";
import { openDialog, saveSettings, toast, useApp } from "../store";
import { AppsPane } from "./AppsPane";
import { MachinesPane } from "./MachinesPane";
import { UpdatesPane, useUpdateNotice } from "./RemoteAccess";
import { RemoteAccessPane } from "./RemoteAccessPane";
import { Group } from "./SettingsParts";
import { SkillsView } from "./SkillsView";
import { UsagePanel } from "./UsagePanel";
import { useUsagePeak } from "./useUsagePeak";
import { VaultPane } from "./Vault";
import { ProviderUsageLimits } from "./ProviderUsageLimits";
import { HermesSettingsPane } from "../hermes/HermesSettings";
import { IconButton, Modal, Spinner } from "./ui";
import { GeneralPane, GrokGeneralPane } from "./settings/GeneralPane";
import { BotsPane, ModelRows } from "./settings/ModelsBotsPane";
import { PermissionsPane } from "./settings/PermissionsPane";
import { PANE_KEYWORDS, SettingsSave, useSignOut, type SaveSettings } from "./settings/SettingsContext";
import { AccountPane, AppearancePane, BetaPane, NotificationsPane, T3Version, ThisComputer, VoicePane, appearanceSummary } from "./settings/SystemPanes";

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
    { id: "hermes", labelKey: "settings.pane.hermes", icon: <Sparkles size={16} /> },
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
/** Panes that only mean something with a T3 Code backend; hidden in Hermes-only mode. */
const T3_ONLY_PANES = new Set(["machines"]);
function usePaneGroups(): Pane[][] {
  const t3 = !useApp((s) => s.needsT3Setup);
  return t3 ? PANE_GROUPS : PANE_GROUPS.map((group) => group.filter((p) => !T3_ONLY_PANES.has(p.id)));
}
const GROKBOT_PRIMARY_IDS = ["general", "account", "usage", "bots", "permissions", "vault"] as const;
const GROKBOT_PRIMARY_SET = new Set<string>(GROKBOT_PRIMARY_IDS);
const GROKBOT_PRIMARY_PANES: Pane[] = GROKBOT_PRIMARY_IDS.map((id) => PANES.find((p) => p.id === id)!).filter(Boolean);
const GROKBOT_MORE_PANES: Pane[] = PANES.filter((p) => !GROKBOT_PRIMARY_SET.has(p.id));
/** Panes that were folded into others; links elsewhere in the app may still name them. */
const MOVED_PANES: Record<string, string> = { computer: "machines", "usage-stats": "general", timezone: "general", mcp: "apps" };

function matchesPaneQuery(p: Pane, rawQuery: string, t: ReturnType<typeof useT>) {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = `${p.id} ${t(p.labelKey)} ${p.id === "bots" ? "bot" : ""} ${PANE_KEYWORDS[p.id] ?? ""}`.toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

const mobileQuery = () => (typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_LAYOUT_QUERY) : null);
function useMobileLayout() {
  return useSyncExternalStore((changed) => {
    const query = mobileQuery();
    query?.addEventListener("change", changed);
    return () => query?.removeEventListener("change", changed);
  }, () => mobileQuery()?.matches ?? false);
}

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
  const [navQuery, setNavQuery] = useState("");
  useEffect(() => {
    if (!GROKBOT_PRIMARY_SET.has(pane)) setMoreNavOpen(true);
  }, [pane]);
  const navigatePane = (settingsPane: string) => {
    if (pane === "overview") overviewScroll.current = content.current?.scrollTop ?? 0;
    useApp.setState({ settingsPane });
  };
  useLayoutEffect(() => {
    if (pane === "overview" && previousPane.current !== "overview" && content.current) content.current.scrollTop = overviewScroll.current;
    previousPane.current = pane;
  }, [pane]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const save: SaveSettings = async (patch) => {
    setPending(true);
    setError("");
    try {
      await saveSettings(patch);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t("settings.saveError");
      setError(message);
      toast(message);
      return false;
    } finally { setPending(false); }
  };
  const paneGroups = usePaneGroups();
  const visiblePanes = paneGroups.flat();
  const visiblePaneIds = new Set(visiblePanes.map((p) => p.id));
  const visibleGrokPrimary = GROKBOT_PRIMARY_PANES.filter((p) => visiblePaneIds.has(p.id));
  const visibleGrokMore = GROKBOT_MORE_PANES.filter((p) => visiblePaneIds.has(p.id));
  const paneEntry = PANES.find((p) => p.id === pane);
  const paneTitle = pane === "bots" && grokBotUi ? "Bot" : paneEntry ? t(paneEntry.labelKey) : t("settings.title");
  const modalTitle = pane === "overview"
    ? <span className="sr-only">{t("settings.title")}</span>
    : paneTitle;
  const framelessDesktop = grokBotUi && !mobile;
  const filteredNavPanes = navQuery.trim() ? visiblePanes.filter((p) => matchesPaneQuery(p, navQuery, t)) : null;

  return (
    <SettingsSave.Provider value={save}>
      <Modal
        onClose={() => openDialog(null)}
        title={framelessDesktop ? undefined : modalTitle}
        label={paneTitle}
        initialFocus={grokBotUi ? content : undefined}
        onBack={mobile && pane !== "overview" ? () => navigatePane("overview") : undefined}
        className={`settings-modal ${framelessDesktop ? "settings-modal-grokbot h-[min(600px,86vh)] w-[min(820px,92vw)]" : "h-[min(640px,88vh)] w-[min(880px,94vw)]"} ${pane === "appearance" ? "settings-appearance" : ""}`}
      >
        <div className="relative flex h-full min-h-0 flex-col sm:flex-row">
          <nav aria-label={t("settings.categoriesAria")} className="settings-nav scroll-thin flex shrink-0 gap-1 overflow-x-auto border-b border-line p-2 pr-12 sm:block sm:w-[196px] sm:overflow-y-auto sm:border-r sm:border-b-0 sm:p-3">
            {grokBotUi ? (
              <>
                <div className="contents sm:flex sm:flex-col sm:gap-0.5">
                  {visibleGrokPrimary.map((p) => (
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
                    <div className="mt-1.5 flex flex-col gap-1">
                      {!mobile && (
                        <SettingsSearchInput
                          value={navQuery}
                          onChange={setNavQuery}
                          onSubmitFirst={() => { if (filteredNavPanes?.[0]) navigatePane(filteredNavPanes[0].id); }}
                          compact
                        />
                      )}
                      <div className="flex flex-col gap-0.5">
                        {filteredNavPanes ? (
                          filteredNavPanes.length > 0 ? filteredNavPanes.map((p) => (
                            <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                              className={clsx("flex h-8 shrink-0 items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                              <span className="text-muted">{p.icon}</span>{p.id === "bots" ? "Bot" : t(p.labelKey)}
                            </button>
                          )) : (
                            <p className="px-2.5 py-2 text-[12px] text-faint">No matching settings</p>
                          )
                        ) : (
                          visibleGrokMore.map((p) => (
                            <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                              className={clsx("flex h-8 shrink-0 items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                              <span className="text-muted">{p.icon}</span>{t(p.labelKey)}
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                {!mobile && (
                  <div className="mb-2.5 hidden sm:block">
                    <SettingsSearchInput
                      value={navQuery}
                      onChange={setNavQuery}
                      onSubmitFirst={() => { if (filteredNavPanes?.[0]) navigatePane(filteredNavPanes[0].id); }}
                    />
                  </div>
                )}
                {filteredNavPanes ? (
                  filteredNavPanes.length > 0 ? (
                    <div className="contents sm:flex sm:flex-col sm:gap-0.5">
                      {filteredNavPanes.map((p) => (
                        <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                          className={clsx("flex h-9 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-[14px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                          <span className="text-muted">{p.icon}</span>{t(p.labelKey)}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="hidden px-2.5 py-3 text-[12.5px] text-faint sm:block">No matching settings</p>
                  )
                ) : (
                  paneGroups.map((group, index) => (
                    <div key={index} className={clsx("contents sm:block", index > 0 && "sm:mt-2 sm:border-t sm:border-line sm:pt-2")}>
                      {group.map((p) => (
                        <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                          className={clsx("flex h-9 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-[14px] sm:w-full", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                          <span className="text-muted">{p.icon}</span>{t(p.labelKey)}
                        </button>
                      ))}
                    </div>
                  ))
                )}
              </>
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
            <div ref={content} key={pane} tabIndex={grokBotUi ? -1 : undefined} className={clsx("settings-content scroll-thin min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 outline-none", framelessDesktop ? "sm:px-7 sm:py-6" : "sm:px-8 sm:py-6")}>
              {framelessDesktop && (
                <h2 className="grok-settings-heading mb-5 text-[20px] font-medium tracking-[-0.01em] text-fg">{paneTitle}</h2>
              )}
              {!settings ? <div role="status" className="grid h-32 place-items-center"><Spinner /></div> : <fieldset disabled={pending} className="min-w-0">
                {pane === "overview" && <SettingsHome s={settings} onPane={navigatePane} />}
                {pane === "account" && <AccountPane s={settings} />}
                {pane === "general" && (grokBotUi ? <GrokGeneralPane s={settings} onPane={navigatePane} /> : <GeneralPane s={settings} />)}
                {pane === "voice" && <VoicePane />}
                {pane === "models" && <><Group><ModelRows s={settings} /></Group><div className="mt-4 empty:hidden"><ProviderUsageLimits /></div></>}
                {pane === "bots" && (grokBotUi ? <><Group title="Models"><ModelRows s={settings} /></Group><BotsPane /></> : <BotsPane />)}
                {pane === "skills" && <SkillsView mode="overview" />}
                {pane === "machines" && <><ThisComputer s={settings} /><MachinesPane save={save} /></>}
                {pane === "apps" && <AppsPane />}
                {pane === "hermes" && <HermesSettingsPane />}
                {pane === "permissions" && <PermissionsPane s={settings} />}
                {pane === "notifications" && <NotificationsPane />}
                {pane === "vault" && <VaultPane />}
                {pane === "access" && <RemoteAccessPane />}
                {pane === "updates" && <UpdatesPane t3={<T3Version />} />}
                {pane === "beta" && <BetaPane s={settings} />}
                {pane === "usage" && <UsagePanel />}
                {pane === "appearance" && <AppearancePane s={settings} />}
              </fieldset>}
            </div>
          </div>
        </div>
      </Modal>
    </SettingsSave.Provider>
  );
}

function SettingsSearchInput({
  value,
  onChange,
  onSubmitFirst,
  compact = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmitFirst?: () => void;
  compact?: boolean;
}) {
  return (
    <div className={clsx("settings-search flex items-center gap-2 rounded-[10px] border border-line bg-card/70 px-2.5 text-muted focus-within:border-line-strong focus-within:text-fg", compact ? "h-8 text-[12.5px]" : "h-9 text-[13.5px]")}>
      <Search size={compact ? 13 : 14} className="shrink-0 opacity-70" aria-hidden="true" />
      <input
        type="search"
        aria-label="Search settings"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.stopPropagation();
            onChange("");
          } else if (e.key === "Enter" && value.trim()) {
            e.preventDefault();
            onSubmitFirst?.();
          }
        }}
        placeholder="Search settings…"
        className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint"
      />
      {value && (
        <button
          type="button"
          aria-label="Clear settings search"
          onClick={() => onChange("")}
          className="settings-search-clear grid size-4 shrink-0 place-items-center rounded-full text-faint hover:bg-hover hover:text-fg"
        >
          <X size={11} />
        </button>
      )}
    </div>
  );
}

/** Phones' Settings home: the same panes as the desktop nav, with search and a summary beside each. */
function SettingsHome({ s, onPane: pane }: { s: Settings; onPane: (pane: string) => void }) {
  const t = useT();
  const grokBotUi = useGrokBotUi();
  const { locale } = useLocale();
  const [query, setQuery] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const timezone = s.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rules = s.rules.alwaysAsk.length + s.rules.allowWithoutAsking.length;
  const { signingOut, signOut } = useSignOut();
  const usagePeak = useUsagePeak();
  const paneGroups = usePaneGroups();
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
    hermes: { description: t("hermes.settings.add") },
    appearance: { detail: appearanceSummary(s, t) },
    notifications: { description: t("settings.notifications.desc") },
    access: { description: t("settings.remoteAccess.desc") },
    updates: { detail: update ? t("settings.updates.availableDetail", { version: update.version }) : undefined },
    beta: { description: t("settings.labs.desc") },
  };
  const visiblePanes = paneGroups.flat();
  const visiblePaneIds = new Set(visiblePanes.map((p) => p.id));
  const visibleGrokPrimary = GROKBOT_PRIMARY_PANES.filter((p) => visiblePaneIds.has(p.id));
  const visibleGrokMore = GROKBOT_MORE_PANES.filter((p) => visiblePaneIds.has(p.id));
  const labelFor = (p: Pane) => (p.id === "bots" && grokBotUi ? "Bot" : t(p.labelKey));
  const accountRow = (
    <button key="account" onClick={() => pane("account")} className="settings-home-row flex w-full items-center gap-3 px-5 py-4 text-left">
      <span className="grid size-10 shrink-0 place-items-center rounded-full border border-line-strong bg-app text-[18px] font-semibold">
        {(s.userName || t("common.you"))[0].toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14.5px]">{s.userName || t("common.you")}</span>
        <span className="mt-0.5 block text-[13px] text-muted">{t("settings.pane.account")}</span>
      </span>
      <ChevronRight size={20} className="shrink-0 text-muted" />
    </button>
  );

  const filtered = query.trim() ? visiblePanes.filter((p) => matchesPaneQuery(p, query, t)) : null;

  return (
    <div className="settings-home pt-16">
      <div className="mb-4">
        <SettingsSearchInput
          value={query}
          onChange={setQuery}
          onSubmitFirst={() => { if (filtered?.[0]) pane(filtered[0].id); }}
        />
      </div>

      {filtered ? (
        <Group>
          {filtered.length === 0 ? (
            <p className="px-5 py-4 text-[14px] text-muted">No matching settings</p>
          ) : (
            filtered.map((p) => p.id === "account"
              ? accountRow
              : <SettingsHomeLink key={p.id} title={labelFor(p)} {...summary[p.id]} onClick={() => pane(p.id)} />)
          )}
        </Group>
      ) : grokBotUi ? (
        <>
          <Group>{accountRow}</Group>
          <Group>
            {visibleGrokPrimary.filter((p) => p.id !== "account").map((p) => (
              <SettingsHomeLink key={p.id} icon={p.icon} title={labelFor(p)} {...summary[p.id]} onClick={() => pane(p.id)} />
            ))}
          </Group>
          <Group>
            <button
              type="button"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
              className="settings-home-row flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[14.5px]">More settings</span>
                <span className="mt-0.5 block text-[13px] leading-5 text-muted">Appearance, Models, Voice, Apps, Machines…</span>
              </span>
              {moreOpen ? <ChevronDown size={18} className="shrink-0 text-muted" /> : <ChevronRight size={18} className="shrink-0 text-muted" />}
            </button>
            {moreOpen && visibleGrokMore.map((p) => (
              <SettingsHomeLink key={p.id} icon={p.icon} title={labelFor(p)} {...summary[p.id]} onClick={() => pane(p.id)} />
            ))}
          </Group>
          <Group><SettingsHomeLink title={signingOut ? t("common.signingOut") : t("common.signOut")} disabled={signingOut} onClick={signOut} /></Group>
        </>
      ) : (
        <>
          {paneGroups.map((group, index) => (
            <Fragment key={index}>
              <Group>
                {group.map((p) => p.id === "account"
                  ? accountRow
                  : <SettingsHomeLink key={p.id} title={t(p.labelKey)} {...summary[p.id]} onClick={() => pane(p.id)} />)}
              </Group>
            </Fragment>
          ))}
          <Group><SettingsHomeLink title={signingOut ? t("common.signingOut") : t("common.signOut")} disabled={signingOut} onClick={signOut} /></Group>
        </>
      )}
    </div>
  );
}

function SettingsHomeLink({
  icon,
  title,
  description,
  detail,
  onClick,
  disabled = false,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  detail?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button disabled={disabled} onClick={onClick} className="settings-home-row flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover">
      {icon && <span className="shrink-0 text-muted">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block text-[14.5px]">{title}</span>
        {description && <span className="mt-0.5 block text-[13px] leading-5 text-muted">{description}</span>}
      </span>
      {detail && <span className="min-w-0 truncate text-[14px] text-muted">{detail}</span>}
      <ChevronRight size={18} className="shrink-0 text-muted" />
    </button>
  );
}
