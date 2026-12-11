import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { CalendarPlus, ChevronDown, ChevronLeft, Clock, Monitor, Plus, Settings, X } from "lucide-react";
import { Avatar } from "../Avatar";
import { IconButton, Switch } from "../ui";
import { openDialog, setDetailsOpen, useApp } from "../../store";
import { ComputerScreen, useBotTabs, useDesktop } from "../Computer";
import { Library } from "../Library";
import { DetailsInstructionsTab } from "./DetailsInstructionsTab";
import { DetailsMemoryTab } from "./DetailsMemoryTab";
import { DetailsOverviewTab } from "./DetailsOverviewTab";
import { changeRoutineEnabled, scheduleText } from "../../lib/routines";
import { saveVoiceSettings, voiceLang } from "../../lib/voiceChat";
import { useVoiceSettings } from "../voiceSettings";
import { useT } from "../../i18n";
import type { Bot, ScheduledTask } from "../../lib/types";

const HIDE_SUGGESTED_KEY = "threebot.grokbot.hideSuggested";

function readHideSuggested(): boolean {
  try {
    return localStorage.getItem(HIDE_SUGGESTED_KEY) === "1";
  } catch {
    return false;
  }
}

export function GrokBotDetailsPanel({
  bot,
  threadId,
  archived,
  identity,
  tasks,
  editing,
  draft,
  onStartEditName,
  onDraftChange,
  onCommitEdit,
  onOpenAvatar,
  onOpenSkills,
  onOpenRoutine,
  onCreateRoutine,
  onClose,
  desktopSkillsRef,
  mobileSkillsRef,
}: {
  bot: Bot;
  threadId: string | null;
  archived: boolean;
  identity: Pick<Bot, "name" | "shape" | "color" | "material" | "avatarImage" | "avatarPetdex">;
  tasks: ScheduledTask[];
  editing: "name" | "label" | null;
  draft: string;
  onStartEditName: () => void;
  onDraftChange: (next: string) => void;
  onCommitEdit: () => void;
  onOpenAvatar: () => void;
  onOpenSkills: (from: "desktop" | "mobile") => void;
  onOpenRoutine: (id: string) => void;
  onCreateRoutine: () => void;
  onClose: () => void;
  desktopSkillsRef: React.Ref<HTMLButtonElement>;
  mobileSkillsRef: React.Ref<HTMLButtonElement>;
}) {
  const t = useT();
  const tab = useApp((s) => s.detailsTab);
  const [manageOpen, setManageOpen] = useState(false);
  const [manageTab, setManageTab] = useState<"overview" | "instructions" | "memory">("overview");
  const [showAllRoutines, setShowAllRoutines] = useState(false);
  const [hideSuggested, setHideSuggested] = useState(readHideSuggested);

  // Sync external tab jumps (e.g. from Command Palette) into Grok Bot's Activity/Library/Manage views.
  useEffect(() => {
    if (tab === "instructions" || tab === "memory") {
      setManageOpen(true);
      setManageTab(tab);
    } else if (tab === "library") {
      setManageOpen(false);
    }
  }, [tab]);

  useEffect(() => {
    setManageOpen(false);
    setShowAllRoutines(false);
  }, [bot.slug]);

  const activeMainTab: "activity" | "library" = tab === "library" ? "library" : "activity";

  const toggleHideSuggested = () => {
    setHideSuggested(true);
    try {
      localStorage.setItem(HIDE_SUGGESTED_KEY, "1");
    } catch {
      // Ignore storage failures.
    }
  };

  if (manageOpen) {
    return (
      <>
        <div className="grok-details-header flex h-[48px] shrink-0 items-center justify-between px-3">
          <IconButton
            onClick={() => {
              setManageOpen(false);
              if (tab === "instructions" || tab === "memory") useApp.setState({ detailsTab: "details" });
            }}
            title={t("common.back")}
            aria-label={t("common.back")}
          >
            <ChevronLeft size={18} />
          </IconButton>
          <span className="text-[14px] font-medium text-fg">Manage {identity.name}</span>
          <IconButton onClick={onClose} title={t("common.hideDetails")} aria-label={t("common.hideDetails")}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="details-content scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          <div className="mb-4 flex justify-center gap-1" role="tablist" aria-label="Manage Bot sections">
            {(
              [
                ["overview", "General"],
                ["instructions", t("bots.tabs.instructions")],
                ["memory", t("bots.tabs.memory")],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={manageTab === id}
                onClick={() => setManageTab(id)}
                className={clsx(
                  "rounded-full px-3 py-1 text-[13px] font-medium transition-colors",
                  manageTab === id ? "bg-active text-fg" : "text-muted hover:text-fg",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {manageTab === "overview" && (
            <DetailsOverviewTab
              bot={bot}
              threadId={threadId}
              archived={archived}
              tasks={tasks}
              showRoutines={false}
              desktopSkillsRef={desktopSkillsRef}
              mobileSkillsRef={mobileSkillsRef}
              onOpenSkills={onOpenSkills}
              onOpenRoutines={() => setManageOpen(false)}
              onOpenRoutine={onOpenRoutine}
              onCreateRoutine={onCreateRoutine}
            />
          )}
          {manageTab === "instructions" && <DetailsInstructionsTab bot={bot} />}
          {manageTab === "memory" && <DetailsMemoryTab bot={bot} />}
        </div>
      </>
    );
  }

  const visibleTasks = showAllRoutines ? tasks : tasks.slice(0, 5);
  const hiddenCount = Math.max(0, tasks.length - visibleTasks.length);

  return (
    <>
      <div className="grok-details-header flex h-[48px] shrink-0 items-center justify-between px-3">
        <IconButton
          onClick={() => setDetailsOpen(false)}
          title={t("common.back")}
          aria-label={t("common.back")}
          className="grok-details-mobile-back hidden"
        >
          <ChevronLeft size={20} />
        </IconButton>
        <IconButton
          onClick={() => {
            setManageTab("overview");
            setManageOpen(true);
          }}
          title={`Manage ${identity.name}`}
          aria-label={`Manage ${identity.name}`}
          className="grok-details-manage"
        >
          <Settings size={16} />
        </IconButton>
        <IconButton onClick={onClose} title={t("common.hideDetails")} aria-label={t("common.hideDetails")} className="grok-details-close">
          <X size={16} />
        </IconButton>
      </div>

      <div className="details-content scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        <div className="grok-details-profile flex flex-col items-center pt-1 pb-4">
          <button
            type="button"
            disabled={archived || threadId !== bot.mainThreadId}
            onClick={onOpenAvatar}
            title={t("bots.avatar.changeTitle")}
            className="rounded-full transition-transform enabled:hover:scale-105"
          >
            <Avatar
              shape={identity.shape}
              color={identity.color}
              material={identity.material}
              picture={identity.avatarImage}
              petdex={identity.avatarPetdex}
              size={64}
            />
          </button>
          {editing === "name" ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              onBlur={onCommitEdit}
              onKeyDown={(e) => e.key === "Enter" && onCommitEdit()}
              className="mt-2.5 w-full bg-transparent text-center text-[16px] font-medium outline-none"
            />
          ) : (
            <button
              type="button"
              disabled={archived || threadId !== bot.mainThreadId}
              onClick={onStartEditName}
              className="mt-2.5 max-w-full rounded-lg px-2 text-[16px] font-medium [overflow-wrap:anywhere] enabled:hover:bg-hover"
            >
              {identity.name}
            </button>
          )}
        </div>

        <div className="grok-details-tabs mb-5 flex justify-center gap-1" role="tablist" aria-label={t("bots.tabs.aria")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeMainTab === "activity"}
            onClick={() => useApp.setState({ detailsTab: "details" })}
            className={clsx(
              "grok-details-tab rounded-full px-3 py-1 text-[13px] font-medium transition-colors",
              activeMainTab === "activity" ? "bg-active text-fg" : "text-muted hover:text-fg",
            )}
          >
            Activity
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMainTab === "library"}
            onClick={() => useApp.setState({ detailsTab: "library" })}
            className={clsx(
              "grok-details-tab rounded-full px-3 py-1 text-[13px] font-medium transition-colors",
              activeMainTab === "library" ? "bg-active text-fg" : "text-muted hover:text-fg",
            )}
          >
            {t("bots.tabs.library")}
          </button>
        </div>

        {activeMainTab === "library" ? (
          <Library bot={bot} />
        ) : (
          <div className="grok-activity-stack flex flex-col gap-5">
            {/* Routines */}
            {!archived && (
              <section>
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[12px] text-muted">{t("bots.routines.title")}</span>
                  {bot.projectId && (
                    <button
                      type="button"
                      onClick={onCreateRoutine}
                      aria-label="New routine"
                      title="New routine"
                      className="grid size-5 place-items-center rounded-md text-faint opacity-70 transition-colors hover:bg-hover hover:text-fg hover:opacity-100"
                    >
                      <Plus size={13} />
                    </button>
                  )}
                </div>
                <div className="grok-panel-card overflow-hidden rounded-[14px]">
                  {visibleTasks.length === 0 ? (
                    <button
                      type="button"
                      disabled={!bot.projectId}
                      onClick={onCreateRoutine}
                      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
                    >
                      <Clock size={15} className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-fg">Create a routine</span>
                        <span className="block truncate text-[12px] text-muted">Ask {identity.name} to run recurring tasks</span>
                      </span>
                    </button>
                  ) : (
                    <>
                      {visibleTasks.map((task) => (
                        <GrokRoutineRow key={task.id} task={task} onOpen={() => onOpenRoutine(task.id)} />
                      ))}
                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowAllRoutines(true)}
                          className="w-full border-t border-line py-2 text-center text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-fg"
                        >
                          Show more
                        </button>
                      )}
                    </>
                  )}
                </div>
              </section>
            )}

            {/* Suggested */}
            {!hideSuggested && !archived && (
              <section>
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[12px] text-muted">Suggested</span>
                  <button
                    type="button"
                    onClick={toggleHideSuggested}
                    className="text-[12px] text-muted transition-colors hover:text-fg"
                  >
                    Hide
                  </button>
                </div>
                <div className="grok-panel-card overflow-hidden rounded-[14px]">
                  <button
                    type="button"
                    onClick={onCreateRoutine}
                    className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-[13px] text-fg transition-colors hover:bg-hover"
                  >
                    <CalendarPlus size={15} className="shrink-0 text-muted" />
                    <span className="truncate">Set up a recurring routine</span>
                  </button>
                </div>
              </section>
            )}

            {/* Computer */}
            <section>
              <div className="mb-1.5 px-1 text-[12px] text-muted">{t("bots.tabs.computer")}</div>
              <GrokComputerCard bot={bot} />
            </section>

            {/* Voice chat */}
            <section>
              <div className="mb-1.5 px-1 text-[12px] text-muted">Voice chat</div>
              <GrokVoiceCard />
            </section>
          </div>
        )}
      </div>
    </>
  );
}

function GrokRoutineRow({ task, onOpen }: { task: ScheduledTask; onOpen: () => void }) {
  const timezone = useApp((s) => s.settings?.timezone ?? "");
  const [pending, setPending] = useState(false);
  const toggle = async (enabled: boolean) => {
    if (pending) return;
    setPending(true);
    try {
      await changeRoutineEnabled(task, enabled);
    } finally {
      setPending(false);
    }
  };
  const subtitle = !task.enabled ? "Paused" : scheduleText(task, timezone);
  return (
    <div className="grok-routine-row flex items-center gap-2.5 px-3 py-2.5">
      <Clock size={15} className="shrink-0 text-muted" />
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[13px] font-medium leading-[18px] text-fg">{task.title}</span>
        <span className="block truncate text-[12px] leading-[16px] text-muted">{subtitle}</span>
      </button>
      <span className={pending ? "opacity-50" : ""}>
        <Switch
          checked={task.enabled}
          disabled={pending}
          busy={pending}
          onChange={(v) => void toggle(v)}
          label={`Routine enabled: ${task.title}`}
        />
      </span>
    </div>
  );
}

function GrokComputerCard({ bot }: { bot: Bot }) {
  const desktop = useDesktop();
  const tabs = useBotTabs(desktop ? null : bot.mainThreadId);
  const activeTab = tabs && tabs.length > 0 ? tabs[tabs.length - 1] : null;
  const awake = Boolean(desktop || activeTab);
  return (
    <button
      type="button"
      onClick={() => openDialog({ kind: "computer", slug: bot.slug })}
      className="grok-panel-card flex w-full items-center justify-between gap-3 rounded-[14px] px-3 py-2.5 text-left transition-colors hover:bg-hover"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium leading-[18px] text-fg">Bot&apos;s computer</span>
        <span className="block truncate text-[12px] leading-[16px] text-muted">{awake ? "Awake" : "Asleep"}</span>
      </span>
      <span className="grok-computer-thumb relative grid h-[32px] w-[48px] shrink-0 place-items-center overflow-hidden rounded-[8px]">
        {activeTab && bot.mainThreadId ? (
          <ComputerScreen threadId={bot.mainThreadId} tabId={activeTab.tabId} interactive={false} className="pointer-events-none size-full" />
        ) : desktop ? (
          <Monitor size={14} className="text-muted opacity-80" />
        ) : (
          <Avatar shape={bot.shape} color="gray" size={18} state="sleeping" still className="opacity-70" />
        )}
      </span>
    </button>
  );
}

function GrokVoiceCard() {
  const settings = useVoiceSettings();
  const [voices, setVoices] = useState<string[]>([]);
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const read = () => {
      const langPrefix = voiceLang(settings).split("-")[0]?.toLowerCase() ?? "en";
      const list = window.speechSynthesis
        .getVoices()
        .filter((v) => !langPrefix || v.lang.toLowerCase().startsWith(langPrefix))
        .map((v) => v.name)
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .slice(0, 12);
      setVoices(list);
    };
    read();
    window.speechSynthesis.addEventListener?.("voiceschanged", read);
    return () => window.speechSynthesis.removeEventListener?.("voiceschanged", read);
  }, [settings.lang]);

  const currentVoice = settings.voice ?? "";
  const voiceOptions = useMemo(() => {
    const list = [...voices];
    if (currentVoice && !list.includes(currentVoice)) list.unshift(currentVoice);
    return list;
  }, [voices, currentVoice]);

  return (
    <div className="grok-panel-card flex items-center justify-between gap-2 rounded-[14px] px-3 py-2.5">
      <span className="text-[13px] text-fg">Voice</span>
      <span className="relative inline-flex max-w-[140px] items-center">
        <select
          aria-label="Voice"
          value={currentVoice}
          onChange={(e) => saveVoiceSettings({ voice: e.target.value || null })}
          className="grok-voice-select max-w-full cursor-pointer appearance-none bg-transparent pr-4 text-right text-[13px] text-muted outline-none hover:text-fg"
        >
          <option value="">System</option>
          {voiceOptions.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <ChevronDown size={13} aria-hidden="true" className="pointer-events-none absolute right-0 text-muted" />
      </span>
    </div>
  );
}
