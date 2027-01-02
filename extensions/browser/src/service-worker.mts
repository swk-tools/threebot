// Ties Chrome's events, the gateway link, the leases, the questions and the hands together. No rule lives here that
// another module could hold.
import { MAX_LEASE_TABS, MAX_WAITS, STOPPED_MESSAGE, checkUrl, type BrowserErrorCode, type LeaseEndReason, type LeaseSnapshot } from "../../../shared/browser-protocol.mts";
import { translate } from "./cdp.mts";
import { createEmbedAuth } from "./embed-auth.mts";
import { RETRY_ALARM, createGatewayLink, type CommandFrame, type LinkDeps } from "./gateway-link.mts";
import { createLeases, sameBot, updatesFor } from "./leases.mts";
import { createPanelHost } from "./panel-host.mts";
import { createQuestions, type Surface } from "./questions.mts";
import { createTabDriver } from "./tab-driver.mts";
import { Refusal, type Bot, type LeaseRecord, type GroupProblem, type LocalState, type PanelRequest, type PanelState, type Question, type Run } from "./types.mts";

/** A Bot the person refused isn't asked about again for this long. */
const REFUSED_MS = 10 * 60_000;
const SYNC_DELAY_MS = 250;

export function start(options: { surface?: Surface | null; link?: Partial<LinkDeps> } = {}) {
  let local: LocalState = { pairing: null, halted: null, bots: [] };
  /** Until when a Bot the person refused or stopped is refused. Kept on disk: neither the worker nor the browser restarting ends it. */
  let refused = new Map<string, number>();
  const ready = Promise.all([chrome.storage.local.get("state"), chrome.storage.local.get("refused")]).then(([stored, held]) => {
    if (stored.state) local = stored.state as LocalState;
    if (held.refused) refused = new Map([...Object.entries(held.refused as Record<string, number>), ...refused]);
  });
  const load = async () => { await ready; return local; };
  const save = async (state: LocalState) => { local = state; await chrome.storage.local.set({ state }); };

  const questions = createQuestions();
  const openingFor = new Map<string, Bot>();
  /** Commands running now, so a lost connection cuts them off. */
  const running = new Set<{ cancelled: boolean }>();
  /** The last thing that stopped each group and only the person can fix, until a command there works again. */
  const problems = new Map<string, { code: GroupProblem; tabId: number }>();

  const driver = createTabDriver({
    onCancel: (tabId) => void leases.ready.then(() => {
      const leaseId = leases.leaseOf(tabId);
      if (leaseId) return leases.end(leaseId, "debugger_cancelled", true);
    }),
  });

  const botKey = (bot: Bot) => `${bot.slug}\n${bot.instance}`;
  const isHeldOff = (bot: Bot) => (refused.get(botKey(bot)) ?? 0) > Date.now();
  /** In force at once; the promise is only for it being saved. */
  function holdOff(bots: Iterable<Bot | null | undefined>, ms = REFUSED_MS): Promise<void> {
    for (const bot of bots) {
      if (!bot) continue;
      if (ms > 0) refused.set(botKey(bot), Date.now() + ms);
      else refused.delete(botKey(bot));
    }
    for (const [key, until] of refused) if (until <= Date.now()) refused.delete(key);
    return chrome.storage.local.set({ refused: Object.fromEntries(refused) });
  }

  const leases = createLeases({
    async load() { return ((await chrome.storage.session.get("leases")).leases ?? []) as LeaseRecord[]; },
    save: (records) => chrome.storage.session.set({ leases: records }),
    send: (frame) => link.send(frame),
    policy: () => link.policy(),
    cancel: (leaseId) => questions.cancel(leaseId),
    release: (tabId) => driver.release(tabId),
    async authorize(bot: Bot, url: string, leaseId: string) {
      const same = (entry: Bot) => sameBot(entry, bot);
      openingFor.set(leaseId, bot);
      const { bots } = await load();
      // A Bot the user recently refused or stopped stays held off even if it was previously allowed.
      if (isHeldOff(bot)) throw new Refusal("refused_by_user", STOPPED_MESSAGE);
      if (bots.some(same)) return;
      // Asking counts as waiting on this command, so the gateway gives it time.
      await ask(leaseId, bot, { type: "bot", host: URL.parse(url)?.host ?? "" }, () => void holdOff([bot]));
      // Stopped while it was being asked about: that yes came too late.
      if (isHeldOff(bot)) throw new Refusal("refused_by_user", STOPPED_MESSAGE);
      await save({ ...local, bots: [...local.bots.filter((entry) => !same(entry)), bot] });
    },
  });

  /** Commands being run, by lease, so questions can tell the gateway to wait. */
  const commands = new Map<string, { id: string; waits: number }>();

  async function ask(leaseId: string, bot: Bot, question: Question, onNo?: () => void) {
    const command = commands.get(leaseId);
    // With nowhere to show it no answer is coming, and this isn't called: the gateway isn't made to wait.
    const answer = await questions.ask(question, bot, leaseId, () => {
      if (command && command.waits++ < MAX_WAITS) link.send({ type: "waiting", id: command.id });
    });
    if (answer === "yes") return;
    if (answer === "no") onNo?.();
    throw new Refusal(answer === "timeout" ? "confirmation_timeout" : "refused_by_user", answer === "cancelled" && isHeldOff(bot) ? STOPPED_MESSAGE : "");
  }

  function runFor(leaseId: string, epoch: number, deadlineMs: number, ticket: { cancelled: boolean }, tabId?: number): Run {
    let deadline = Date.now() + deadlineMs;
    const guard = () => {
      if (ticket.cancelled) throw new Refusal("device_offline");
      leases.guard(leaseId, epoch, tabId);
      if (Date.now() > deadline) throw new Refusal("timeout");
    };
    return {
      guard,
      verifyTab: tabId === undefined ? undefined : async () => {
        guard();
        await leases.verifyTab(leaseId, epoch, tabId);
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

  /** `bot`: whose group it was, to say so when what ended it was the person's Stop. */
  function failed(id: string, error: unknown, bot?: Bot | null) {
    let { code, message } = error instanceof Refusal ? error : translate(error);
    if (bot && isHeldOff(bot) && (code === "lease_ended" || code === "refused_by_user")) [code, message] = ["refused_by_user", STOPPED_MESSAGE];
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
      failed(frame.id, error, frame.bot);
    } finally {
      openingFor.delete(frame.leaseId);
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
    const bot = leases.bot(leaseId);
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
      problems.delete(leaseId);
      panel.changed();
    } catch (error) {
      const code = error instanceof Refusal ? error.code : translate(error).code;
      if (wire.op !== "openTab" && (code === "tab_hidden" || code === "extension_iframe_blocked")) {
        problems.set(leaseId, { code, tabId: wire.tabId });
        panel.changed();
      }
      failed(id, sent ? new Refusal("ambiguous_outcome") : error, leases.snapshot(leaseId) ? null : bot);
    } finally {
      running.delete(ticket);
      // The gateway may have given up on this command and sent the next one.
      if (commands.get(leaseId)?.id === id) commands.delete(leaseId);
    }
  }

  /** What the last `hello` told the gateway this browser holds. */
  let told: LeaseSnapshot[] = [];

  const link = createGatewayLink({
    // The full version, so two nightlies with the same number aren't the same one after `outdated`.
    version: chrome.runtime.getManifest().version_name ?? chrome.runtime.getManifest().version,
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
        for (const lease of leases.all()) {
          if (honoured.has(lease.leaseId)) continue;
          // Threebot restarted and forgot the groups. One a person had taken over must not free its Bot to open another.
          if (lease.control === "human") void holdOff([leases.bot(lease.leaseId)]);
          await leases.end(lease.leaseId, "unknown_lease");
        }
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
    onChange: () => panel.changed(),
    onUnpaired() {
      refused.clear();
      void holdOff([]);
      void embedAuth.clear();
      void leases.ready.then(async () => { for (const lease of leases.all()) await leases.end(lease.leaseId, "browser_lost"); });
    },
    ...options.link,
  });

  const embedAuth = createEmbedAuth({
    onChange: () => panel.changed(),
    onBridgeCode: async (address, code) => { await link.pair(address, code); },
  });

  async function panelState(): Promise<PanelState> {
    const state = await load();
    await leases.ready;
    for (const leaseId of problems.keys()) if (!leases.snapshot(leaseId)) problems.delete(leaseId);
    const connection = state.halted === "revoked" || state.halted === "outdated" || state.halted === "replaced" ? state.halted
      : !state.pairing ? "unpaired" : link.online() ? "online" : link.connecting() ? "connecting" : "offline";
    const groups = await Promise.all(leases.all().map(async (lease) => {
      const inGroup = await chrome.tabs.query({ groupId: lease.tabGroupId }).catch(() => []);
      const listed = new Set(lease.tabs.map((tab) => tab.tabId));
      return {
        leaseId: lease.leaseId,
        bot: leases.bot(lease.leaseId)?.name ?? "",
        botSlug: leases.bot(lease.leaseId)?.slug ?? "",
        control: lease.control,
        tabs: inGroup.filter((tab) => tab.id !== undefined && listed.has(tab.id))
          .map((tab) => ({ tabId: tab.id!, title: tab.title ?? "", host: URL.parse(tab.url ?? "")?.host ?? "" })),
        extraTabs: inGroup.length > MAX_LEASE_TABS ? inGroup.length - MAX_LEASE_TABS : 0,
        problem: problems.get(lease.leaseId)?.code ?? null,
      };
    }));
    const embed = await embedAuth.publicState();
    return { connection, address: state.pairing?.address ?? embed?.address ?? null, embed, question: questions.current(), groups, bots: state.bots };
  }

  /** Every Bot allowed here is held off, also one with nothing open: it could come a second later. */
  async function stopAll() {
    await ready;
    await leases.ready;
    const saved = holdOff([...local.bots, ...leases.all().map((lease) => leases.bot(lease.leaseId)), ...openingFor.values()]);
    await leases.stopAll();
    await saved;
  }

  /** What the person asks for in the panel. */
  async function handle(request: PanelRequest) {
    await ready;
    await leases.ready;
    switch (request.type) {
      case "answer": return questions.answer(request.id, request.yes === true);
      case "stop": {
        const saved = holdOff([leases.bot(request.leaseId) ?? openingFor.get(request.leaseId)]);
        await leases.stop(request.leaseId);
        return saved;
      }
      case "stopAll": return stopAll();
      case "takeOver": return leases.setControl(request.leaseId, "human");
      case "handBack": {
        const bot = leases.bot(request.leaseId);
        for (const lease of leases.all()) {
          const theirs = leases.bot(lease.leaseId);
          if (bot && theirs && sameBot(bot, theirs)) for (const tab of lease.tabs) driver.clearRefusals(tab.tabId);
        }
        return leases.setControl(request.leaseId, "bot");
      }
      case "startEmbedPair": {
        const res = await embedAuth.startPair(request.address);
        if (res.ok) await chrome.tabs.create({ url: res.url, active: true });
        return;
      }
      case "redeemEmbedToken": {
        await embedAuth.redeemManualToken(request.token);
        return;
      }
      case "clearEmbed": return embedAuth.clear();
      case "unpair": {
        await embedAuth.clear();
        return link.unpair();
      }
      case "resume": return link.resume();
      case "addTab": {
        const tab = await chrome.tabs.get(request.tabId);
        const policy = link.policy();
        const currentOrigin = URL.parse(tab.url ?? "")?.origin ?? "";
        const navigating = tab.status === "loading" || Boolean(tab.pendingUrl);
        // Never group a tab that navigated away from the site the user saw on the Add button.
        if (navigating || (request.expectedOrigin && currentOrigin !== request.expectedOrigin)) {
          panel.changed();
          return;
        }
        // Only what a Bot could use anyway: a web page, and not one that is blocked.
        if (!policy || !checkUrl(tab.url, policy).ok) return;
        return leases.addTab(request.leaseId, request.tabId);
      }
      case "show": {
        const problem = problems.get(request.leaseId);
        const tabId = problem?.tabId ?? leases.snapshot(request.leaseId)?.tabs[0]?.tabId;
        if (tabId === undefined) return;
        const tab = await chrome.tabs.update(tabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        if (problem?.code === "tab_hidden") problems.delete(request.leaseId);
        return;
      }
      case "forgetBot": {
        const same = (bot: Bot) => bot.slug === request.slug && bot.instance === request.instance;
        const gone = local.bots.filter(same);
        await save({ ...local, bots: local.bots.filter((bot) => !same(bot)) });
        // It will be asked about again, so a Stop from before has nothing left to hold.
        await holdOff(gone, 0);
        for (const [leaseId, bot] of openingFor) if (same(bot)) await leases.end(leaseId, "stopped");
        // Taking the permission away takes it from what is open now too.
        for (const lease of leases.all()) {
          const bot = leases.bot(lease.leaseId);
          if (bot && same(bot)) await leases.stop(lease.leaseId);
        }
      }
    }
  }

  const panel = createPanelHost({
    state: panelState,
    handle,
    pair: (address, code) => link.pair(address, code),
    redeemEmbedToken: (token) => embedAuth.redeemManualToken(token),
    shareTab: async (request) => {
      try {
        await ready;
        await leases.ready;
        const tab = await chrome.tabs.get(request.tabId);
        const policy = link.policy();
        const currentOrigin = URL.parse(tab.url ?? "")?.origin ?? "";
        const navigating = tab.status === "loading" || Boolean(tab.pendingUrl);
        if (navigating || currentOrigin !== request.expectedOrigin) {
          return { ok: false, error: "origin_changed" };
        }
        if (!policy || !checkUrl(tab.url, policy).ok) {
          return { ok: false, error: "url_blocked" };
        }
        await leases.addTab(request.leaseId, request.tabId);
        return { ok: true, leaseId: request.leaseId, origin: currentOrigin };
      } catch {
        return { ok: false, error: "bridge_offline" };
      }
    },
    question: () => questions.current(),
    dismiss: (id) => questions.answer(id, false),
  });
  questions.setSurface(options.surface === undefined ? panel.surface : options.surface);

  // Chrome only wakes a worker for listeners registered while it starts; each one waits for the stored state.
  // Group-membership events sync at once (never debounced); URL-only noise is throttled so it can't starve sync.
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (syncTimer !== undefined) return;
    syncTimer = setTimeout(() => { syncTimer = undefined; void leases.sync().then(() => panel.changed()); }, SYNC_DELAY_MS);
  };
  const syncNow = () => {
    if (syncTimer !== undefined) { clearTimeout(syncTimer); syncTimer = undefined; }
    void leases.sync().then(() => panel.changed());
  };
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.id !== undefined && tab.openerTabId !== undefined) void leases.opened(tab.id, tab.openerTabId);
    changed();
  });
  chrome.tabs.onUpdated.addListener((_, change) => {
    if (change.groupId !== undefined) syncNow();
    else if (change.url !== undefined) changed();
  });
  chrome.tabs.onRemoved.addListener((tabId) => { driver.forget(tabId); syncNow(); });
  chrome.tabs.onReplaced.addListener((added, removed) => { driver.forget(removed); void leases.replaced(added, removed); });
  chrome.tabs.onAttached.addListener(syncNow);
  chrome.tabs.onDetached.addListener(syncNow);
  chrome.tabGroups.onRemoved.addListener(syncNow);
  // Groups, control and the Bots allowed are all saved: whatever changes them shows in the panel.
  chrome.storage.onChanged.addListener(() => panel.changed());
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === RETRY_ALARM) void link.ensure(); });
  chrome.runtime.onMessageExternal?.addListener((message, sender, sendResponse) => {
    void embedAuth.handleExternalMessage(message, sender).then(sendResponse, () => sendResponse({ ok: false, error: "internal_error" }));
    return true;
  });
  chrome.runtime.onStartup.addListener(() => {
    void embedAuth.ensureDnrRule();
    void link.ensure();
  });
  chrome.runtime.onInstalled.addListener(() => {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    void embedAuth.ensureDnrRule();
    void link.ensure();
  });
  chrome.commands.onCommand.addListener((name) => {
    if (name === "stop-all") void stopAll();
  });
  void embedAuth.ensureDnrRule();
  void link.ensure();

  return { link, leases, questions };
}
