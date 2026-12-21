import { botBadge, newlyPending, notificationContent, notificationTarget, threadRoute, waitingThread } from "../lib/notification";
import { appRouteUrl } from "../../../shared/deep-link.mts";
import { enablePushNotifications, pushSubscriptionActive, pushTurnedOff } from "../lib/push";
import { effectiveAlerts, routineOwner, routinePlace, routineTag } from "../lib/routineAlerts";
import { isSideChat } from "../lib/sideChats";
import { pendingCardFor, shellWithCard, withPendingCard } from "../lib/t3Cards";
import type { Bot, ScheduledTask, ThreadPreview, ThreadShell } from "../lib/types";
import { get, set } from "./context";
import { isSnoozed, previewForThread, refreshPreviews } from "./botsSlice";
import { openAppLink } from "./authSlice";
import { select } from "./uiSlice";
import { ACTIVE_RUN_STATUSES, taskMode } from "./threadHelpers";

const LEGACY_WAITING = new Set(["Waiting for you", "A side chat is waiting for you"]);
const pageNotices = new Map<string, Notification>();

// Runs that ended on a T3 card only a one-off preview saw (a thread not open here): their notice stays
// until that thread runs again, since nothing else here can tell the card was answered.
const cardWaits = new Map<string, string | null>();
const waitsOnCard = (id: string) => {
  const thread = get().threads[id];
  return !!thread && cardWaits.has(id) && cardWaits.get(id) === (thread.latestRunId ?? null) && !thread.activeRunId;
};

export function watchedView(): { bot: string | null; room: string | null; thread: string | null } {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return { bot: null, room: null, thread: null };
  const state = get();
  if (state.page === "room" && state.selectedRoom) return { bot: null, room: state.selectedRoom, thread: null };
  if (state.page) return { bot: null, room: null, thread: null };
  return { bot: state.selected, room: null, thread: state.selectedThreadId };
}

function watchingThread(bot: Bot, threadId: string): boolean {
  const view = watchedView();
  return view.bot === bot.slug && (view.thread ?? bot.mainThreadId) === threadId;
}

function botByThread(thread: ThreadShell): Bot | null {
  const side = isSideChat(thread);
  const mainThreadId = side ? thread.lineage.parentThreadId : thread.id;
  return mainThreadId ? Object.values(get().bots).find((bot) => bot.mainThreadId === mainThreadId) ?? null : null;
}

function boundRoutine(threadId: string, bots: Bot[]): { task: ScheduledTask; bot: Bot } | null {
  const state = get();
  const candidates = state.tasks.filter((task) => task.threadId === threadId && taskMode(task) !== "new_thread");
  if (candidates.length !== 1) return null;
  const task = candidates[0];
  const owner = routineOwner(task, bots, state.routineAlerts);
  if (owner.kind !== "bot" || owner.bot.hidden) return null;
  return { task, bot: owner.bot };
}

function previewRoutine(preview: ThreadPreview | null | undefined, bots: Bot[], projectId: string | null | undefined): { task: ScheduledTask; bot: Bot } | null {
  if (!preview?.routine?.taskId) return null;
  const state = get();
  const task = state.tasks.find((entry) => entry.id === preview.routine!.taskId);
  if (!task || (task.projectId && projectId && task.projectId !== projectId)) return null;
  const owner = routineOwner(task, bots, state.routineAlerts);
  if (owner.kind !== "bot" || owner.bot.hidden) return null;
  return { task, bot: owner.bot };
}

function terminalInterested(thread: ThreadShell, failed: boolean): boolean {
  const state = get();
  const bots = Object.values(state.bots);
  const bound = boundRoutine(thread.id, bots);
  if (bound) {
    const place = routinePlace(bound.task, bound.bot);
    const alerts = effectiveAlerts(state.routineAlerts[bound.task.id], place);
    // A run that ends on a T3 card waits on the user: a waiting alert needs the finish looked at too.
    return failed ? alerts.failed : place === "chat" || alerts.finished || alerts.waiting;
  }
  const owner = botByThread(thread);
  const chatTasks = owner ? state.tasks.filter((task) => task.threadId === owner.mainThreadId) : [];
  if (chatTasks.some((task) => effectiveAlerts(state.routineAlerts[task.id], "chat")[failed ? "failed" : "finished"])) return true;
  if (!owner && state.tasks.some((task) => task.threadId === thread.id && taskMode(task) !== "new_thread"
    && effectiveAlerts(state.routineAlerts[task.id], "own")[failed ? "failed" : "finished"])) return true;
  if (owner) return !failed;
  return state.tasks.some((task) => task.projectId === thread.projectId && taskMode(task) === "new_thread"
    && effectiveAlerts(state.routineAlerts[task.id], "new")[failed ? "failed" : "finished"]);
}

export function notifyIfNeeded(prev: ThreadShell | undefined, next: ThreadShell) {
  if (!prev) return;
  if (prev.pendingRuntimeRequest && !next.pendingRuntimeRequest) closeAnsweredNotifications();
  if (next.archivedAt || isSnoozed(next) || next.lineage.relationshipToParent === "subagent") return;
  // A thread already waiting can be asked again before the first request is answered: the newer
  // request id is a new ask, while a refresh of the same one stays quiet. Its notice replaces the
  // older one, since a wait's tag is its conversation.
  if (newlyPending(prev, next)) {
    void waitingNotification(next).catch(() => {});
    return;
  }
  const side = isSideChat(next);
  const terminal = !side && (ACTIVE_RUN_STATUSES as readonly string[]).includes(prev.activityRunStatus ?? prev.status) && (next.status === "completed" || next.status === "failed");
  if (terminal && terminalInterested(next, next.status === "failed")) void completionNotification(next).catch(() => {});
}

async function waitingNotification(thread: ThreadShell) {
  const bots = Object.values(get().bots);
  const bound = boundRoutine(thread.id, bots);
  const boundPlace = bound ? routinePlace(bound.task, bound.bot) : null;
  const newThreadInterest = get().tasks.some((task) => task.projectId === thread.projectId && taskMode(task) === "new_thread"
    && get().routineAlerts[task.id]?.alerts?.waiting === true);
  const explicitWaiting = get().tasks.some((task) => task.threadId === thread.id && taskMode(task) !== "new_thread"
    && typeof get().routineAlerts[task.id]?.alerts?.waiting === "boolean");
  const preview = boundPlace === "chat" || newThreadInterest || explicitWaiting ? await previewForThread(thread) : undefined;
  const routine = previewRoutine(preview, bots, thread.projectId);
  if (routine) {
    if (routine.bot.notifications === false) return;
    const alerts = effectiveAlerts(get().routineAlerts[routine.task.id], routinePlace(routine.task, routine.bot));
    if (!alerts.waiting || watchingThread(routine.bot, thread.id)) return;
    return notifyRoutine(routine.bot, routine.task, "waiting", thread.id, "Needs attention");
  }
  const owner = botByThread(thread);
  if (!owner || owner.notifications === false || owner.hidden || watchingThread(owner, thread.id)) return;
  return notify(owner, isSideChat(thread) ? "A side chat is waiting for you" : "Waiting for you", "waiting", thread.id, thread.pendingRuntimeRequest?.id);
}

export function closeAnsweredNotifications() {
  const waits = (thread?: ThreadShell) => !!thread?.pendingRuntimeRequest && !thread.archivedAt;
  void closeNotifications((tag, body) => {
    const { threads, bots } = get();
    const id = waitingThread(tag);
    if (id !== null) return !!threads[id] && !waits(shellWithCard(get(), id)) && !waitsOnCard(id);
    const bot = Object.values(bots).find((b) => b.slug === tag);
    if (!bot || !LEGACY_WAITING.has(body)) return false;
    return !Object.values(threads).some((thread) => waits(thread) && (thread.id === bot.mainThreadId || (isSideChat(thread) && thread.lineage.parentThreadId === bot.mainThreadId)));
  });
}

export async function completionNotification(completed: ThreadShell) {
  const isMain = Object.values(get().bots).some((bot) => bot.mainThreadId === completed.id);
  const preview = isMain ? (await refreshPreviews())[completed.id] : await previewForThread(completed);
  const bots = Object.values(get().bots);
  const routine = previewRoutine(preview, bots, completed.projectId);
  const failed = completed.status === "failed";
  const runStarted = completed.latestRunStartedAt ?? completed.latestRunRequestedAt ?? completed.latestUserMessageAt;
  const fresh = preview?.role === "assistant" && preview.at && (!runStarted || preview.at >= runStarted);
  const current = get().threads[completed.id];
  if (current && current.latestRunId !== completed.latestRunId) return;
  // The run ended on a T3 move or feedback card: that waits on the user, as an approval would.
  const card = !failed ? pendingCardFor(get(), completed.id) ?? preview?.pendingCard ?? null : null;
  if (card && !current?.pendingRuntimeRequest) {
    cardWaits.set(completed.id, completed.latestRunId ?? null);
    return waitingNotification(withPendingCard(completed, card));
  }
  if (routine) {
    // Record the quiet run before any alert switch: a muted routine still must not mark the Bot unread.
    const quiet = !failed && fresh && preview?.pass === true;
    if (quiet && completed.latestRunId) set((s) => ({ quietRuns: { ...s.quietRuns, [completed.id]: completed.latestRunId! } }));
    if (routine.bot.notifications === false) return;
    const alerts = effectiveAlerts(get().routineAlerts[routine.task.id], routinePlace(routine.task, routine.bot));
    if ((failed && !alerts.failed) || (!failed && !alerts.finished)) return;
    if (quiet) return;
    if (watchingThread(routine.bot, completed.id)) return;
    const body = failed ? "The run failed" : fresh ? preview.text.slice(0, 140) : "Finished";
    return notifyRoutine(routine.bot, routine.task, failed ? "failed" : "finished", completed.id, body);
  }
  const bot = botByThread(completed);
  if (!bot || failed || bot.notifications === false || bot.hidden || watchingThread(bot, completed.id)) return;
  return notify(bot, fresh ? preview.text.slice(0, 140) : "Finished", "finished", completed.id);
}

async function notify(bot: Bot, body: string, kind: "finished" | "waiting", threadId: string, request?: string) {
  const target = notificationTarget(bot.slug, kind, threadId, request);
  return showNotice(bot, threadId, kind, bot.name, body, target);
}

async function notifyRoutine(bot: Bot, task: ScheduledTask, kind: "finished" | "waiting" | "failed", threadId: string, body: string) {
  const target = kind === "waiting" ? notificationTarget(bot.slug, "waiting", threadId, shellWithCard(get(), threadId)?.pendingRuntimeRequest?.id) : { tag: routineTag(task.id), url: appRouteUrl({ bot: bot.slug, ...threadRoute(threadId) }) };
  return showNotice(bot, threadId, kind, `${bot.name} · ${task.title}`, body, target);
}

async function showNotice(bot: Bot, threadId: string, kind: "finished" | "waiting" | "failed", title: string, body: string, target: { tag: string; url: string }) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const { title: shownTitle, options } = notificationContent({
    title, body, tag: target.tag, url: target.url,
    icon: `/api/bots/${encodeURIComponent(bot.slug)}/avatar.png`,
    badge: botBadge(bot),
    timestamp: Date.now(),
  });
  const stale = () => {
    const thread = shellWithCard(get(), threadId);
    return kind === "waiting" && ((!thread?.pendingRuntimeRequest && !waitsOnCard(threadId)) || !!thread?.archivedAt);
  };
  const registration = await navigator.serviceWorker?.getRegistration();
  // A live push subscription means the gateway notifies this device through the worker. A page
  // notice here would be a second copy on browsers that ignore the tag (iOS Safari stacks both).
  if (await pushSubscriptionActive(registration)) return;
  if (registration) {
    await registration.showNotification(shownTitle, options);
    if (stale()) void closeNotifications((tag) => tag === target.tag);
    return;
  }
  const notification = new Notification(shownTitle, options);
  pageNotices.get(target.tag)?.close();
  pageNotices.set(target.tag, notification);
  notification.onclose = () => { if (pageNotices.get(target.tag) === notification) pageNotices.delete(target.tag); };
  notification.onclick = () => {
    window.focus();
    // The same link a push opens, request card included.
    if (!openAppLink(target.url)) select(bot.slug);
    notification.close();
  };
  if (stale()) notification.close();
}

async function closeNotifications(match: (tag: string, body: string) => boolean) {
  try {
    const registration = typeof navigator === "undefined" ? undefined : await navigator.serviceWorker?.getRegistration();
    for (const [tag, notification] of pageNotices) if (match(tag, notification.body)) notification.close();
    if (!registration?.getNotifications) return;
    for (const notification of await registration.getNotifications()) if (match(notification.tag, notification.body)) notification.close();
  } catch { /* A closed or unsupported notification is not an error worth showing. */ }
}

export const closeThreadNotices = (threadId: string) => void closeNotifications((tag) => waitingThread(tag) === threadId);

export function requestNotificationPermission() {
  if (pushTurnedOff()) return;
  void enablePushNotifications();
}
