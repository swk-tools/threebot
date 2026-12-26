// Ties Chrome's events, the gateway link, the leases, the questions and the hands together. No rule lives here that
// another module could hold.
import { MAX_WAITS, checkUrl, type BrowserErrorCode, type LeaseEndReason, type LeaseSnapshot } from "../../../shared/browser-protocol.mts";
import { translate } from "./cdp.mts";
import { RETRY_ALARM, createGatewayLink, type CommandFrame, type LinkDeps } from "./gateway-link.mts";
import { createLeases, updatesFor } from "./leases.mts";
import { createQuestions, type Surface } from "./questions.mts";
import { createTabDriver } from "./tab-driver.mts";
import { Refusal, type Bot, type LeaseRecord, type LocalState, type Question, type Run } from "./types.mts";

/** A Bot the person refused isn't asked about again for this long. */
const REFUSED_MS = 10 * 60_000;
const SYNC_DELAY_MS = 250;

export function start(options: { surface?: Surface | null; link?: Partial<LinkDeps> } = {}) {
  let local: LocalState = { pairing: null, halted: null, bots: [] };
  const ready = chrome.storage.local.get("state").then((stored) => { if (stored.state) local = stored.state as LocalState; });
  const load = async () => { await ready; return local; };
  const save = async (state: LocalState) => { local = state; await chrome.storage.local.set({ state }); };

  const questions = createQuestions();
  questions.setSurface(options.surface ?? null);
  const refused = new Map<string, number>();
  /** Commands running now, so a lost connection cuts them off. */
  const running = new Set<{ cancelled: boolean }>();

  const driver = createTabDriver({
    onCancel: (tabId) => void leases.ready.then(() => {
      const leaseId = leases.leaseOf(tabId);
      if (leaseId) return leases.end(leaseId, "debugger_cancelled", true);
    }),
  });

  const leases = createLeases({
    async load() { return ((await chrome.storage.session.get("leases")).leases ?? []) as LeaseRecord[]; },
    save: (records) => chrome.storage.session.set({ leases: records }),
    send: (frame) => link.send(frame),
    policy: () => link.policy(),
    cancel: (leaseId) => questions.cancel(leaseId),
    release: (tabId) => driver.release(tabId),
    async authorize(bot: Bot, url: string, leaseId: string) {
      const same = (entry: Bot) => entry.slug === bot.slug && entry.instance === bot.instance;
      if ((await load()).bots.some(same)) return;
      const key = `${bot.slug}\n${bot.instance}`;
      if ((refused.get(key) ?? 0) > Date.now()) throw new Refusal("refused_by_user");
      // Asking counts as waiting on this command, so the gateway gives it time.
      await ask(leaseId, bot, { type: "bot", host: URL.parse(url)?.host ?? "" }, () => { refused.set(key, Date.now() + REFUSED_MS); });
      await save({ ...local, bots: [...local.bots.filter((entry) => !same(entry)), bot] });
    },
  });

  /** Commands being run, by lease, so questions can tell the gateway to wait. */
  const commands = new Map<string, { id: string; waits: number }>();

  async function ask(leaseId: string, bot: Bot, question: Question, onNo?: () => void) {
    const command = commands.get(leaseId);
    const pending = questions.ask(question, bot, leaseId);
    // Nothing on screen means no answer is coming: don't make the gateway wait.
    if (command && questions.current() && command.waits++ < MAX_WAITS) link.send({ type: "waiting", id: command.id });
    const answer = await pending;
    if (answer === "yes") return;
    if (answer === "no") onNo?.();
    throw new Refusal(answer === "timeout" ? "confirmation_timeout" : "refused_by_user");
  }

  function runFor(leaseId: string, epoch: number, deadlineMs: number, ticket: { cancelled: boolean }, tabId?: number): Run {
    let deadline = Date.now() + deadlineMs;
    return {
      guard() {
        if (ticket.cancelled) throw new Refusal("device_offline");
        leases.guard(leaseId, epoch, tabId);
        if (Date.now() > deadline) throw new Refusal("timeout");
      },
      policy() {
        const policy = link.policy();
        if (!policy) throw new Refusal("browser_error", "No address policy yet.");
        return policy;
      },
      async ask(question) {
        const bot = leases.bot(leaseId);
        if (!bot) throw new Refusal("lease_ended");
        await ask(leaseId, bot, question);
        // The person may have taken the tab out of the group while being asked: `guard` must see it.
        await leases.sync();
        deadline = Date.now() + deadlineMs;
      },
    };
  }

  function failed(id: string, error: unknown) {
    const { code, message } = error instanceof Refusal ? error : translate(error);
    link.send({ type: "result", id, ok: false, error: { code: code as BrowserErrorCode, message: message.slice(0, 500) } });
  }

  async function answered(id: string, leaseId: string, data: unknown) {
    await leases.sync();
    const lease = leases.snapshot(leaseId);
    if (!lease) throw new Refusal("lease_ended");
    link.send({ type: "result", id, ok: true, lease, data });
  }

  async function open(frame: Extract<CommandFrame, { type: "lease.open" }>) {
    commands.set(frame.leaseId, { id: frame.id, waits: 0 });
    try {
      await leases.open(frame.leaseId, frame.bot, frame.url);
      const tabId = leases.snapshot(frame.leaseId)?.tabs[0]?.tabId;
      const tab = tabId === undefined ? null : await chrome.tabs.get(tabId);
      const policy = link.policy();
      await answered(frame.id, frame.leaseId, tab?.url && policy && checkUrl(tab.url, policy).ok ? { url: tab.url, title: tab.title ?? "" } : {});
    } catch (error) {
      failed(frame.id, error);
    } finally {
      commands.delete(frame.leaseId);
    }
  }

  async function command(frame: Extract<CommandFrame, { type: "cmd" }>) {
    const { id, leaseId, epoch, deadlineMs } = frame;
    const ticket = { cancelled: false };
    running.add(ticket);
    const wire = frame.command;
    const run = runFor(leaseId, epoch, deadlineMs, ticket, wire.op === "openTab" ? undefined : wire.tabId);
    commands.set(leaseId, { id, waits: 0 });
    let sent = false;
    try {
      await leases.sync();
      run.guard();
      let data: unknown = {};
      if (wire.op === "openTab") {
        await leases.openTab(leaseId, wire.url, () => run.guard());
        sent = true;
      } else if (wire.op === "closeTab") {
        await leases.closeTab(leaseId, wire.tabId, () => run.guard());
        sent = true;
      } else {
        // The tab's own address, before anything inside it is touched.
        const url = (await chrome.tabs.get(wire.tabId)).url;
        const leaving = wire.op === "act" && wire.action.type === "navigate";
        if (!leaving && !checkUrl(url, run.policy()).ok) throw new Refusal("url_blocked");
        if (wire.op === "snapshot") data = await driver.snapshot(wire.tabId, run);
        else if (wire.op === "screenshot") data = await driver.screenshot(wire.tabId, run);
        else {
          data = await driver.act(wire.tabId, wire.action, run);
          sent = true;
        }
      }
      await answered(id, leaseId, data);
    } catch (error) {
      failed(id, sent ? new Refusal("ambiguous_outcome") : error);
    } finally {
      running.delete(ticket);
      // The gateway may have given up on this command and sent the next one.
      if (commands.get(leaseId)?.id === id) commands.delete(leaseId);
    }
  }

  /** What the last `hello` told the gateway this browser holds. */
  let told: LeaseSnapshot[] = [];

  const link = createGatewayLink({
    version: chrome.runtime.getManifest().version,
    label: `Browser on ${globalThis.navigator?.platform || "this computer"}`,
    load,
    save,
    async leases() {
      await leases.sync();
      return told = leases.all();
    },
    onWelcome(kept) {
      void (async () => {
        await leases.ready;
        const honoured = new Set(kept);
        const live = new Set(leases.all().map((entry) => entry.leaseId));
        // Whatever changed while the hello was on its way, the groups that lost tabs first.
        for (const lease of updatesFor(told, leases.all().filter((entry) => honoured.has(entry.leaseId)))) link.send({ type: "lease.update", lease });
        for (const leaseId of honoured) if (!live.has(leaseId)) link.send({ type: "lease.ended", leaseId, reason: "browser_lost" });
        for (const lease of leases.all()) if (!honoured.has(lease.leaseId)) await leases.end(lease.leaseId, "unknown_lease");
        await leases.sync();
      })();
    },
    onCommand(frame) {
      if (frame.type === "lease.open") void open(frame);
      else if (frame.type === "cmd") void command(frame);
      else void leases.end(frame.leaseId, frame.reason as LeaseEndReason);
    },
    onDrop() {
      questions.cancel();
      for (const ticket of running) ticket.cancelled = true;
      leases.abortOpening();
    },
    onUnpaired() {
      refused.clear();
      void leases.ready.then(async () => { for (const lease of leases.all()) await leases.end(lease.leaseId, "browser_lost"); });
    },
    ...options.link,
  });

  // Chrome only wakes a worker for listeners registered while it starts; each one waits for the stored state.
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => void leases.sync(), SYNC_DELAY_MS);
  };
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.id !== undefined && tab.openerTabId !== undefined) void leases.opened(tab.id, tab.openerTabId);
    changed();
  });
  chrome.tabs.onUpdated.addListener((_, change) => { if (change.url !== undefined || change.groupId !== undefined) changed(); });
  chrome.tabs.onRemoved.addListener((tabId) => { driver.forget(tabId); changed(); });
  chrome.tabs.onReplaced.addListener((added, removed) => { driver.forget(removed); void leases.replaced(added, removed); });
  chrome.tabs.onAttached.addListener(changed);
  chrome.tabs.onDetached.addListener(changed);
  chrome.tabGroups.onRemoved.addListener(changed);
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === RETRY_ALARM) void link.ensure(); });
  chrome.runtime.onStartup.addListener(() => void link.ensure());
  chrome.runtime.onInstalled.addListener(() => void link.ensure());
  chrome.commands.onCommand.addListener((name) => { if (name === "stop-all") void leases.stopAll(); });
  void link.ensure();

  return { link, leases, questions };
}
