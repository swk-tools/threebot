import { createContext, memo, useCallback, useContext, useEffect, useEffectEvent, useId, useMemo, useRef, useState, type ComponentPropsWithoutRef } from "react";
import clsx from "clsx";
import { defaultUrlTransform, type ExtraProps } from "react-markdown";
import { ArrowDown, AudioLines, ChevronDown, ChevronLeft, Globe, Monitor, PanelRight } from "lucide-react";
import { Avatar } from "./Avatar";
import { botTextColor, bubbleColors } from "../lib/character";
import { BotMention, BotEvent, MENTION_FOCUS } from "./BotMention";
import { WatchdogNotice } from "./WatchdogNotice";
import { ApprovalCard, AutomatedCard, DateSep, ErrorLine, EventLine, FileCard, MessageTime, PageCard, QuestionCard, RoutineReportLine, SecretCard, SubagentCard, ToolImage, useBotsByThread } from "./Cards";
import { McpSignInCard } from "./McpSignInCard";
import { RequestCard, TimelineLine, UnknownItemLine } from "./T3Cards";
import { ToolCallGroup } from "./ToolCallGroup";
import { DevServerPill, runningServers, useDevServers } from "./DevServers";
import { WorkspaceFileContext, WorkspaceMessageImage, WorkspaceResourceViewer } from "./WorkspaceResource";
import { workspaceFilePath, workspaceLinkPath } from "../lib/workspaceLinks";
import { fileGlyphKind, fileTypeLabel, messageFileLinks, soloFileLinkParagraph, soloMarkdownLink, aboutFilePrompt } from "../lib/fileCards";
import { FileCard as DocumentCard } from "./FileCard";
import { MessageFileStack } from "./MessageFileStack";
import { RichMarkdown } from "./RichMarkdown";
import { BoardItemChip } from "./BoardItemChip";
import { parseItemLink } from "../lib/projects";
import { ChatMessageActions } from "./ChatMessageActions";
import { ChatAttachmentList } from "./ChatAttachments";
import { ChatComposer } from "./ChatComposer";
import { ChatBanners } from "./ChatBanners";
import { MessageImages } from "./ImageViewer";
import { ExecutorConnectCard } from "./ExecutorConnectCard";
import { voiceChatSupported } from "./voiceSettings";
import { preloadDetails } from "./LazyDetails";
import { optionalView } from "./optionalView";
import { requestMicrophone } from "../lib/voiceChat";
import { isExecutorUrl } from "../lib/executor";
import { IconButton } from "./ui";
import { ActivityAvatar } from "./ActivityAvatar";
import { botMainThreadKey, botReferenceKey, openDialog, openExchange, botStatus, conversationStatus, loadOlderMessages, loadThreadMeta, markVisibleThreadRead, selectThread, sendMessage, setDetailsOpen, toast, useApp, useProjectsOn, watchThread } from "../store";
import { threadKey, threadTarget } from "../lib/t3";
import { threadNewsAt } from "../lib/notificationDots";
import { MachineBadge } from "./MachineBadge";
import { loadedRunFloor, runOrdinal, supplementSubagents, threadIdentity, threadLink } from "../lib/threadFamily";
import { parseThreadLink } from "../lib/botMessages";
import { useLocalCalendar } from "../lib/messageTime";
import { buildEntries, isActiveRun, modelSwitches, stableEntries, workingPhrases, type Entry } from "../lib/transcript";
import { markdownBlocks } from "../lib/streamingMarkdown";
import { ownConversationRoutines, readRoutineReports, reportKey, type RoutineReport } from "../lib/routineReports";
import { threadMode } from "../lib/routines";
import { getTriggerDisplayModelName } from "../lib/modelTraits";
import { SideChatPill, SideChatSheet } from "./SideChat";
import type { Bot } from "../lib/types";
import { splitBubbles } from "../lib/chatBehavior";
import { chatDraft } from "../lib/chatDrafts";
import { replyLabel, replyText, type ReplyQuote } from "../lib/reply";
import { useRuntimeWork } from "../lib/runtimeApi";
import { QueuedWork } from "./QueuedWork";
import { PlanMessage, PlanItemMessage } from "./PlanMessage";
import { GoalCard } from "./GoalCard";
import { TaskChanges } from "./TaskChanges";
import { ChildApprovals, ForceStop } from "./RunControls";
import { BotThreadsCard } from "./BotThreads";
import { UserMessageText } from "./UserMessageText";
import { useChatScroll } from "../lib/chatScroll";
import { requestEntryId } from "../lib/runtimeRequests";
import "../mobile-chat.css";
import { shellWithCard } from "../lib/t3Cards";

// Overlays most chats never open load on first use, outside the startup code.
const loadVoiceDock = () => import("./VoiceDock");
const VoiceDock = optionalView(() => loadVoiceDock().then((module) => module.VoiceDock));
const BotExchange = optionalView(() => import("./BotExchange").then((module) => module.BotExchange));
const NEEDS_CONNECTION = "This needs a connection the first time it opens. Try again when you're back online.";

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

export function Chat({ bot, threadId = botMainThreadKey(bot), onBack, embedded = false }: { bot: Bot; threadId?: string | null; onBack?: () => void; embedded?: boolean }) {
  useEffect(() => (threadId ? watchThread(threadId) : undefined), [threadId]);
  const data = useApp((s) => (threadId ? s.threadData[threadId] : undefined));
  const offline = useApp((s) => s.offline);
  const shell = useApp((s) => shellWithCard(s, threadId));
  const threads = useApp((s) => s.threads);
  const identity = threadId ? threadIdentity(bot, threadId, threads) : bot;
  const isChild = !!threadId && threadId !== bot.mainThreadId && threadId !== botMainThreadKey(bot);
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
  const dialog = useApp((s) => s.dialog);
  const exchangeBotSlug = useApp((s) => s.exchangeBotSlug);
  const exchangeBot = useApp((s) => exchangeBotSlug ? s.bots[exchangeBotSlug] ?? s.historicalBots[exchangeBotSlug] : undefined);
  // Read receipts are strict: a hidden tab, a modal or a narrow-screen drawer does not clear unread.
  // Opening, closing an overlay, returning to the tab, or a new completion retries the acknowledgement.
  // Keyed on news, not lastVisitedAt, so marking the open chat unread is not undone at once.
  const newsAt = threadNewsAt(shell);
  useEffect(() => {
    void markVisibleThreadRead();
  }, [threadId, dialog, detailsOpen, exchangeBotSlug, newsAt, shell?.pendingRuntimeRequest?.id]);
  useEffect(() => {
    const read = () => { if (document.visibilityState === "visible") void markVisibleThreadRead(); };
    document.addEventListener("visibilitychange", read);
    window.addEventListener("focus", read);
    return () => {
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("focus", read);
    };
  }, [threadId]);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const settings = useApp((s) => s.settings);
  const botsByThread = useBotsByThread();
  // The title only gives up room when the dev server pill actually takes it.
  const hasDevServers = runningServers(useDevServers(bot)).length > 0;
  const vault = useApp((s) => s.vault);
  const vaultSites = useMemo(() => Object.fromEntries((vault ?? []).flatMap((i) => (i.type === "login" ? [[i.id, i.domain || i.title]] : []))), [vault]);
  const [openFile, setOpenFile] = useState<{ path: string; itemId?: string } | null>(null);
  const openWorkspaceFile = useCallback((path: string, options?: { itemId?: string }) => setOpenFile({ path, itemId: options?.itemId }), []);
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
  // Titles of the local threads that sent reports here; a string, so other threads' updates don't rebuild the chat.
  const senderIds = useMemo(() => [...new Set(items.flatMap((i) => i.type === "user_message" && typeof i.senderThreadId === "string" ? [i.senderThreadId] : []))], [items]);
  const senderTitles = useApp((s) => JSON.stringify(senderIds.map((id) => s.threads[id]?.title ?? null)));
  const threadTitle = useMemo(() => {
    const titles: (string | null)[] = JSON.parse(senderTitles);
    const byId = new Map(senderIds.map((id, index) => [id, titles[index] ?? undefined]));
    return (id: string) => byId.get(id) ?? undefined;
  }, [senderIds, senderTitles]);
  const calendar = useLocalCalendar();
  // Entries that did not change keep their objects, so memoized rows skip while the last message streams.
  // A new time zone, locale or day changes rows' labels without changing an entry, so it starts afresh.
  const previousEntries = useRef<{ calendar: string; entries: Entry[] }>({ calendar, entries: [] });
  const entries = useMemo(() => {
    const built = buildEntries(items, { bot, botsByThread, tasks, requests: data?.requests ?? {}, vaultSites, voiceCalls, modelSwitches: switches, routineReports, threadTitle, threadId: threadId ? threadTarget(threadId).threadId : undefined });
    const previous = previousEntries.current;
    const next = previous.calendar === calendar ? stableEntries(previous.entries, built) : built;
    previousEntries.current = { calendar, entries: next };
    return next;
  }, [items, bot, botsByThread, threadTitle, tasks, data?.requests, vaultSites, voiceCalls, switches, routineReports, calendar, threadId]);
  const activeRun = runs.filter(run => isActiveRun(run) && run.status !== "queued").sort((a, b) => b.ordinal - a.ordinal)[0];
  // A stale paint is history: it cannot say a run is going on right now.
  const working = Boolean(activeRun) && !shell?.pendingRuntimeRequest && data?.stale !== true;
  // A string, so the working line re-renders only when what it can say changes.
  const phrases = !working ? "" : activeRun?.status === "preparing" ? "Getting ready…" : workingPhrases(items, activeRun?.id ?? null).join("\n");
  const status = isChild && threadId ? conversationStatus(threadId) : botStatus(bot);
  // A page that is not live says so where the Bot's status goes. "Offline" is only claimed when the
  // browser says so or a live socket went away; otherwise the rows are simply a saved copy.
  const statusText = offline
    ? (data?.stale ? "Offline · Saved copy" : "Offline")
    : data?.stale ? "Saved copy" : statusLine(status);

  const { scroller, showJump, onScrollCapture, onUserScrollIntent, visibleEntries, hiddenCount, loadEarlier, revealEntry } = useChatScroll({ threadKey: threadId ?? `bot:${bot.slug}`, loaded: data?.loaded === true, entries });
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
  const hasEarlier = hiddenCount > 0 || (!!data?.hasMoreHistory && !offline && !data.stale);
  useEffect(() => {
    if (!hasEarlier || !earlierButton.current || !showJump || olderLoading || stuckThread === threadId) return;
    const observer = new IntersectionObserver(loadAhead, { root: scroller.current, rootMargin: "2000px 0px 0px" });
    observer.observe(earlierButton.current);
    return () => observer.disconnect();
  }, [hasEarlier, showJump, olderLoading, stuckThread, threadId, visibleEntries]);
  const workspace = useMemo(() => ({ workspaceRoot: bot.workspaceRoot, threadId, openFile: openWorkspaceFile }), [bot.workspaceRoot, threadId, openWorkspaceFile]);
  // Ask in the conversation on screen (a side chat or child thread, not always the main one); a failed send must not vanish with the closed viewer.
  const askAboutFile = useCallback(async (fileName: string, text: string, path: string | null = null) => {
    if (!threadId) throw new Error("Conversation unavailable");
    await sendMessage(bot.slug, aboutFilePrompt(fileName, path, text), [], threadId);
  }, [bot.slug, threadId]);

  const greeting = data?.loaded && !entries.some((e) => e.kind === "user" || e.kind === "bot");
  // Row callbacks keep one identity for the chat's life: a new function would re-render every row.
  const replyTo = useRef({ bot, threadId });
  replyTo.current = { bot, threadId };
  const reply = useCallback((text: string, itemId?: string, partial?: boolean) => {
    const { bot, threadId } = replyTo.current;
    chatDraft(bot, threadId).setReply(threadId && itemId ? { text, threadId, itemId, ...(partial ? { replyPart: true } : {}) } : text);
  }, []);
  // The entry to bring into view, and what to announce when it is there.
  const [jumpTarget, setJumpTarget] = useState<{ id: string; reached: string } | null>(null);
  const [jumpStatus, setJumpStatus] = useState("");
  const jumpThread = useRef(threadId);
  jumpThread.current = threadId;
  useEffect(() => { setJumpTarget(null); setJumpStatus(""); }, [threadId]);
  // A jump's result is a live message: clear it so the next, even identical, result is announced again.
  useEffect(() => {
    if (!jumpStatus) return;
    const timer = window.setTimeout(() => setJumpStatus(""), 1000);
    return () => window.clearTimeout(timer);
  }, [jumpStatus]);
  const jumpToQuoteNow = async (quote: ReplyQuote) => {
    if (typeof quote === "string" || quote.threadId !== threadId || !threadId) { setJumpStatus("Original message unavailable"); return; }
    setJumpStatus("Loading original message…");
    while (!useApp.getState().threadData[threadId]?.items[quote.itemId]) {
      const added = await loadOlderMessages(threadId);
      if (jumpThread.current !== threadId) return;
      if (!added) { setJumpStatus("Original message unavailable"); return; }
    }
    setJumpTarget({ id: quote.itemId, reached: "Original message reached" });
  };
  const jumpRef = useRef(jumpToQuoteNow);
  jumpRef.current = jumpToQuoteNow;
  const jumpToQuote = useCallback((quote: ReplyQuote) => jumpRef.current(quote), []);
  useEffect(() => {
    if (!jumpTarget) return;
    const entry = entries.find((candidate) => candidate.id === jumpTarget.id);
    if (!entry) { setJumpStatus("Original message unavailable"); setJumpTarget(null); return; }
    const element = Array.from(scroller.current?.querySelectorAll<HTMLElement>("[data-chat-entry]") ?? []).find((node) => node.dataset.chatEntry === jumpTarget.id);
    if (!element) { revealEntry(jumpTarget.id); return; }
    element.scrollIntoView({ block: "center" });
    element.focus({ preventScroll: true });
    element.classList.remove("chat-jump-highlight");
    void element.offsetWidth;
    element.classList.add("chat-jump-highlight");
    window.setTimeout(() => element.classList.remove("chat-jump-highlight"), 2000);
    setJumpStatus(jumpTarget.reached); setJumpTarget(null);
  }, [jumpTarget, entries, visibleEntries]);
  // A notification opened this chat on a request card: bring it into view once it has loaded. One that
  // isn't a card here (a child's approval shows under the chat) leaves the chat at its latest message.
  const requestFocus = useApp((s) => s.requestFocus?.thread === threadId ? s.requestFocus.request : null);
  const pendingRequest = shell?.pendingRuntimeRequest?.id;
  useEffect(() => {
    if (!requestFocus || !data?.loaded) return;
    const card = requestEntryId(entries, requestFocus);
    // A saved copy, or one kept from an earlier visit, may predate the request: while the thread
    // still says it is waiting on it, the card is on its way.
    if (!card && (data.stale || pendingRequest === requestFocus)) return;
    useApp.setState({ requestFocus: null });
    if (card) setJumpTarget({ id: card, reached: "Request reached" });
    else scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [requestFocus, data?.loaded, data?.stale, entries, pendingRequest]);
  const citeTo = useRef<((quote: string) => void) | null>(null);
  const cite = useCallback((quote: string) => citeTo.current?.(quote), []);
  const voiceObservation = useMemo(() => {
    const lastUser = entries.findLastIndex((e) => e.kind === "user");
    const replies = entries.slice(lastUser + 1).flatMap((e) => (e.kind === "bot" && e.text ? [e] : []));
    return { replyId: replies.at(-1)?.id ?? null, replyText: replies.map((e) => e.text).join("\n\n"), working, waiting: !!shell?.pendingRuntimeRequest };
  }, [entries, working, shell?.pendingRuntimeRequest]);

  return (
    <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat">
      <div className="contents" inert={!!exchangeBot}>
      <span className="sr-only" role="status">{jumpStatus}</span>
      {!embedded && <header className="chat-header pointer-events-none absolute inset-x-0 top-0 z-10 flex h-[52px] items-center justify-center bg-gradient-to-b from-[var(--bg-chat)] from-50% to-transparent px-3">
        {(onBack || isChild) && (
          <IconButton onClick={isChild ? () => selectThread(bot, shell?.lineage.parentThreadId ?? bot.mainThreadId ?? threadId) : onBack} className="chat-back pointer-events-auto absolute left-2" aria-label={isChild ? "Back to parent thread" : "Back"}>
            <ChevronLeft size={24} />
          </IconButton>
        )}
        <button onClick={() => setDetailsOpen(!detailsOpen)} onPointerEnter={preloadDetails} onFocus={preloadDetails} className={clsx("chat-title pointer-events-auto flex h-8 items-center gap-2 rounded-full border border-line bg-chat/80 pr-3.5 pl-1.5 backdrop-blur hover:bg-hover", hasDevServers ? "max-w-[35%] max-sm:max-w-[55%]" : "max-w-[55%]")} title="View conversation details">
          <ActivityAvatar threadId={threadId} status={status} shape={identity.shape} color={identity.color} picture={identity.avatarImage} petdex={identity.avatarPetdex} size={onBack ? 26 : 24} />
          <span className="chat-title-text min-w-0"><span className="chat-title-name flex min-w-0 items-center gap-1.5 text-[13.5px]"><span className="truncate">{identity.name}</span>{threadId && threadTarget(threadId).environmentId && <MachineBadge environmentId={threadTarget(threadId).environmentId!} />}</span>{statusText && <span className="chat-status block truncate text-[11px] text-muted">{statusText}</span>}</span>
        </button>
        <div className="pointer-events-auto absolute right-3 flex items-center gap-1">
          <DevServerPill bot={bot} />
          <IconButton className="chat-computer" title="Open computer" onClick={() => openDialog({ kind: "computer", slug: bot.slug })}>
            <Monitor size={16} />
          </IconButton>
          {!detailsOpen && (
            <IconButton title="Show details" onPointerEnter={preloadDetails} onFocus={preloadDetails} onClick={() => setDetailsOpen(true)}>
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
          <ChatBanners bot={bot} threadId={threadId} data={data} isChild={isChild} offline={offline} />
          {greeting && !embedded && (
            <BotBubble text={`Hey${settings?.userName ? ` ${settings.userName}` : ""}, good to meet you. What do you want me around for? Anything concrete, or more of a general sidekick?`} />
          )}
          {hasEarlier && <button ref={earlierButton} className="mx-auto my-3 rounded-full bg-card px-4 py-2 text-[13px] text-muted hover:bg-hover disabled:opacity-60" disabled={olderLoading} onClick={showEarlier}>{olderLoading ? "Loading…" : "Load earlier messages"}</button>}
          {openDay?.kind === "date" && <DateSep at={openDay.at} />}
          {visibleEntries.map((e, i) => (
            <div key={e.id} className="chat-entry" data-chat-entry={e.id} tabIndex={-1}>
              <EntryView entry={e} prevKind={visibleEntries[i - 1]?.kind} bot={bot} threadId={threadId!} onOpenFile={openWorkspaceFile} onReply={archived ? undefined : reply} onCite={archived ? undefined : cite} onJump={jumpToQuote} accent={settings?.accent ?? "bot"} onAsk={archived ? undefined : askAboutFile} />
            </div>
          ))}
          {threadId && <ConversationWork threadId={threadId} readOnly={archived} />}
          {threadId && <WatchdogNotice bot={bot} threadId={threadId} currentThreadId={threadId} active={!offline && data?.stale !== true && (working || !!shell?.pendingRuntimeRequest)} />}
          {threadId && !archived && <ChildApprovals bot={bot} threadId={threadId} />}
          {threadId && <ForceStop threadId={threadId} items={items} readOnly={archived} />}
          {working && <WorkingLine threadId={threadId} shape={identity.shape} color={identity.color} picture={identity.avatarImage} petdex={identity.avatarPetdex} phrases={phrases} />}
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
      {voiceChat && threadId && <VoiceDock bot={identity === bot ? bot : { ...bot, ...identity }} threadId={threadId} observation={voiceObservation} onEnd={() => setVoiceChat(false)} onFail={() => { toast(NEEDS_CONNECTION); setVoiceChat(false); }} />}
      {archived ? <div className="shrink-0 px-5 py-5 text-center text-[13px] text-muted">Archived Bot · This conversation is read-only.</div> : <ChatComposer key={threadId ?? bot.slug} bot={bot} threadId={threadId} citeTo={citeTo} working={working} embedded={embedded} offline={offline} inVoiceChat={voiceChat} onVoiceChat={async () => {
        if (!threadId || !voiceChatSupported()) return;
        // Fetch the dock while the microphone prompt is up.
        void loadVoiceDock().catch(() => {});
        const problem = await requestMicrophone();
        if (problem) toast(problem); else setVoiceChat(true);
      }} />}
      {openFile && <FileViewer bot={bot} threadId={threadId} path={openFile.path} itemId={openFile.itemId} onOpenFile={openWorkspaceFile} onClose={() => setOpenFile(null)} onAsk={archived ? undefined : askAboutFile} />}
      </div>
      {exchangeBot && !embedded && <BotExchange bot={bot} other={exchangeBot} loading={<section className="bot-exchange absolute inset-0 z-30 bg-chat" aria-busy="true" aria-label={`Bot exchange between ${bot.name} and ${exchangeBot.name}`} />} onFail={() => { toast(NEEDS_CONNECTION); openExchange(null); }} />}
      {!embedded && threadId && sideChat?.parentThreadId === threadId && <SideChatSheet bot={bot} parentThreadId={threadId} threadId={sideChat.threadId}><Chat key={sideChat.threadId} bot={bot} threadId={sideChat.threadId} embedded /></SideChatSheet>}
    </section>
  );
}

/**
 * A report from a thread that isn't a Bot (a launched thread, a delegated task, a thread on another machine):
 * one line like a Bot-to-Bot message, which opens to the full message and a link to the thread.
 */
function ThreadReport({ entry, bot }: { entry: Extract<Entry, { kind: "thread-report" }>; bot: Bot }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  // Subscribed so the badge drops once the machines load and name this machine's own environment id.
  useApp((s) => s.machines);
  const remote = entry.sender?.environmentId ? threadTarget(threadKey({ threadId: entry.sender.threadId, environmentId: entry.sender.environmentId })).environmentId ?? null : null;
  return (
    <div className="thread-report fade-up flex flex-col items-center px-2 py-3 text-[12.5px] text-muted">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)} className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1 hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2">
        <span className="shrink-0">Message from</span>
        {/* The sender's name gives way last: the summary shrinks first, then the machine. */}
        <span className="min-w-[4ch] shrink-[0.1] truncate text-fg" title={entry.title}>{entry.title}</span>
        {remote && <MachineBadge environmentId={remote} className="min-w-0 shrink-[0.5]" />}
        {entry.summary && <span className="min-w-0 flex-1 basis-0 truncate text-left" title={entry.summary}>· {entry.summary}</span>}
        <ChevronDown size={13} aria-hidden="true" className={clsx("shrink-0 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div id={bodyId} className="mt-2 w-full max-w-[640px] min-w-0 rounded-2xl bg-card px-3.5 py-2.5 text-left">
          <div className="md text-[14px] leading-[22px] text-fg [overflow-wrap:anywhere]"><MessageImages><MessageContent text={entry.text} /></MessageImages></div>
          <div className="mt-1.5 flex items-center justify-between gap-3 text-[12px]">
            <MessageTime at={entry.at} />
            {entry.sender && <ReportThreadLink bot={bot} sender={entry.sender} title={entry.title} />}
          </div>
        </div>
      )}
    </div>
  );
}

/** Opens the sending thread beside this Bot; a machine the gateway can't reach hands off to T3 Code. */
function ReportThreadLink({ bot, sender, title }: { bot: Bot; sender: { threadId: string; environmentId: string | null }; title: string }) {
  const machine = useApp((s) => sender.environmentId ? s.machines?.find((candidate) => candidate.environmentId === sender.environmentId) : undefined);
  // threadKey reads this machine's own environment id as a local thread.
  const key = threadKey({ threadId: sender.threadId, environmentId: sender.environmentId ?? undefined });
  const local = !threadTarget(key).environmentId;
  const inApp = local || (!!machine && machine.route !== "none");
  const href = local ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&thread=${encodeURIComponent(sender.threadId)}`
    : inApp ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&environment=${encodeURIComponent(sender.environmentId!)}&thread=${encodeURIComponent(sender.threadId)}`
    : threadLink({ kind: "remote", threadId: sender.threadId, environmentId: sender.environmentId!, label: machine?.label ?? "Another machine" });
  return <a className="md-link shrink-0" href={href} target={inApp ? undefined : "_blank"} rel={inApp ? undefined : "noreferrer"} title={`Open ${title}`} data-thread-id={sender.threadId} onClick={(e) => {
    if (inApp && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); selectThread(bot, key); }
  }}>Open thread</a>;
}

function ReplyChip({ quote, onJump }: { quote: ReplyQuote; onJump?: (quote: ReplyQuote) => void }) {
  const text = replyText(quote), label = replyLabel(text);
  // The visible quote is the button's name (WCAG 2.5.3); the description carries what a click does.
  if (typeof quote === "string" || !onJump) return <div><p className="chat-reply-chip" title={text}>{label}</p></div>;
  return <button type="button" className="chat-reply-chip" title={text} aria-description="Jump to quoted message" onClick={() => onJump(quote)}>{label}</button>;
}

function duration(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/** "Thinking…" under the transcript. Its phrase rotates on a timer here, not in the whole chat. */
const WorkingLine = memo(function WorkingLine({ threadId, shape, color, picture, petdex, phrases }: { threadId: string | null; shape: Bot["shape"]; color: Bot["color"]; picture: Bot["avatarImage"]; petdex: Bot["avatarPetdex"]; phrases: string }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((x) => x + 1), 3500);
    return () => window.clearInterval(t);
  }, []);
  const list = phrases ? phrases.split("\n") : [];
  return (
    <div className="fade-up flex items-center gap-2 py-2 pl-1 text-[13px]">
      <ActivityAvatar threadId={threadId} status="working" shape={shape} color={color} picture={picture} petdex={petdex} size={20} />
      <span className="shimmer-text">{list.length ? list[tick % list.length] : ""}</span>
    </div>
  );
});

const EntryView = memo(function EntryView({ entry, prevKind, bot, threadId, onOpenFile, onReply, onCite, onJump, accent, onAsk }: { entry: Entry; prevKind?: Entry["kind"]; bot: Bot; threadId: string; onOpenFile: (p: string) => void; onReply?: (text: string, itemId?: string, partial?: boolean) => void; onCite?: (text: string) => void; onJump?: (quote: ReplyQuote) => void; accent: string; onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void> }) {
  const tight = prevKind === entry.kind && (entry.kind === "bot" || entry.kind === "user");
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
      return <BotEvent bots={entry.bots} count={entry.count} />;
    case "user":
      return (
        <MessageImages>
        <div className={clsx("fade-up flex flex-col items-end", tight ? "mt-1" : "mt-3")}>
        <ChatMessageActions text={entry.text} at={entry.at} threadId={threadId} itemId={entry.id} runId={entry.runId} onReply={onReply} onCite={onCite} side="user" className="flex w-full flex-col items-end">
          {entry.replyTo && <ReplyChip quote={entry.replyTo} onJump={onJump} />}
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
    case "thread-report":
      return <ThreadReport entry={entry} bot={bot} />;
    case "bot":
      return (
        <MessageImages>
          <div className={tight ? "mt-1" : "mt-3"}>
            {entry.attachments.length > 0 && <AttachmentList attachments={entry.attachments} align="start" onAsk={onAsk} />}
            {entry.text && <BotBubble text={entry.text} at={entry.at} threadId={threadId} itemId={entry.id} runId={entry.runId} onReply={onReply} onCite={onCite} streaming={entry.streaming} />}
            <MessageTime at={entry.at} className="mt-0.5 block px-1" />
          </div>
        </MessageImages>
      );
    case "approval":
      return <ApprovalCard entry={entry} threadId={threadId} />;
    case "question":
      // Archived conversations pass no reply handler: they are read-only.
      return <QuestionCard entry={entry} threadId={threadId} readOnly={!onReply} />;
    case "secret":
      return <SecretCard entry={entry} threadId={threadId} />;
    case "mcp-sign-in":
      return <McpSignInCard notice={entry.notice} />;
    case "subagent":
      return <SubagentCard entry={entry} bot={bot} threadId={threadId} />;
    case "plan":
      return <PlanItemMessage item={entry.item} threadId={threadId} />;
    case "file":
      return <FileCard entry={entry} bot={bot} onOpen={onOpenFile} />;
    case "image":
      return <ToolImage entry={entry} threadId={threadId} botName={bot.name} />;
    case "page":
      return <PageCard entry={entry} threadId={threadId} onAsk={onAsk ? (text) => onAsk(entry.title, text, entry.artifactPath ?? `attachment:${entry.attachmentId}`) : undefined} />;
    case "error":
      return <ErrorLine message={entry.message} detail={entry.detail} link={entry.link} />;
    case "card":
      return <RequestCard entry={entry} threadId={threadId} />;
    case "timeline":
      return <TimelineLine entry={entry} bot={bot} threadId={threadId} />;
    case "unknown":
      return <UnknownItemLine entry={entry} threadId={threadId} />;
    case "tool-group":
      return <ToolCallGroup entry={entry} />;
  }
});

export function BotBubble({ text, at, threadId, itemId, runId, onReply, onCite, streaming = false }: { text: string; at?: string; threadId?: string; itemId?: string; runId?: string | null; onReply?: (text: string, itemId?: string, partial?: boolean) => void; onCite?: (text: string) => void; streaming?: boolean }) {
  // Agents often write several short paragraphs; they read best as stacked bubbles.
  const workspace = useContext(WorkspaceFileContext);
  // Files linked here open as this message saw them. A message still streaming shows the live file: the Bot
  // may still be writing it, and the snapshot is taken once the message is complete.
  const bubbleWorkspace = useMemo(() => (workspace && itemId && !streaming ? { ...workspace, itemId } : workspace), [workspace, itemId, streaming]);
  // A bubble that is only a file link is drawn by the file stack below, with its card, player or thumbnail.
  const parts = splitBubbles(text).filter((part) => !workspace || !soloMarkdownLink(part, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath)));
  const stackPaths = useMemo(() => workspace ? new Set(messageFileLinks(text, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath)).map((link) => link.path)) : null, [text, workspace]);
  return (
    <ChatMessageActions text={text} at={at} threadId={threadId} itemId={itemId} runId={runId} onReply={onReply} onCite={onCite} side="bot">
      <WorkspaceFileContext value={bubbleWorkspace}>
        <MessageImages>
          <FileStackContext.Provider value={stackPaths}>
          <div data-message-body="markdown" className="stack-left flex flex-col items-start gap-1">
            {parts.map((p, i) => {
              // Keep the same block split during and after streaming so tables, diagrams,
              // and highlighted code blocks stay mounted and preserve interactive state across completion.
              const blocks = parts.length === 1 ? markdownBlocks(p) : [p];
              const activeBubble = streaming && i === parts.length - 1;
              return (
                <div key={i} className="md bubble fade-up rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px] break-words">
                  {blocks.map((block, b) => (
                    <MessageContent key={b} text={block} isAnimating={activeBubble && b === blocks.length - 1} />
                  ))}
                </div>
              );
            })}
            <MessageFileStack text={text} />
          </div>
          </FileStackContext.Provider>
        </MessageImages>
      </WorkspaceFileContext>
    </ChatMessageActions>
  );
}

const MESSAGE_COMPONENTS = { a: MessageLink, p: MessageParagraph, img: WorkspaceMessageImage };

const MessageContent = memo(function MessageContent({ text, isAnimating = false }: { text: string; isAnimating?: boolean }) {
  const workspace = useContext(WorkspaceFileContext);
  const bots = useApp((s) => s.bots);
  // Bot polling replaces objects even when names have not changed. Markdown
  // parsing depends on those names, not on labels, run status or timestamps.
  const referencesKey = JSON.stringify(Object.values(bots).map((b) => ({ slug: b.slug, name: b.name })));
  const urlTransform = useCallback(
    (url: string) =>
      parseThreadLink(url) || url.startsWith("bot:") || (workspace && workspaceLinkPath(url, workspace.workspaceRoot, workspace.fromPath))
        ? url
        : defaultUrlTransform(url),
    [workspace],
  );
  return useMemo(
    () => (
      <RichMarkdown
        bots={Object.values(bots).map((b) => ({ slug: b.slug, name: b.name }))}
        components={MESSAGE_COMPONENTS}
        urlTransform={urlTransform}
        isAnimating={isAnimating}
      >
        {text}
      </RichMarkdown>
    ),
    [text, referencesKey, urlTransform, isAnimating],
  );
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
  return <DocumentCard name={name} detail={fileTypeLabel(solo.path)} kind={fileGlyphKind(solo.path)} workspacePath={solo.path} onOpen={() => workspace.openFile(solo.path, { itemId: workspace.itemId })} />;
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
      return <button className={`bot-mention inline-flex items-center gap-1 rounded-md align-baseline font-medium hover:bg-hover hover:underline ${MENTION_FOCUS}`} style={{ color: botTextColor(owner.color) }} onClick={() => selectThread(owner, thread.id)}><Avatar shape={identity.shape} color={identity.color} picture={identity.avatarImage} petdex={identity.avatarPetdex} size={14} />{identity.name}</button>;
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
  if (path && workspace) return <button className="text-left underline" onClick={() => workspace.openFile(path, { itemId: workspace.itemId })}>{children}</button>;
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


function AttachmentList({ attachments, align, onAsk }: { attachments: unknown[]; align?: "start" | "end"; onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void> }) {
  const threadId = useContext(WorkspaceFileContext)?.threadId;
  return <ChatAttachmentList attachments={attachments} align={align} onAsk={onAsk} owner={threadId ? `view:${threadId}` : undefined} />;
}

/** What the agent is doing right now, shown under its name. Quiet states show nothing. */
function statusLine(status: string) {
  return status === "working" ? "Working…" : status === "waiting" ? "Waiting for you" : status === "failed" ? "Something went wrong" : "";
}

// ---------- file viewer ----------
function FileViewer({ bot, threadId, path, itemId, onClose, onOpenFile, onAsk }: { bot: Bot; threadId: string | null; path: string; itemId?: string; onClose: () => void; onOpenFile: (path: string, options?: { itemId?: string }) => void; onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void> }) {
  const validated = workspaceFilePath(path);
  const ask = validated && onAsk ? (text: string) => onAsk(validated.split("/").at(-1) ?? validated, text, validated) : undefined;
  return <WorkspaceFileContext value={{ workspaceRoot: bot.workspaceRoot, threadId, fromPath: validated ?? undefined, openFile: onOpenFile }}>
    <WorkspaceResourceViewer key={`${itemId ?? "live"}:${path}`} itemId={itemId} resource={threadId && validated ? { _tag: "workspace-file", threadId, path: validated } : null} title={validated ?? "File unavailable"} onClose={onClose} onAsk={ask} renderText={(content) => /\.md$/i.test(path) ? <MessageContent text={content} /> : <pre className="whitespace-pre-wrap">{content}</pre>} />
  </WorkspaceFileContext>;
}
