import { createContext, memo, useCallback, useContext, useEffect, useEffectEvent, useId, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef } from "react";
import clsx from "clsx";
import { defaultUrlTransform, type ExtraProps } from "react-markdown";
import { ArrowDown, ArrowUp, AudioLines, ChevronLeft, Eraser, Globe, MessageCircle, Mic, Monitor, PanelRight, Square, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { botTextColor, bubbleColors } from "../lib/character";
import { BotMention, BotEvent } from "./BotMention";
import { BotExchange } from "./BotExchange";
import { ApprovalCard, AutomatedCard, DateSep, ErrorLine, EventLine, FileCard, MessageTime, PageCard, QuestionCard, RoutineReportLine, SecretCard, SubagentCard, ToolImage, useBotsByThread } from "./Cards";
import { WorkspaceFileContext, WorkspaceMessageImage, WorkspaceResourceViewer } from "./WorkspaceResource";
import { workspaceFilePath, workspaceLinkPath } from "../lib/workspaceLinks";
import { fileGlyphKind, fileTypeLabel, messageFileLinks, soloFileLinkParagraph, soloMarkdownLink, aboutFilePrompt } from "../lib/fileCards";
import { FileCard as DocumentCard } from "./FileCard";
import { MessageFileStack } from "./MessageFileStack";
import { RichMarkdown } from "./RichMarkdown";
import { BoardItemChip } from "./Projects";
import { parseItemLink } from "../lib/projects";
import { ChatMessageActions } from "./ChatMessageActions";
import { ChatAttachmentList, PendingAttachments } from "./ChatAttachments";
import { ComposerActions, type ComposerAction } from "./ComposerActions";
import { MessageImages } from "./ImageViewer";
import { ExecutorConnectCard } from "./ExecutorConnectCard";
import { useVoiceSettings, VoiceDock, voiceChatSupported } from "./VoiceDock";
import { requestMicrophone, readVoiceSettings, voiceLang } from "../lib/voiceChat";
import { appendDictation, dictationEngine, speechLanguage, speechProblem, speechStatus, SPEECH_SAMPLE_RATE, startRecording, transcribe, type Recording } from "../lib/t3Speech";
import { cloudTranscription, PROVIDER_LABELS, transcribeInCloud } from "../lib/cloudSpeech";
import { startLiveDictation, type LiveDictation } from "../lib/cloudLive";
import { isExecutorUrl } from "../lib/executor";
import { IconButton, Spinner } from "./ui";
import { ActivityAvatar, useReportLocalActivity } from "./ActivityAvatar";
import { canStartFresh, openDialog, botStatus, conversationStatus, loadOlderMessages, loadThreadMeta, selectThread, sendMessage, setDetailsOpen, startSideChat, toast, useApp, useProjectsOn, watchThread } from "../store";
import { threadKey, threadTarget } from "../lib/t3";
import { MachineBadge } from "./MachineBadge";
import { loadedRunFloor, runOrdinal, supplementSubagents, threadIdentity, threadLink } from "../lib/threadFamily";
import { parseThreadLink } from "../lib/botMessages";
import { useLocalCalendar } from "../lib/messageTime";
import { buildEntries, isActiveRun, modelSwitches, workingPhrases, type Entry } from "../lib/transcript";
import { ownConversationRoutines, readRoutineReports, reportKey, type RoutineReport } from "../lib/routineReports";
import { threadMode } from "../lib/routines";
import { getTriggerDisplayModelName } from "../lib/modelTraits";
import { canStartSideChat, parseSideCommand } from "../lib/sideChats";
import { SideChatPill, SideChatSheet } from "./SideChat";
import type { Bot } from "../lib/types";
import { composerFocusBehavior, isClearCommand, listNewline, MOBILE_CHAT_QUERY, replaceText, splitBubbles } from "../lib/chatBehavior";
import { chatDraft } from "../lib/chatDrafts";
import { citation, parseReply, replyLabel, withReply } from "../lib/reply";
import { activeWork, messageCommand, useRuntimeWork, useWorkCommand } from "../lib/runtimeApi";
import { QueuedWork, WorkFeedback } from "./QueuedWork";
import { PlanMessage, PlanItemMessage } from "./PlanMessage";
import { GoalCard } from "./GoalCard";
import { TaskChanges } from "./TaskChanges";
import { ChildApprovals, ForceStop } from "./RunControls";
import { BotThreadsCard } from "./BotThreads";
import { MentionMenu } from "./MentionMenu";
import { UserMessageText } from "./UserMessageText";
import { activeMentionQuery, mentionCaret, mentionEdit, mentionSuggestions, type MentionBot } from "../lib/mentionMenu";
import { useChatScroll } from "../lib/chatScroll";
import "../mobile-chat.css";

const ConversationWork = memo(function ConversationWork({ threadId, readOnly }: { threadId: string; readOnly: boolean }) {
  const state = useRuntimeWork(threadId);
  return <>
    <QueuedWork state={state} />
    {state.plans.slice(-3).map(plan => <ArtifactPlan key={plan.id} threadId={threadId} plan={plan} />)}
    <GoalCard threadId={threadId} state={state} readOnly={readOnly} />
    {/* Keyed so a PR linked in two threads gets fresh chip state (read, hide rule, timer) per thread. */}
    <TaskChanges key={threadId} state={state} />
    {state.error && <p className="my-2 text-[12px] text-muted" role="status">Task details unavailable. Reconnect to refresh.</p>}
  </>;
});

const ArtifactPlan = memo(function ArtifactPlan({ threadId, plan }: { threadId: string; plan: Parameters<typeof PlanMessage>[0]["plan"] & { runId?: string } }) {
  const inTranscript = useApp(s => Object.values(s.threadData[threadId]?.items ?? {}).some(item => (item.type === "todo_list" || item.type === "proposed_plan") && item.planId === plan.id));
  // A plan from a run older than the loaded rows belongs to history not shown yet.
  const beforeLoaded = useApp(s => {
    const data = s.threadData[threadId];
    const floor = data ? loadedRunFloor(Object.values(data.items), data.runs, data.hasMoreHistory === true) : null;
    return floor !== null && (runOrdinal(plan.runId, data?.runs) ?? Infinity) < floor;
  });
  return inTranscript || beforeLoaded ? null : <PlanMessage plan={plan} />;
});

function StopAllButton({ threadId }: { threadId: string }) {
  const state = useRuntimeWork(threadId);
  const shell = useApp(s => s.threads[threadId]);
  const action = useWorkCommand(`${threadId}:${shell?.activeRunId}:${shell?.pendingRuntimeRequest?.id}:${state.runs.filter(run => ["preparing", "running", "starting", "waiting"].includes(run.status)).map(run => `${run.id}:${run.status}`).join(",")}:${state.background}`);
  return <div className="composer-stop relative"><IconButton disabled={action.disabled} onClick={() => void action.send({ type: "thread.stop", threadId, stopDelegatedTasks: true })} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title="Stop" aria-label="Stop"><Square size={13} fill="currentColor" /></IconButton>{action.state === "error" && <div className="absolute right-0 bottom-full z-20 w-52 rounded-xl bg-elevated p-2 shadow-lg"><WorkFeedback action={action} /></div>}</div>;
}

export function Chat({ bot, threadId = bot.mainThreadId, onBack, embedded = false }: { bot: Bot; threadId?: string | null; onBack?: () => void; embedded?: boolean }) {
  useEffect(() => (threadId ? watchThread(threadId) : undefined), [threadId]);
  const data = useApp((s) => (threadId ? s.threadData[threadId] : undefined));
  const offline = useApp((s) => s.offline);
  const shell = useApp((s) => (threadId ? s.threads[threadId] : undefined));
  const threads = useApp((s) => s.threads);
  const identity = threadId ? threadIdentity(bot, threadId, threads) : bot;
  const isChild = !!threadId && threadId !== bot.mainThreadId;
  const tasks = useApp((s) => s.tasks);
  const bots = useApp((s) => s.bots);
  const routineRecords = useApp((s) => s.routineAlerts);
  // Routines that run in their own conversation leave one line each here; the latest few only.
  const ownRoutines = useMemo(() => ownConversationRoutines(bot, tasks, threads, Object.values(bots), routineRecords), [bot, tasks, threads, bots, routineRecords]);
  // The threads' run state is part of the key: T3 marks the task done once the prompt is sent, before the reply.
  const ownRoutineKey = ownRoutines.map((task) => reportKey(task, task.threadId ? threads[task.threadId] : undefined)).join("|");
  const [routineReports, setRoutineReports] = useState<RoutineReport[]>([]);
  // A new-thread dispatch is recorded before its conversation exists in history. Retry that one
  // read a handful of times while the chat is open instead of leaving a permanent "not found".
  const [routineRetry, setRoutineRetry] = useState(0);
  useEffect(() => { setRoutineRetry(0); }, [ownRoutineKey]);
  useEffect(() => {
    if (threadId !== bot.mainThreadId || ownRoutines.length === 0) { setRoutineReports([]); return; }
    let live = true;
    readRoutineReports(bot, tasks, threads, Object.values(bots), routineRecords).then((reports) => { if (live) setRoutineReports(reports); }).catch(() => { if (live) setRoutineReports([]); });
    return () => { live = false; };
  }, [bot.slug, bot.mainThreadId, threadId, ownRoutineKey, routineRetry]);
  const unresolvedNewThread = routineReports.some((report) => report.threadId === null && report.state === "unavailable"
    && report.summary === "A run was dispatched, but its conversation could not be found."
    && ownRoutines.some((task) => task.id === report.id && threadMode(task) === "new_thread"));
  useEffect(() => {
    if (!unresolvedNewThread || routineRetry >= 10) return;
    const timer = window.setTimeout(() => setRoutineRetry((count) => count + 1), 6_000);
    return () => window.clearTimeout(timer);
  }, [unresolvedNewThread, routineRetry, ownRoutineKey]);
  const detailsOpen = useApp((s) => s.detailsOpen);
  const exchangeBotSlug = useApp((s) => s.exchangeBotSlug);
  const exchangeBot = useApp((s) => exchangeBotSlug ? s.bots[exchangeBotSlug] ?? s.historicalBots[exchangeBotSlug] : undefined);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const settings = useApp((s) => s.settings);
  const botsByThread = useBotsByThread();
  const vault = useApp((s) => s.vault);
  const vaultSites = useMemo(() => Object.fromEntries((vault ?? []).flatMap((i) => (i.type === "login" ? [[i.id, i.domain || i.title]] : []))), [vault]);
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [voiceChat, setVoiceChat] = useState(false);
  const voiceCalls = useApp((s) => (threadId ? s.threadMeta?.[threadId]?.voiceCalls : undefined));
  useEffect(() => {
    setVoiceChat(false);
    if (!threadId) return;
    void loadThreadMeta(threadId);
    const refresh = () => { if (document.visibilityState === "visible") void loadThreadMeta(threadId); };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [threadId]);

  const items = useMemo(() => {
    const loaded = Object.values(data?.items ?? {});
    return supplementSubagents(loaded, Object.values(data?.subagents ?? {}), threadId ?? "", loadedRunFloor(loaded, data?.runs ?? {}, data?.hasMoreHistory === true));
  }, [data?.items, data?.subagents, data?.runs, data?.hasMoreHistory, threadId]);
  const providers = useApp((s) => s.providers);
  const sideChat = useApp((s) => s.sideChat);
  const runs = useMemo(() => Object.values(data?.runs ?? {}), [data?.runs]);
  const switches = useMemo(() => modelSwitches(runs, (selection) => {
    const provider = providers.find((p) => p.instanceId === selection.instanceId);
    const model = provider?.models.find((m) => m.slug === selection.model);
    return model ? getTriggerDisplayModelName(model, provider?.driver) : selection.model;
  }), [runs, providers]);
  const timeZone = useLocalCalendar();
  const entries = useMemo(() => buildEntries(items, { bot, botsByThread, tasks, requests: data?.requests ?? {}, vaultSites, voiceCalls, modelSwitches: switches, routineReports }), [items, bot, botsByThread, tasks, data?.requests, vaultSites, voiceCalls, switches, routineReports, timeZone]);
  const activeRun = runs.filter(run => isActiveRun(run) && run.status !== "queued").sort((a, b) => b.ordinal - a.ordinal)[0];
  // A stale paint is history: it cannot say a run is going on right now.
  const working = Boolean(activeRun) && !shell?.pendingRuntimeRequest && data?.stale !== true;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!working) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 3500);
    return () => window.clearInterval(t);
  }, [working]);
  const phrases = working ? workingPhrases(items, activeRun?.id ?? null) : [];
  const phrase = activeRun?.status === "preparing" ? "Getting ready…" : phrases.length ? phrases[tick % phrases.length] : "";
  const status = isChild && threadId ? conversationStatus(threadId) : botStatus(bot);
  // A page that is not live says so where the Bot's status goes. "Offline" is only claimed when the
  // browser says so or a live socket went away; otherwise the rows are simply a saved copy.
  const statusText = offline
    ? (data?.stale ? "Offline · Saved copy" : "Offline")
    : data?.stale ? "Saved copy" : statusLine(status);

  const { scroller, showJump, onScrollCapture, onUserScrollIntent, visibleEntries, hiddenCount, loadEarlier } = useChatScroll({ threadKey: threadId ?? `bot:${bot.slug}`, loaded: data?.loaded === true, entries });
  // Only the latest messages are mounted, so the day they open on can have its divider further up.
  const openDay = visibleEntries[0]?.kind === "date" ? undefined : entries.slice(0, hiddenCount).findLast((e) => e.kind === "date");
  // Older rows of a bounded thread come from T3 page by page; reveal them once they've rendered as hidden entries.
  const [olderLoading, setOlderLoading] = useState(false);
  const [revealOlder, setRevealOlder] = useState<string | null>(null);
  const [stuckThread, setStuckThread] = useState<string | null>(null);
  useEffect(() => { if (revealOlder && revealOlder === threadId && hiddenCount > 0) { setRevealOlder(null); loadEarlier(); } }, [revealOlder, threadId, hiddenCount, loadEarlier]);
  const showEarlier = () => {
    if (hiddenCount > 0) return loadEarlier();
    if (!threadId || olderLoading) return;
    setOlderLoading(true);
    void loadOlderMessages(threadId).then((added) => { setRevealOlder(added ? threadId : null); setStuckThread(added ? null : threadId); }).finally(() => setOlderLoading(false));
  };
  // Scrolling up loads earlier messages before the top is reached. After a failed load, the button is there to try again.
  const earlierButton = useRef<HTMLButtonElement>(null);
  const loadAhead = useEffectEvent((seen: IntersectionObserverEntry[]) => { if (seen.at(-1)?.isIntersecting) showEarlier(); });
  useEffect(() => {
    if (!earlierButton.current || !showJump || olderLoading || stuckThread === threadId) return;
    const observer = new IntersectionObserver(loadAhead, { root: scroller.current, rootMargin: "2000px 0px 0px" });
    observer.observe(earlierButton.current);
    return () => observer.disconnect();
  }, [showJump, olderLoading, stuckThread, threadId, visibleEntries]);
  const workspace = useMemo(() => ({ workspaceRoot: bot.workspaceRoot, threadId, openFile: setOpenFile }), [bot.workspaceRoot, threadId]);
  // Ask in the conversation on screen (a side chat or child thread, not always the main one); a failed send must not vanish with the closed viewer.
  const askAboutFile = useCallback((fileName: string, text: string, path: string | null = null) => {
    if (!threadId) return;
    void sendMessage(bot.slug, aboutFilePrompt(fileName, path, text), [], threadId).catch((error: unknown) => toast(`Couldn't send your message: ${error instanceof Error ? error.message : String(error)}`));
  }, [bot.slug, threadId]);

  const greeting = data?.loaded && !entries.some((e) => e.kind === "user" || e.kind === "bot");
  const reply = (text: string) => chatDraft(bot, threadId).setReply(text);
  const citeTo = useRef<((quote: string) => void) | null>(null);
  const cite = (quote: string) => citeTo.current?.(quote);
  const voiceObservation = useMemo(() => {
    const lastUser = entries.findLastIndex((e) => e.kind === "user");
    const replies = entries.slice(lastUser + 1).flatMap((e) => (e.kind === "bot" && e.text ? [e] : []));
    return { replyId: replies.at(-1)?.id ?? null, replyText: replies.map((e) => e.text).join("\n\n"), working, waiting: !!shell?.pendingRuntimeRequest };
  }, [entries, working, shell?.pendingRuntimeRequest]);

  return (
    <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat">
      <div className="contents" inert={!!exchangeBot}>
      {!embedded && <header className="chat-header pointer-events-none absolute inset-x-0 top-0 z-10 flex h-[52px] items-center justify-center bg-gradient-to-b from-[var(--bg-chat)] from-50% to-transparent px-3">
        {(onBack || isChild) && (
          <IconButton onClick={isChild ? () => selectThread(bot, shell?.lineage.parentThreadId ?? bot.mainThreadId ?? threadId) : onBack} className="chat-back pointer-events-auto absolute left-2" aria-label={isChild ? "Back to parent thread" : "Back"}>
            <ChevronLeft size={24} />
          </IconButton>
        )}
        <button onClick={() => setDetailsOpen(!detailsOpen)} className="chat-title pointer-events-auto flex h-8 max-w-[55%] items-center gap-2 rounded-full border border-line bg-chat/80 pr-3.5 pl-1.5 backdrop-blur hover:bg-hover" title="View conversation details">
          <ActivityAvatar threadId={threadId} status={status} shape={identity.shape} color={identity.color} picture={identity.avatarImage} size={onBack ? 26 : 24} />
          <span className="chat-title-text min-w-0"><span className="chat-title-name flex min-w-0 items-center gap-1.5 text-[13.5px]"><span className="truncate">{identity.name}</span>{threadId && threadTarget(threadId).environmentId && <MachineBadge environmentId={threadTarget(threadId).environmentId!} />}</span>{statusText && <span className="chat-status block truncate text-[11px] text-muted">{statusText}</span>}</span>
        </button>
        <div className="pointer-events-auto absolute right-3 flex gap-1">
          <IconButton className="chat-computer" title="Open computer" onClick={() => openDialog({ kind: "computer", slug: bot.slug })}>
            <Monitor size={16} />
          </IconButton>
          {!detailsOpen && (
            <IconButton title="Show details" onClick={() => setDetailsOpen(true)}>
              <PanelRight size={16} />
            </IconButton>
          )}
        </div>
      </header>}

      <div
        ref={scroller}
        onScrollCapture={onScrollCapture}
        onWheelCapture={onUserScrollIntent}
        onPointerDownCapture={onUserScrollIntent}
        onTouchStartCapture={onUserScrollIntent}
        onKeyDownCapture={onUserScrollIntent}
        className="chat-scroller scroll-thin min-h-0 flex-1 overflow-y-auto"
      >
        <WorkspaceFileContext value={workspace}>
        <div className={clsx("chat-messages mx-auto flex w-full max-w-[960px] flex-col px-4 pb-4", embedded ? "pt-3" : "pt-16")}>
          {!data?.loaded && threadId && (data?.copyChecked && offline ? (
            // Nothing kept for this conversation, and no network to ask: say it instead of spinning.
            // Online, an empty spinner is honest: the snapshot is on its way.
            <div className="mx-auto flex w-full max-w-[320px] flex-col items-center py-16 text-center" role="status">
              <h2 className="text-[16px] font-medium">Not on this device yet</h2>
              <p className="mt-1 text-[13.5px] text-muted">It will load when the gateway is reachable.</p>
            </div>
          ) : (
            <div className="flex justify-center py-10 text-muted">
              <Spinner size={18} />
            </div>
          ))}
          {greeting && !embedded && (
            <BotBubble text={`Hey${settings?.userName ? ` ${settings.userName}` : ""}, good to meet you. What do you want me around for? Anything concrete, or more of a general sidekick?`} />
          )}
          {(hiddenCount > 0 || (data?.hasMoreHistory && !offline && !data.stale)) && <button ref={earlierButton} className="mx-auto my-3 rounded-full bg-card px-4 py-2 text-[13px] text-muted hover:bg-hover disabled:opacity-60" disabled={olderLoading} onClick={showEarlier}>{olderLoading ? "Loading…" : "Load earlier messages"}</button>}
          {openDay?.kind === "date" && <DateSep at={openDay.at} />}
          {visibleEntries.map((e, i) => (
            <div key={e.id} className="contents" data-chat-entry={e.id}>
              <EntryView entry={e} prev={visibleEntries[i - 1]} bot={bot} threadId={threadId!} onOpenFile={setOpenFile} onReply={archived ? undefined : reply} onCite={archived ? undefined : cite} accent={settings?.accent ?? "bot"} onAsk={archived ? undefined : askAboutFile} />
            </div>
          ))}
          {threadId && <ConversationWork threadId={threadId} readOnly={archived} />}
          {threadId && !archived && <ChildApprovals bot={bot} threadId={threadId} />}
          {threadId && <ForceStop threadId={threadId} items={items} readOnly={archived} />}
          {working && (
            <div className="fade-up flex items-center gap-2 py-2 pl-1 text-[13px]">
              <ActivityAvatar threadId={threadId} status="working" shape={identity.shape} color={identity.color} picture={identity.avatarImage} size={20} />
              <span className="shimmer-text">{phrase}</span>
            </div>
          )}
          {threadId === bot.mainThreadId && !embedded && <BotThreadsCard bot={bot} />}
        </div>
        </WorkspaceFileContext>
      </div>

      {showJump && (
        <button
          onClick={() => {
            const el = scroller.current;
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          }}
          className="absolute bottom-28 left-1/2 z-10 grid size-8 -translate-x-1/2 place-items-center rounded-full border border-line bg-elevated shadow-[var(--shadow-pop)]"
          aria-label="Scroll to latest"
        >
          <ArrowDown size={15} />
        </button>
      )}

      {threadId && !embedded && <SideChatPill parentThreadId={threadId} />}
      {voiceChat && threadId && <VoiceDock bot={identity === bot ? bot : { ...bot, ...identity }} threadId={threadId} observation={voiceObservation} onEnd={() => setVoiceChat(false)} />}
      {archived ? <div className="shrink-0 px-5 py-5 text-center text-[13px] text-muted">Archived Bot · This conversation is read-only.</div> : <Composer key={threadId ?? bot.slug} bot={bot} threadId={threadId} citeTo={citeTo} working={working} embedded={embedded} offline={offline} inVoiceChat={voiceChat} onVoiceChat={async () => {
        if (!threadId || !voiceChatSupported()) return;
        const problem = await requestMicrophone();
        if (problem) toast(problem); else setVoiceChat(true);
      }} />}
      {openFile && <FileViewer bot={bot} threadId={threadId} path={openFile} onOpenFile={setOpenFile} onClose={() => setOpenFile(null)} onAsk={archived ? undefined : askAboutFile} />}
      </div>
      {exchangeBot && !embedded && <BotExchange bot={bot} other={exchangeBot} />}
      {!embedded && threadId && sideChat?.parentThreadId === threadId && <SideChatSheet bot={bot} parentThreadId={threadId} threadId={sideChat.threadId}><Chat key={sideChat.threadId} bot={bot} threadId={sideChat.threadId} embedded /></SideChatSheet>}
    </section>
  );
}

function ReplyChip({ quote }: { quote: string }) {
  return <p className="chat-reply-chip" title={quote}>{replyLabel(quote)}</p>;
}

function duration(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function EntryView({ entry, prev, bot, threadId, onOpenFile, onReply, onCite, accent, onAsk }: { entry: Entry; prev?: Entry; bot: Bot; threadId: string; onOpenFile: (p: string) => void; onReply?: (text: string) => void; onCite?: (text: string) => void; accent: string; onAsk?: (fileName: string, text: string) => void }) {
  const tight = prev && prev.kind === entry.kind && (entry.kind === "bot" || entry.kind === "user");
  switch (entry.kind) {
    case "date":
      return <DateSep at={entry.at} />;
    case "event":
      return <EventLine entry={entry} />;
    case "routine-report":
      return <RoutineReportLine entry={entry} bot={bot} />;
    case "automated":
      return <AutomatedCard entry={entry} />;
    case "model-switch":
      return <p className="chat-model-switch">{entry.text}</p>;
    case "voice-call":
      return <p className="chat-voice-call"><AudioLines size={16} aria-hidden="true" />Voice chat <span>· {duration(entry.seconds)}</span></p>;
    case "bot-event":
      return <BotEvent direction={entry.direction} bots={entry.bots} />;
    case "user":
      return (
        <MessageImages>
        <div className={clsx("fade-up flex flex-col items-end", tight ? "mt-1" : "mt-3")}>
        <ChatMessageActions text={entry.text} at={entry.at} threadId={threadId} itemId={entry.id} runId={entry.runId} onReply={onReply} onCite={onCite} side="user" className="flex w-full flex-col items-end">
          {entry.replyTo && <ReplyChip quote={entry.replyTo} />}
          {entry.attachments.length > 0 && <AttachmentList attachments={entry.attachments} onAsk={onAsk} />}
          {entry.text && (
            <div
              data-message-body="plain" className="bubble rounded-[18px] px-3.5 py-[7px] text-[14px] leading-[22px] whitespace-pre-wrap"
              style={(accent === "bot" && bubbleColors(bot.color)) || { background: "var(--bubble-user)", color: "var(--bubble-user-fg)" }}
            >
              <UserMessageText text={entry.text} muted={accent === "bot" && bubbleColors(bot.color) !== null} />
            </div>
          )}
        </ChatMessageActions>
        <MessageTime at={entry.at} align="end" className="mt-0.5 px-1" />
        </div>
        </MessageImages>
      );
    case "peer":
      return (
        <div className="fade-up mt-1">
          <div className="chat-peer flex items-end gap-2">
            {entry.fromBot ? <Avatar shape={entry.fromBot.shape} color={entry.fromBot.color} picture={entry.fromBot.avatarImage} size={22} /> : <span className="size-[22px]" />}
            <div className="md bubble rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px]">
              <MessageImages><MessageContent text={entry.text} /></MessageImages>
            </div>
          </div>
          <div className="mt-0.5 pl-[34px]"><MessageTime at={entry.at} /></div>
        </div>
      );
    case "bot":
      return (
        <MessageImages>
          <div className={tight ? "mt-1" : "mt-3"}>
            {entry.attachments.length > 0 && <AttachmentList attachments={entry.attachments} align="start" onAsk={onAsk} />}
            {entry.text && <BotBubble text={entry.text} at={entry.at} threadId={threadId} itemId={entry.id} runId={entry.runId} onReply={onReply} onCite={onCite} />}
            <MessageTime at={entry.at} className="mt-0.5 block px-1" />
          </div>
        </MessageImages>
      );
    case "approval":
      return <ApprovalCard entry={entry} threadId={threadId} />;
    case "question":
      return <QuestionCard entry={entry} threadId={threadId} />;
    case "secret":
      return <SecretCard entry={entry} threadId={threadId} />;
    case "subagent":
      return <SubagentCard entry={entry} bot={bot} threadId={threadId} />;
    case "plan":
      return <PlanItemMessage item={entry.item} threadId={threadId} />;
    case "file":
      return <FileCard entry={entry} bot={bot} onOpen={onOpenFile} />;
    case "image":
      return <ToolImage entry={entry} threadId={threadId} botName={bot.name} />;
    case "page":
      return <PageCard entry={entry} />;
    case "error":
      return <ErrorLine message={entry.message} />;
  }
}

export function BotBubble({ text, at, threadId, itemId, runId, onReply, onCite }: { text: string; at?: string; threadId?: string; itemId?: string; runId?: string | null; onReply?: (text: string) => void; onCite?: (text: string) => void }) {
  // Agents often write several short paragraphs; they read best as stacked bubbles.
  const workspace = useContext(WorkspaceFileContext);
  // A bubble that is only a file link is drawn by the file stack below, with its card, player or thumbnail.
  const parts = splitBubbles(text).filter((part) => !workspace || !soloMarkdownLink(part, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath)));
  const stackPaths = useMemo(() => workspace ? new Set(messageFileLinks(text, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath)).map((link) => link.path)) : null, [text, workspace]);
  return (
    <ChatMessageActions text={text} at={at} threadId={threadId} itemId={itemId} runId={runId} onReply={onReply} onCite={onCite} side="bot">
      <MessageImages>
        <FileStackContext.Provider value={stackPaths}>
        <div data-message-body="markdown" className="stack-left flex flex-col items-start gap-1">
          {parts.map((p, i) => (
            <div key={i} className="md bubble fade-up rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px] break-words">
              <MessageContent text={p} />
            </div>
          ))}
          <MessageFileStack text={text} />
        </div>
        </FileStackContext.Provider>
      </MessageImages>
    </ChatMessageActions>
  );
}

const MessageContent = memo(function MessageContent({ text }: { text: string }) {
  const workspace = useContext(WorkspaceFileContext);
  const bots = useApp((s) => s.bots);
  // Bot polling replaces objects even when names have not changed. Markdown
  // parsing depends on those names, not on labels, run status or timestamps.
  const referencesKey = JSON.stringify(Object.values(bots).map((b) => ({ slug: b.slug, name: b.name })));
  return useMemo(() => <RichMarkdown bots={Object.values(bots).map((b) => ({ slug: b.slug, name: b.name }))} components={{ a: MessageLink, p: MessageParagraph, img: WorkspaceMessageImage }} urlTransform={(url) => parseThreadLink(url) || url.startsWith("bot:") || (workspace && workspaceLinkPath(url, workspace.workspaceRoot, workspace.fromPath)) ? url : defaultUrlTransform(url)}>{text}</RichMarkdown>, [text, referencesKey, workspace]);
});

/** Inside a Bot message: the files its stack draws under the text. */
const FileStackContext = createContext<ReadonlySet<string> | null>(null);

/** A paragraph holding nothing but a workspace-file link renders as the file card, or nothing when the stack below draws that file. */
function MessageParagraph({ node, children }: ComponentPropsWithoutRef<"p"> & ExtraProps) {
  const workspace = useContext(WorkspaceFileContext);
  const stackPaths = useContext(FileStackContext);
  const solo = workspace && node ? soloFileLinkParagraph(node, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath)) : null;
  if (!solo || !workspace) return <p>{children}</p>;
  // Only links the stack found are left to it; a reference-style link, say, keeps its card here.
  if (stackPaths?.has(solo.path)) return null;
  const name = solo.text.trim() || solo.path.split("/").at(-1) || solo.path;
  return <DocumentCard name={name} detail={fileTypeLabel(solo.path)} kind={fileGlyphKind(solo.path)} workspacePath={solo.path} onOpen={() => workspace.openFile(solo.path)} />;
}

/** Links to the user's Executor (sign-in links Bots post) render as Connect cards. */
function MessageLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const workspace = useContext(WorkspaceFileContext);
  const executorUrl = useApp((s) => s.executorUrl);
  const projectsOn = useProjectsOn();
  const bots = useApp((s) => s.bots);
  const historical = useApp((s) => s.historicalBots);
  const threads = useApp((s) => s.threads);
  const selectedBot = useApp((s) => s.selected ? s.bots[s.selected] ?? s.historicalBots[s.selected] : undefined);
  const reference = href ? parseThreadLink(href) : null;
  const mentioned = href?.startsWith("bot:") ? bots[decodeURIComponent(href.slice(4))] : reference ? [...Object.values(bots), ...Object.values(historical)].find((b) => b.mainThreadId === reference.threadId) : undefined;
  if (mentioned) return <BotMention bot={mentioned} />;
  if (reference) {
    const thread = threads[reference.threadId];
    const owner = thread && Object.values(bots).find((b) => b.projectId === thread.projectId);
    if (thread && owner) {
      const identity = threadIdentity(owner, thread.id, threads);
      return <button className="bot-mention inline-flex items-center gap-1 align-baseline font-medium hover:underline" style={{ color: botTextColor(owner.color) }} onClick={() => selectThread(owner, thread.id)}><Avatar shape={identity.shape} color={identity.color} picture={identity.avatarImage} size={14} />{identity.name}</button>;
    }
    // A thread on another machine opens in the app, beside the Bot that posted the link.
    const host = selectedBot && reference.environmentId ? selectedBot : null;
    if (host && reference.environmentId) {
      const key = threadKey({ environmentId: reference.environmentId, threadId: reference.threadId });
      return <a className="md-link inline-flex items-baseline gap-1" href={`?environment=${encodeURIComponent(reference.environmentId)}&thread=${encodeURIComponent(reference.threadId)}`} onClick={(e) => { if (e.button === 0 && !e.metaKey && !e.ctrlKey) { e.preventDefault(); selectThread(host, key); } }}>{typeof children === "string" && children.startsWith("t3-thread:") ? "Open thread" : children}<MachineBadge environmentId={reference.environmentId} className="self-center" /></a>;
    }
    return <a className="md-link" href={reference.environmentId ? threadLink({ kind: "remote", ...reference, environmentId: reference.environmentId, label: "T3 Code" }) : undefined} target="_blank" rel="noreferrer">{typeof children === "string" && children.startsWith("t3-thread:") ? "Open thread" : children}</a>;
  }
  if (href?.startsWith("bot:")) return <>{children}</>;
  const boardItem = href && projectsOn ? parseItemLink(href) : null;
  if (boardItem) return <BoardItemChip id={boardItem}>{children}</BoardItemChip>;
  const path = href && workspace ? workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath) : null;
  if (path && workspace) return <button className="text-left underline" onClick={() => workspace.openFile(path)}>{children}</button>;
  // Unresolved local paths must never become browser URLs pointing at host files.
  if (!href || (!/^(https?:|mailto:|tel:)/i.test(href) && !href.startsWith("//") && !href.startsWith("#"))) return <>{children}</>;
  if (href && isExecutorUrl(href, executorUrl)) {
    const label = String(Array.isArray(children) ? children.join("") : (children ?? "")).replace(/^connect\s+/i, "") || "app";
    return <ExecutorConnectCard url={href} name={label} />;
  }
  return (
    <a className="md-link" href={href} target="_blank" rel="noreferrer">
      {/^https?:/i.test(href) && <Globe size={14} className="mr-1 inline-block align-baseline text-muted" aria-hidden="true" />}{children}
    </a>
  );
}


function AttachmentList({ attachments, align, onAsk }: { attachments: unknown[]; align?: "start" | "end"; onAsk?: (fileName: string, text: string) => void }) {
  const threadId = useContext(WorkspaceFileContext)?.threadId;
  return <ChatAttachmentList attachments={attachments} align={align} onAsk={onAsk} owner={threadId ? `view:${threadId}` : undefined} />;
}

/** What the agent is doing right now, shown under its name. Quiet states show nothing. */
function statusLine(status: string) {
  return status === "working" ? "Working…" : status === "waiting" ? "Waiting for you" : status === "failed" ? "Something went wrong" : "";
}

// ---------- composer ----------
function useMobileChat() {
  const [mobile, setMobile] = useState(() => window.matchMedia(MOBILE_CHAT_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia(MOBILE_CHAT_QUERY);
    const update = () => setMobile(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return mobile;
}

function Composer({ bot, threadId, citeTo, working, embedded, offline, inVoiceChat, onVoiceChat, availableBots }: { bot: Bot; threadId: string | null; citeTo?: { current: ((quote: string) => void) | null }; working: boolean; embedded: boolean; offline: boolean; inVoiceChat: boolean; onVoiceChat: () => void; availableBots?: MentionBot[] }) {
  const draft = chatDraft(bot, threadId);
  const { text, attachments: atts, sending, failed, replyTo, fresh } = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  const { setText, addFiles, setReply, setFresh } = draft;
  const specialSend = useWorkCommand(`${threadId}:${text}:${atts.map(item => item.attachment.id).join(",")}`);
  const submitGoal = async () => {
    if (!threadId || sending || atts.some(item => item.state === "uploading")) return;
    const saved = draft.getSnapshot();
    const goal = /^\/goal(?:\s|$)/.test(saved.text.trim()) && !saved.attachments.length;
    const command = messageCommand(threadId, goal ? saved.text.trim() : withReply(saved.text.trim(), saved.replyTo), working, { attachments: saved.attachments.flatMap(item => item.state === "ready" ? [{ type: item.attachment.type, id: item.attachment.id, name: item.attachment.name, mimeType: item.attachment.mimeType, sizeBytes: item.attachment.sizeBytes }] : []) });
    await specialSend.send(command, () => {
      if (draft.getSnapshot().text === saved.text) setText("");
      if (draft.getSnapshot().replyTo === saved.replyTo) setReply(null);
      for (const item of saved.attachments) draft.removeAttachment(item.attachment.id);
    });
  };
  const sideChatsOn = useApp((s) => !embedded && s.runtimeFeatures.sideChats && canStartSideChat(threadId ? s.threads[threadId] : null));
  const submitSide = async (prompt: string) => {
    if (!threadId) return;
    if (atts.length) return toast("Side chats can't take attachments yet");
    const saved = text;
    setText("");
    if (!await startSideChat(bot, threadId, prompt) && !draft.getSnapshot().text) setText(saved);
  };
  const side = embedded ? null : parseSideCommand(text);
  const freshOn = useApp((s) => !embedded && canStartFresh(threadId, s));
  const startFresh = () => { setFresh(true); ta.current?.focus({ preventScroll: true }); };
  // The screen's own lines in the composer's menu; the files belong to the shared component.
  const composerActions: ComposerAction[] = [
    ...(sideChatsOn ? [{ key: "side-chat", label: "Side chat", icon: MessageCircle, onSelect: () => void startSideChat(bot, threadId!) }] : []),
    ...(freshOn && !fresh ? [{ key: "start-fresh", label: "Start fresh", icon: Eraser, onSelect: startFresh }] : []),
  ];
  const clearCommand = () => {
    if (!freshOn) return toast(embedded ? "Side chats can't start fresh" : "Starting fresh needs a newer T3 Code");
    setText("");
    startFresh();
  };
  const submit = () => {
    // Enter reaches this too, so the offline guard belongs here and not only on the Send button.
    if (offline) return;
    return !atts.length && isClearCommand(text) ? clearCommand() : side ? void submitSide(side.prompt) : /^\/goal(?:\s|$)/.test(text.trim()) && !atts.length ? void submitGoal() : draft.submit();
  };
  const [listening, setListening] = useState(false);
  useReportLocalActivity(threadId, listening ? "listening" : atts.some((item) => item.state === "uploading") ? "uploading" : sending ? "sending" : null);
  const settings = useVoiceSettings();
  const activeRec = useRef<any>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const mobile = useMobileChat();
  const focus = useMemo(() => composerFocusBehavior(mobile), [mobile]);
  // Mentions: `@` opens the list of visible Bots and picking one inserts plain text.
  const allBots = useApp((s) => s.bots);
  const mentionCandidates: MentionBot[] = useMemo(() => {
    if (availableBots) return availableBots;
    return Object.values(allBots).filter((candidate) => candidate.slug !== bot.slug);
  }, [availableBots, allBots, bot.slug]);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId || (threadId ? !!s.threads[threadId]?.archivedAt : false));
  const isComposing = useRef(false);
  const composingData = useRef("");
  const mentionListId = useId();
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null);
  /** The exact text the menu was dismissed for with Escape; cleared on the next edit. */
  const mentionDismissed = useRef<string | null>(null);
  const suggestions = useMemo(() => (mention ? mentionSuggestions(mention.query, mentionCandidates) : []), [mention, mentionCandidates]);

  const recomputeMention = useCallback((value: string, cursor: number | null) => {
    if (archived || cursor === null || value === mentionDismissed.current) {
      setMention(null);
      return;
    }
    const active = activeMentionQuery(value, cursor, mentionCandidates);
    if (!active) {
      setMention(null);
      return;
    }
    setMention((previous) => {
      const list = mentionSuggestions(active.query, mentionCandidates);
      const index = previous ? Math.min(previous.index, Math.max(0, list.length - 1)) : 0;
      return { start: active.start, query: active.query, index };
    });
  }, [archived, mentionCandidates]);

  const mentionCursor = (el: HTMLTextAreaElement, composing: boolean) =>
    mentionCaret(el.value, el.selectionStart, el.selectionEnd, composing ? composingData.current : null);

  const pickMention = useCallback((picked: MentionBot) => {
    const el = ta.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const cursor = mentionCursor(el, isComposing.current) ?? el.selectionStart;
    const edit = mentionEdit(el.value, cursor, picked);
    if (isComposing.current) {
      // Mobile soft keyboards keep an active IME composition for the word after `@`:
      // execCommand("insertText") can collide with the underlined composition and duplicate it.
      isComposing.current = false;
      composingData.current = "";
      el.setRangeText(edit.insert, edit.from, edit.to, "end");
      setText(el.value);
    } else {
      replaceText(el, edit, setText);
    }
    setMention(null);
  }, [setText]);
  useEffect(() => {
    focus.onEntry(ta.current);
  }, [draft, focus]);
  const replying = !!replyTo;
  useEffect(() => {
    if (!citeTo) return;
    citeTo.current = (quote) => {
      const el = ta.current, insert = el && citation(el.value, quote);
      if (!el || !insert) return;
      // Like Reply, Cite is the explicit request for the keyboard; the quote lands at the end with the caret after it.
      focus.onPointerDown(el);
      el.focus({ preventScroll: true });
      replaceText(el, { from: el.value.length, to: el.value.length, insert }, setText);
    };
    return () => { citeTo.current = null; };
  }, [citeTo, focus, setText]);
  useEffect(() => {
    if (!replying || !ta.current) return;
    // Choosing Reply is the explicit request for the keyboard.
    focus.onPointerDown(ta.current);
    ta.current.focus({ preventScroll: true });
  }, [replying, focus]);
  useEffect(() => {
    const el = ta.current;
    if (el) {
      el.style.height = "0px";
      el.style.height = Math.min(el.scrollHeight, 120) + "px";
    }
  }, [text, draft]);

  const t3Voice = useApp((s) => s.runtimeFeatures.voiceTranscription);
  const [transcribing, setTranscribing] = useState(false);
  const starting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; activeRec.current?.abort?.(); activeRec.current = null; }; }, []);

  const dictate = async () => {
    if (transcribing || starting.current) return;
    if (listening && activeRec.current) {
      activeRec.current.stop?.();
      activeRec.current = null;
      setListening(false);
      return;
    }
    // Checking T3 and the microphone takes a moment; a second tap then must not start another recording.
    starting.current = true;
    try { await startDictation(); } finally { starting.current = false; }
  };

  const startDictation = async () => {
    const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    const currentLang = voiceLang(readVoiceSettings());
    // A hosted model (OpenAI or Gemini), when chosen in Settings, wins over the browser and T3.
    const cloud = globalThis.MediaRecorder ? await cloudTranscription().catch(() => null) : null;
    if (cloud?.provider === "openai") return dictateLive(currentLang);
    if (cloud?.provider) return dictateRecorded(currentLang, (pcm) => transcribeInCloud(pcm, currentLang), `${PROVIDER_LABELS[cloud.provider]} couldn't transcribe that.`);
    const engine = dictationEngine({ browser: !!SR, t3: t3Voice && !!globalThis.MediaRecorder, preferT3: readVoiceSettings().t3 });
    if (!engine) return toast("Voice input isn't available in this browser");
    if (engine === "t3") {
      const language = speechLanguage(currentLang);
      const problem = await speechStatus().then((status) => speechProblem(status, language), () => "Couldn't reach T3 Code's transcription.");
      if (!problem) return dictateRecorded(currentLang, (pcm) => transcribe(pcm, language), "T3 Code couldn't transcribe that.");
      if (!SR) return toast(problem);
      toast(`${problem} Using the browser's voice input.`);
    }
    const problem = await requestMicrophone();
    if (problem) return toast(problem);
    if (!mounted.current) return;

    const rec = new SR();
    activeRec.current = rec;
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = currentLang;
    let accumulated = "";
    const baseText = draft.getSnapshot().text;
    let written = baseText;
    rec.onresult = (ev: any) => {
      // Typing or sending while listening wins: stop rather than overwrite the draft or refill it.
      if (draft.getSnapshot().text !== written) {
        if (activeRec.current === rec) activeRec.current = null;
        rec.abort?.();
        setListening(false);
        return;
      }
      const results = Array.from(ev.results ?? []);
      accumulated = results.map((result: any) => result[0]?.transcript || "").join(" ").trim();
      if (accumulated) {
        written = appendDictation(baseText, accumulated, currentLang);
        setText(written);
      }
    };
    rec.onerror = (ev: any) => {
      if (ev.error !== "no-speech" && ev.error !== "aborted") {
        toast(`Voice input error: ${ev.error}`);
      } else if (ev.error === "no-speech" && !accumulated) {
        toast(`Didn't hear anything (${currentLang})`);
      }
    };
    rec.onend = () => {
      if (activeRec.current === rec) activeRec.current = null;
      setListening(false);
    };
    setListening(true);
    try {
      rec.start();
    } catch (e: any) {
      setListening(false);
      activeRec.current = null;
      toast(`Could not start voice input: ${e?.message || e}`);
    }
  };

  /** Streams to OpenAI through the gateway; the text lands in the draft while you speak. */
  const dictateLive = async (currentLang: string) => {
    const problem = await requestMicrophone();
    if (problem) return toast(problem);
    if (!mounted.current) return;
    const target = draft;
    const baseText = target.getSnapshot().text;
    let written = baseText;
    let session: LiveDictation | null = null;
    const handle = {
      // The second tap stops the microphone; the last phrase still arrives, so wait for it.
      stop: () => { setTranscribing(true); session?.stop(); },
      abort: () => session?.cancel(),
    };
    try {
      session = await startLiveDictation({
        lang: currentLang,
        onText: (spoken) => {
          // Typing or sending while dictating wins: stop rather than overwrite the draft.
          if (target.getSnapshot().text !== written) { session?.stop(); return; }
          written = appendDictation(baseText, spoken, currentLang);
          target.setText(written);
        },
        onError: (message) => toast(message),
        onLimit: () => toast("Dictation stopped after 5 minutes."),
        onEnd: () => {
          if (activeRec.current === handle) activeRec.current = null;
          if (mounted.current) { setListening(false); setTranscribing(false); }
        },
      });
    } catch (e: any) { return toast(`Could not start voice input: ${e?.message || e}`); }
    if (!mounted.current) return session.cancel();
    activeRec.current = handle;
    setListening(true);
  };

  /** Records until the second tap, then T3 Code or a hosted model transcribes it and the text joins the draft. */
  const dictateRecorded = async (currentLang: string, transcribeRecording: (pcm: Float32Array) => Promise<string>, failure: string) => {
    const problem = await requestMicrophone();
    if (problem) return toast(problem);
    const target = draft;
    let finished = false;
    const finish = async () => {
      if (finished) return;
      finished = true;
      if (activeRec.current === handle) activeRec.current = null;
      setListening(false);
      setTranscribing(true);
      try {
        const pcm = await recording!.stop();
        if (pcm.length < SPEECH_SAMPLE_RATE / 4) return toast(`Didn't hear anything (${currentLang})`);
        const spoken = await transcribeRecording(pcm);
        if (!spoken) return toast(`Didn't hear anything (${currentLang})`);
        target.setText(appendDictation(target.getSnapshot().text, spoken, currentLang));
      } catch (e: any) {
        toast(e?.message || failure);
      } finally { setTranscribing(false); }
    };
    const handle = { stop: () => void finish(), abort: () => { finished = true; recording?.cancel(); } };
    let recording: Recording | null = null;
    try { recording = await startRecording(() => void finish()); }
    catch (e: any) { return toast(`Could not start voice input: ${e?.message || e}`); }
    if (!mounted.current) return recording.cancel();
    activeRec.current = handle;
    setListening(true);
  };

  return (
    <div className="chat-composer shrink-0 px-5 pb-5">
      <div
        className="composer-content mx-auto w-full max-w-[820px]"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
        }}
      >
        <div ref={shellRef} className="composer-shell relative rounded-[22px] border border-line bg-elevated focus-within:border-line-strong">
          {mention && !archived && suggestions.length > 0 && (
            <MentionMenu
              id={mentionListId}
              bots={suggestions}
              query={mention.query}
              activeIndex={mention.index}
              onPick={pickMention}
              onHover={(index) => setMention((current) => current ? { ...current, index } : null)}
            />
          )}
          <div className="px-3"><WorkFeedback action={specialSend} /></div>
          {sending && <p role="status" className="px-3 text-[12px] text-muted">Sending…</p>}
          {failed.map((message) => (
            <div key={message.id} role="group" aria-label="Unsent message" className="min-w-0 border-b border-line px-3 py-2 text-[12.5px]">
              <p className="text-danger">Delivery not confirmed</p>
              <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words">{parseReply(message.text).text}</p>
              {message.attachments.map((attachment) => <p key={attachment.id} className="truncate">{attachment.name}</p>)}
              <div className="flex flex-wrap gap-3 pt-1">
                <button disabled={sending} onClick={() => draft.retry(message.id)} aria-label="Retry failed message" className="hover:underline disabled:opacity-50">Retry</button>
                <button disabled={sending || !!text || atts.length > 0} onClick={() => draft.restore(message.id)} aria-label="Edit failed message" className="hover:underline disabled:opacity-50">Edit{(text || atts.length > 0) ? " (clear draft first)" : ""}</button>
                <button onClick={() => draft.discard(message.id)} aria-label="Discard failed message" className="text-muted hover:underline">Discard</button>
              </div>
            </div>
          ))}
          <PendingAttachments items={atts} onRemove={draft.removeAttachment} />
          {fresh && freshOn && <div className="composer-reply composer-fresh" role="status"><span>Your next message starts a fresh session. {bot.name} won't see earlier messages, only its memory and files.</span><button type="button" aria-label="Keep the current session" title="Keep the current session" onClick={() => setFresh(false)}><X size={16} aria-hidden="true" /></button></div>}
          {replyTo && <div className="composer-reply"><span title={replyTo}>{replyLabel(replyTo)}</span><button type="button" aria-label="Cancel reply" onClick={() => setReply(null)}><X size={16} aria-hidden="true" /></button></div>}
          {offline && (
            <p className="composer-offline px-3 pt-1.5 text-[11.5px] text-muted">You're offline. Your draft is kept here until the connection is back.</p>
          )}
          <div className="composer-controls flex items-end gap-1.5 p-1.5" data-expanded={replying}>
            <ComposerActions mobile={mobile} onFiles={addFiles} actions={composerActions} resetKey={`${bot.slug}:${threadId ?? ""}`} />
            <textarea
              ref={ta}
              readOnly={mobile}
              enterKeyHint={mobile ? "enter" : undefined}
              aria-autocomplete="list"
              aria-controls={mention && suggestions.length > 0 ? mentionListId : undefined}
              aria-expanded={mention && suggestions.length > 0 ? true : undefined}
              aria-activedescendant={mention && suggestions.length > 0 ? `${mentionListId}-opt-${mention.index}` : undefined}
              onPointerDown={(e) => focus.onPointerDown(e.currentTarget)}
              onPointerCancel={(e) => focus.onPointerCancel(e.currentTarget)}
              onClick={(e) => focus.onClick(e.currentTarget)}
              onFocus={(e) => focus.onFocus(e.currentTarget)}
              onBlur={(e) => {
                focus.onBlur(e.currentTarget);
                setMention(null);
              }}
              value={text}
              rows={1}
              onCompositionStart={() => {
                isComposing.current = true;
                composingData.current = "";
              }}
              onCompositionUpdate={(e) => {
                composingData.current = e.data ?? "";
                const target = e.currentTarget;
                recomputeMention(target.value, mentionCursor(target, true));
              }}
              onCompositionEnd={(e) => {
                isComposing.current = false;
                composingData.current = "";
                recomputeMention(e.currentTarget.value, mentionCursor(e.currentTarget, false));
              }}
              onSelect={(e) => recomputeMention(e.currentTarget.value, mentionCursor(e.currentTarget, isComposing.current))}
              onChange={(e) => {
                const target = e.currentTarget;
                // Typing ends the Escape dismissal.
                mentionDismissed.current = null;
                setText(target.value);
                recomputeMention(target.value, mentionCursor(target, isComposing.current));
              }}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.files);
                if (files.length) {
                  e.preventDefault();
                  addFiles(files);
                }
              }}
              onKeyDown={(e) => {
                // Keys typed into an IME composition belong to the IME, not to sending or the menu.
                if (isComposing.current || e.nativeEvent.isComposing) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  submit();
                  return;
                }
                if (mention && suggestions.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMention((current) => current ? { ...current, index: (current.index + 1) % suggestions.length } : null);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMention((current) => current ? { ...current, index: (current.index - 1 + suggestions.length) % suggestions.length } : null);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked = suggestions[mention.index];
                    if (picked) pickMention(picked);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    mentionDismissed.current = e.currentTarget.value;
                    setMention(null);
                    return;
                  }
                }
                // A new line in a list item continues the list: Shift+Enter on desktop, Enter on mobile.
                if (e.key === "Enter" && (mobile || e.shiftKey)) {
                  const el = e.currentTarget;
                  const edit = listNewline(el.value, el.selectionStart, el.selectionEnd);
                  if (edit) {
                    e.preventDefault();
                    replaceText(el, edit, setText);
                    return;
                  }
                }
                if (!mobile && e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              placeholder={embedded ? "Ask on the side" : `Ask ${bot.name}`}
              className="scroll-thin max-h-[120px] min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-[7px] text-[14px] leading-[22px] outline-none placeholder:text-faint"
            />
            {!inVoiceChat && <IconButton onClick={dictate} aria-pressed={listening} aria-busy={transcribing} disabled={transcribing} className={clsx("composer-dictate size-9", listening ? "bg-danger text-white hover:bg-danger hover:text-white animate-pulse" : "bg-hover text-muted")} title={transcribing ? "Transcribing…" : "Start voice input"} aria-label={transcribing ? "Transcribing" : `Start voice input (${voiceLang(settings)})`}>
              {transcribing ? <Spinner /> : <Mic size={16} />}
            </IconButton>}
            {threadId && <ComposerRunAction threadId={threadId} working={working} hasDraft={!!text.trim() || atts.length > 0} inVoiceChat={inVoiceChat || embedded} onVoiceChat={onVoiceChat} />}
            {(text.trim() || atts.length > 0) && <IconButton onClick={submit} disabled={offline || sending || specialSend.disabled || atts.some((item) => item.state === "uploading")} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title={offline ? "You're offline. Reconnect to send." : "Send"}>
              <ArrowUp size={17} />
            </IconButton>}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A receipt clears the draft, but only work state decides whether Stop disappears. */
function ComposerRunAction({ threadId, working, hasDraft, inVoiceChat, onVoiceChat }: { threadId: string; working: boolean; hasDraft: boolean; inVoiceChat: boolean; onVoiceChat: () => void }) {
  const state = useRuntimeWork(threadId);
  const shell = useApp(s => s.threads[threadId]);
  const status = shell?.activityRunStatus ?? shell?.status;
  const running = working || !!shell?.activeRunId || !!activeWork(state) || state.background || !!shell?.pendingRuntimeRequest || ["preparing", "starting", "running", "waiting"].includes(status ?? "");
  if (running) return <StopAllButton threadId={threadId} />;
  if (hasDraft || inVoiceChat) return null;
  return <IconButton onClick={onVoiceChat} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title="Start voice chat"><AudioLines size={17} /></IconButton>;
}

// ---------- file viewer ----------
function FileViewer({ bot, threadId, path, onClose, onOpenFile, onAsk }: { bot: Bot; threadId: string | null; path: string; onClose: () => void; onOpenFile: (path: string) => void; onAsk?: (fileName: string, text: string, path: string | null) => void }) {
  const validated = workspaceFilePath(path);
  const ask = validated && onAsk ? (text: string) => onAsk(validated.split("/").at(-1) ?? validated, text, validated) : undefined;
  return <WorkspaceFileContext value={{ workspaceRoot: bot.workspaceRoot, threadId, fromPath: validated ?? undefined, openFile: onOpenFile }}>
    <WorkspaceResourceViewer key={path} resource={threadId && validated ? { _tag: "workspace-file", threadId, path: validated } : null} title={validated ?? "File unavailable"} onClose={onClose} onAsk={ask} renderText={(content) => /\.md$/i.test(path) ? <MessageContent text={content} /> : <pre className="whitespace-pre-wrap">{content}</pre>} />
  </WorkspaceFileContext>;
}
