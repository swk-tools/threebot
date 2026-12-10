// The first-run wizard: guided setup from nothing to a Bot you're chatting with (rules in lib/firstRun).
// Step 1 shows only while T3 Code doesn't answer, and installs and starts it in one click; step 2 only
// while no AI account is ready. With both ready the wizard opens straight on the Bot.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Download,
  Info,
  MessageCircle,
  ShieldCheck,
  Sparkles,
  Star,
  Zap,
} from "lucide-react";
import { Avatar, type AvatarState } from "./Avatar";
import { ProviderAccountList } from "./AddProviderButton";
import { Pill, Spinner, Switch } from "./ui";
import { NextPing, PRIVACY_URL } from "./UsageStats";
import { completeT3Setup, createBot as createStoreBot, saveSettings, useApp } from "../store";
import { api, type SetupStatus } from "../lib/api";
import { STAR_URL, dismissedHere, rememberDismissedHere } from "../lib/starReminder";
import { rememberStatsAskedHere } from "../lib/statsReminder";
import { colorHex } from "../../../shared/avatar-color.mts";
import { t3http } from "../lib/t3";
import {
  AUTONOMY_LEVELS,
  DEFAULT_AUTONOMY,
  STARTER_TEMPLATES,
  T3_INSTALL_URL,
  T3_SETUP_STEPS,
  WIZARD_STEP_TITLES,
  accentTint,
  autonomyInstructions,
  firstStep,
  greeting,
  nextStep,
  previousStep,
  rememberFirstRunDone,
  stepPosition,
  t3SetupAction,
  templateById,
  visibleSteps,
  type AutonomyLevel,
  type WizardStep,
} from "../lib/firstRun";

export type WizardBot = { slug: string; name: string };
export type WizardBotInput = { name: string; label: string; instructions: string; shape: string; color: string };

const CHECK_T3_TIMEOUT_MS = 4_000;
const defaultCheckT3 = async (): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_T3_TIMEOUT_MS);
  try {
    await t3http("/.well-known/t3/environment", { signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};
const defaultCreateBot = async (input: WizardBotInput): Promise<WizardBot> => {
  const bot = await createStoreBot(input);
  return { slug: bot.slug, name: bot.name };
};

/** The gateway's one-click T3 Code setup (GET /api/setup, POST /api/setup/t3). */
export type WizardSetup = {
  status: () => Promise<SetupStatus>;
  start: () => Promise<SetupStatus>;
  /** T3 Code answers now: reconnect the app to it. */
  connected?: () => void;
};
const defaultSetup: WizardSetup = { status: () => api.setupStatus(), start: () => api.setupT3(), connected: () => completeT3Setup() };
/** How often to ask how the one-click setup is going while it runs. */
const SETUP_POLL_MS = 1_000;
const setupStepIndex = (step: string | null | undefined) => T3_SETUP_STEPS.findIndex((item) => item.id === step);

const RAIL_LABELS: Record<WizardStep, string> = {
  "connect-t3": "Connect to T3 Code",
  account: "Connect an AI account",
  bot: "Meet your first Bot",
  celebrate: "You're ready",
};

const AUTONOMY_SHORT: Record<AutonomyLevel, string> = {
  ask: "Ask before acting",
  routine: "Act on routine work",
  full: "Full autonomy",
};

const AUTONOMY_ICON: Record<AutonomyLevel, typeof ShieldCheck> = {
  ask: ShieldCheck,
  routine: Sparkles,
  full: Zap,
};

const WIZARD_SHAPES = ["t3", "ball", "squircle", "hex", "gem", "cloud", "star", "drop"] as const;
const WIZARD_COLORS = ["violet", "teal", "green", "blue", "purple", "pink", "red", "orange", "amber", "brown", "gray"] as const;

const CREW_MEMBERS: ReadonlyArray<{ shape: string; color: string; size: number }> = [
  { shape: "hex", color: "orange", size: 40 },
  { shape: "squircle", color: "blue", size: 42 },
  { shape: "ball", color: "green", size: 48 },
  { shape: "drop", color: "pink", size: 42 },
  { shape: "cloud", color: "purple", size: 40 },
];

const normalizeWizardShape = (shape: string) => (shape === "sphere" ? "ball" : shape);

export function FirstRunWizard({
  onFinish,
  onOpenChat,
  onImport,
  onAutonomy,
  checkT3 = defaultCheckT3,
  createBot = defaultCreateBot,
  setup = defaultSetup,
}: {
  /** The wizard is done: with the Bot it made, or null when the user chose "Not now". */
  onFinish: (bot: WizardBot | null) => void;
  /** A starter prompt was picked: open the Bot's chat with it in the composer. */
  onOpenChat?: (bot: WizardBot, prompt: string) => void;
  /** "Import from existing agents" (ImportWorkspaceDialog). Hidden when not given. */
  onImport?: () => void;
  /** The chosen autonomy level, for the host to keep as a setting too. */
  onAutonomy?: (level: AutonomyLevel) => void;
  checkT3?: () => Promise<boolean>;
  createBot?: (input: WizardBotInput) => Promise<WizardBot>;
  setup?: WizardSetup;
}) {
  const [t3Ready, setT3Ready] = useState<boolean | null>(null);
  const [connectShown, setConnectShown] = useState(false);
  const [step, setStep] = useState<WizardStep | null>(null);
  const [checking, setChecking] = useState(false);
  const [connected, setConnected] = useState<string[]>([]);
  const [autonomy, setAutonomy] = useState<AutonomyLevel>(DEFAULT_AUTONOMY);
  const [templateId, setTemplateId] = useState(STARTER_TEMPLATES[0].id);
  const [shape, setShape] = useState(normalizeWizardShape(STARTER_TEMPLATES[0].shape));
  const [color, setColor] = useState(STARTER_TEMPLATES[0].color);
  const [name, setName] = useState(STARTER_TEMPLATES[0].name);
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bot, setBot] = useState<WizardBot | null>(null);
  // Skipped the account step: an AI account was ready when the wizard got to it.
  const [accountReady, setAccountReady] = useState(false);
  const [showAccounts, setShowAccounts] = useState(false);
  // The one-click T3 Code setup: what the gateway says, and whether this run started it.
  const [t3Setup, setT3Setup] = useState<SetupStatus | null>(null);
  const [setupStarted, setSetupStarted] = useState(false);
  const [setupRequesting, setSetupRequesting] = useState(false);
  const setupApi = useRef(setup);
  setupApi.current = setup;
  const readyCountRef = useRef(0);
  // The last step also asks, once, about anonymous usage stats (off unless switched on) and a GitHub star.
  const [askStats, setAskStats] = useState(false);
  const [shareStats, setShareStats] = useState(false);
  const [showPing, setShowPing] = useState(false);
  const [starred, setStarred] = useState(false);
  const starDismissed = useApp((s) => s.settings?.starReminderDismissed === true) || dismissedHere();

  // Asked once on open: a host passing a new function each render mustn't restart the wizard.
  const initialCheck = useRef(checkT3);
  useEffect(() => {
    let live = true;
    void initialCheck.current().catch(() => false).then((ready) => {
      if (!live) return;
      const accounts = ready && readyCountRef.current > 0;
      setT3Ready(ready);
      setConnectShown(!ready);
      setAccountReady(accounts);
      setStep(firstStep({ t3Ready: ready, accountReady: accounts }));
    });
    return () => { live = false; };
  }, []);

  const storeProviders = useApp((s) => s.providers);
  const readyProviders = useMemo(
    () => storeProviders.filter((p) => p.enabled && p.status === "ready"),
    [storeProviders],
  );
  const connectedIds = useMemo(() => {
    const ids = new Set<string>(connected);
    for (const p of readyProviders) {
      if (p.driver) ids.add(p.driver);
      if (p.instanceId) ids.add(p.instanceId);
    }
    return ids;
  }, [connected, readyProviders]);
  const readyCount = useMemo(() => {
    const unique = new Set<string>(connected);
    for (const p of readyProviders) unique.add(p.instanceId || p.driver);
    return unique.size;
  }, [connected, readyProviders]);
  const hasConnectedAccount = readyCount > 0;
  readyCountRef.current = readyCount;
  // T3 can answer before its providers arrive. Until the user touches the account step, a ready
  // account showing up later still skips it.
  const accountUntouched = useRef(true);

  const template = templateById(templateId);
  // Step 1 stays in this run's numbering once it was shown, even after T3 answers.
  const ready = t3Ready === true && !connectShown;
  const skips = useMemo(() => ({ t3Ready: ready, accountReady }), [ready, accountReady]);
  const steps = useMemo(() => visibleSteps(skips), [skips]);
  const currentIndex = step ? steps.indexOf(step) : -1;
  const advance = () => { setError(null); if (step) setStep(nextStep(step, skips)); };
  const back = step ? previousStep(step, skips) : null;
  useEffect(() => {
    if (step !== "celebrate") return;
    let live = true;
    // No answer (offline, or an older gateway) just leaves the question to the usual one-time prompt.
    api.telemetry().then((status) => { if (live) setAskStats(!status.asked && !status.blockedBy); }).catch(() => {});
    return () => { live = false; };
  }, [step]);
  const finish = (made: WizardBot | null) => {
    rememberFirstRunDone();
    // Leaving from the last step answers the stats question, so the sidebar's stats card never asks again.
    if (step === "celebrate" && askStats) {
      rememberStatsAskedHere();
      void api.setTelemetry(shareStats).catch(() => { /* This browser remembers; Settings → General → Privacy can change it. */ });
    }
    onFinish(made);
  };
  const star = () => {
    setStarred(true);
    rememberDismissedHere();
    void saveSettings({ starReminderDismissed: true }).catch(() => { /* This browser remembers it anyway. */ });
  };

  // Always offer an Escape hatch while checking or stepping through setup (unless a creation request is in flight).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || busy) return;
      event.preventDefault();
      finish(step === "celebrate" ? bot : null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, step, bot, askStats, shareStats]);

  /** T3 Code answers: on to the account step, or past it when an AI account is already ready. */
  const t3Connected = () => {
    const accounts = readyCountRef.current > 0;
    setError(null);
    setT3Ready(true);
    setAccountReady(accounts);
    setStep(nextStep("connect-t3", { t3Ready: false, accountReady: accounts }));
  };
  const recheck = async () => {
    setChecking(true);
    const answer = await checkT3().catch(() => false);
    setChecking(false);
    if (answer) t3Connected();
    else setError("T3 Code still isn't answering. Start it, then check again.");
  };

  const arrivedReady = readyProviders.length > 0;
  useEffect(() => {
    if (step !== "account" || !accountUntouched.current || !arrivedReady) return;
    setAccountReady(true);
    setStep(nextStep("account", { t3Ready: ready, accountReady: true }));
  }, [step, arrivedReady]);

  // Step 1 asks the gateway whether it can install and start T3 Code itself (only on this machine).
  useEffect(() => {
    if (step !== "connect-t3" || t3Setup) return;
    let live = true;
    void setupApi.current.status().then((status) => { if (live && status?.task) setT3Setup(status); }).catch(() => {});
    return () => { live = false; };
  }, [step, t3Setup]);
  const setupRunning = t3Setup?.task.state === "running";
  useEffect(() => {
    if (!setupRunning) return;
    const timer = window.setInterval(() => {
      void setupApi.current.status().then((status) => { if (status?.task) setT3Setup(status); }).catch(() => {});
    }, SETUP_POLL_MS);
    return () => window.clearInterval(timer);
  }, [setupRunning]);
  // Setup finished: once T3 Code answers, move on by itself.
  const setupDone = setupStarted && t3Setup?.task.state === "done" && !t3Setup.task.warning;
  useEffect(() => {
    if (!setupDone || step !== "connect-t3") return;
    let live = true;
    setupApi.current.connected?.();
    void checkT3().catch(() => false).then((answer) => {
      if (!live) return;
      if (answer) t3Connected();
      else setError("T3 Code is set up but isn't answering yet. Give it a moment, then check again.");
    });
    return () => { live = false; };
  }, [setupDone, step]);
  const startT3Setup = async () => {
    setSetupRequesting(true);
    setSetupStarted(true);
    setError(null);
    try {
      const status = await setupApi.current.start();
      if (status?.task) setT3Setup(status);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't start setting up T3 Code.");
    } finally {
      setSetupRequesting(false);
    }
  };

  const pickTemplate = (option: (typeof STARTER_TEMPLATES)[number]) => {
    setTemplateId(option.id);
    setShape(normalizeWizardShape(option.shape));
    setColor(option.color);
    if (!named) setName(option.name);
  };

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    onAutonomy?.(autonomy);
    try {
      const made = await createBot({
        name: name.trim(),
        label: template.label,
        shape,
        color,
        instructions: `${template.instructions}\n\n${autonomyInstructions(autonomy)}`,
      });
      setBot(made);
      setStep("celebrate");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't create the Bot.");
    } finally {
      setBusy(false);
    }
  };

  const tinted = step === "bot" || step === "celebrate";
  const accentHex = colorHex(color);
  const style: CSSProperties = {
    background: tinted ? accentTint(color) : "var(--bg-app)",
    transition: "background 400ms ease",
  };
  const position = step ? stepPosition(step, skips) : null;

  const speech = useMemo((): { title: string; subtitle: string; state: AvatarState } => {
    if (!step) return { title: "Checking T3 Code…", subtitle: "Making sure the engine is awake.", state: "searching" };
    if (step === "connect-t3") {
      return t3Setup?.localAllowed && !t3Setup.remoteOnly
        ? { title: "First, T3 Code.", subtitle: "One click installs and starts it.", state: "curious" }
        : { title: "First, T3 Code.", subtitle: "Start it on this computer, then check again.", state: "curious" };
    }
    if (step === "account") {
      return hasConnectedAccount
        ? { title: "Accounts look ready!", subtitle: "Continue now, or connect another one.", state: "happy" }
        : { title: "Now your AI account.", subtitle: "Pick the one you already pay for.", state: "happy" };
    }
    if (step === "bot") return { title: "Ooh, a new friend!", subtitle: "Give it a face, a name, and a job.", state: "excited" };
    return { title: "You did it!", subtitle: `${bot?.name ?? "Your Bot"} just joined the crew.`, state: "celebrate" };
  }, [step, hasConnectedAccount, bot?.name, t3Setup]);

  const railSubtitle = (item: WizardStep, idx: number): { text: string; ok?: boolean } | null => {
    if (item === "connect-t3" && t3Ready) return { text: "Connected", ok: true };
    if (item === "account" && readyCount > 0) return { text: `${readyCount} connected`, ok: true };
    if (item === "bot" && bot) return { text: `${bot.name} is ready`, ok: true };
    return null;
  };

  let body: ReactNode;
  let footer: ReactNode = null;

  if (!step) {
    body = (
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-card/70 px-4 py-5" role="status">
        <Spinner />
        <div>
          <p className="text-[14px] font-medium text-fg">Checking T3 Code…</p>
          <p className="text-[12.5px] text-muted">Looking for your local T3 Code server.</p>
        </div>
      </div>
    );
  } else if (step === "connect-t3") {
    const oneClick = Boolean(t3Setup?.localAllowed && !t3Setup.remoteOnly);
    const task = t3Setup?.task;
    const showProgress = setupStarted && task && (task.state === "running" || task.state === "done");
    const current = setupStepIndex(task?.step);
    const working = setupRequesting || setupRunning;
    const manual = (
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={T3_INSTALL_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={clsx(
            "inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-medium transition-opacity hover:opacity-90",
            oneClick ? "border border-line bg-elevated text-fg" : "bg-pill text-pill-fg",
          )}
        >
          <Download size={14} aria-hidden="true" />
          Get T3 Code
        </a>
        <Pill variant="soft" className="h-9 px-4" disabled={checking || working} onClick={() => void recheck()}>
          {checking ? "Checking…" : "Check again"}
        </Pill>
      </div>
    );
    body = (
      <>
        <p className="text-[14.5px] leading-relaxed text-muted">
          {oneClick
            ? "Threebot runs your Bots through T3 Code on this machine. Threebot can install it, start it and connect to it for you."
            : "Threebot runs your Bots through T3 Code on this machine. Install or start it, then check again."}
        </p>
        <div className="rounded-2xl border border-line bg-card/70 p-4">
          <div className="flex flex-wrap items-center gap-3.5">
            <div className="grid size-10 shrink-0 place-items-center rounded-xl border border-line bg-elevated">
              <Avatar shape="t3" color="violet" size={26} still />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-medium text-fg">
                {oneClick && t3Setup?.t3Installed ? "T3 Code is installed but isn't running" : "T3 Code isn't answering yet"}
              </p>
              <p className="mt-0.5 text-[12.5px] text-muted">
                {oneClick ? "One click: no terminal, no account needed." : "Once it's running locally, Threebot connects automatically."}
              </p>
            </div>
            {oneClick ? (
              <Pill className="h-9 gap-1.5 px-5" data-setup-t3 disabled={working} onClick={() => void startT3Setup()}>
                {working ? <><Spinner />Setting up…</> : <>{t3SetupAction(t3Setup!)}<ArrowRight size={14} aria-hidden="true" /></>}
              </Pill>
            ) : manual}
          </div>
          {showProgress && (
            <ol className="mt-4 space-y-1.5 border-t border-line pt-3.5" aria-label="T3 Code setup" data-setup-progress>
              {T3_SETUP_STEPS.map((item, idx) => {
                const done = task.state === "done" || idx < current;
                const active = !done && idx === current;
                return (
                  <li key={item.id} data-setup-step={item.id} data-state={done ? "done" : active ? "active" : "waiting"} className="flex items-center gap-2.5 text-[13px]">
                    <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
                      {done ? <Check size={13} strokeWidth={2.5} className="text-success" /> : active ? <Spinner /> : <span className="size-1.5 rounded-full bg-line-strong" />}
                    </span>
                    <span className={done || active ? "text-fg" : "text-muted"}>{item.label}</span>
                  </li>
                );
              })}
              {task.message && task.state === "running" && <li className="ps-6.5 text-[12px] text-muted" role="status">{task.message}</li>}
            </ol>
          )}
          {setupStarted && task?.state === "error" && task.error && (
            <p className="mt-3 text-[12.5px] text-danger" role="alert">{task.error}</p>
          )}
          {setupStarted && task?.state === "done" && task.warning && (
            <p className="mt-3 text-[12.5px] text-muted" role="status">{task.warning}</p>
          )}
        </div>
        {oneClick && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[12.5px] text-muted">Prefer to do it yourself? Get T3 Code, start it, then check again.</p>
            {manual}
          </div>
        )}
      </>
    );
  } else if (step === "account") {
    const touched = () => { accountUntouched.current = false; };
    body = (
      <div className="contents" onPointerDownCapture={touched} onKeyDownCapture={touched}>
        <p className="text-[14.5px] leading-relaxed text-muted">
          {readyCount > 0
            ? `${readyCount} AI ${readyCount === 1 ? "account is" : "accounts are"} already ready in T3 Code. Continue now or connect another.`
            : "Your Bots think with an AI account you already pay for, like Claude or ChatGPT. Connect one to start; you can add more later in Settings."}
        </p>
        <ProviderAccountList
          variant="grouped"
          connectedIds={connectedIds}
          onConnected={(provider) => { touched(); setConnected((list) => (list.includes(provider) ? list : [...list, provider])); }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="flex items-center gap-1.5 text-[12.5px] text-muted">
            <Info size={13} className="shrink-0 opacity-75" aria-hidden="true" />
            <span>No AI account yet? Claude Pro or ChatGPT Plus is the easiest start.</span>
          </p>
          {onImport && (
            <button
              type="button"
              className="text-[13px] text-muted underline underline-offset-2 transition-colors hover:text-fg"
              onClick={onImport}
            >
              Import from your existing agents
            </button>
          )}
        </div>
      </div>
    );
    footer = (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {back ? (
            <Pill variant="soft" className="h-9 gap-1.5 px-4" onClick={() => { setError(null); setStep(back); }}>
              <ArrowLeft size={14} aria-hidden="true" />Back
            </Pill>
          ) : <span />}
        </div>
        <div className="flex items-center gap-3">
          {hasConnectedAccount && (
            <span className="text-[12.5px] font-medium text-success">
              {readyCount} connected
            </span>
          )}
          <Pill className="h-9 gap-1.5 px-5" onClick={advance}>
            {hasConnectedAccount ? (
              <>Continue<ArrowRight size={14} aria-hidden="true" /></>
            ) : (
              "Skip for now"
            )}
          </Pill>
        </div>
      </div>
    );
  } else if (step === "bot") {
    const previewTint = `color-mix(in srgb, ${accentHex} 14%, var(--bg-elevated))`;
    const badgeTint = `color-mix(in srgb, ${accentHex} 18%, transparent)`;
    body = (
      <>
        <p className="text-[14.5px] leading-relaxed text-muted">
          A Bot is a personal agent that remembers you and works on its own. Pick a face, a name, and what it helps with.
        </p>
        {accountReady && (
          <div className="rounded-2xl border border-line bg-card/70 px-4 py-2.5" data-accounts-ready>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
              <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
              <span className="font-medium text-fg">{readyCount} AI {readyCount === 1 ? "account" : "accounts"} ready</span>
              <span className="text-muted" aria-hidden="true">·</span>
              <button
                type="button"
                aria-expanded={showAccounts}
                className="text-muted underline underline-offset-2 transition-colors hover:text-fg"
                onClick={() => setShowAccounts((open) => !open)}
              >
                {showAccounts ? "Done" : "Add another"}
              </button>
            </div>
            {showAccounts && (
              <div className="mt-3">
                <ProviderAccountList
                  variant="grouped"
                  connectedIds={connectedIds}
                  onConnected={(provider) => setConnected((list) => (list.includes(provider) ? list : [...list, provider]))}
                />
              </div>
            )}
          </div>
        )}
        <div className="rounded-2xl border border-line bg-card/70 p-4 sm:p-5">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-[204px_1fr]">
            {/* Live Bot portrait preview */}
            <div
              className="flex flex-col items-center justify-center rounded-2xl border border-line px-4 py-6 text-center transition-colors"
              style={{ background: previewTint }}
            >
              <Avatar shape={shape} color={color} size={104} state={busy ? "spawning" : "happy"} />
              <p className="mt-4 max-w-full truncate text-[17px] font-semibold text-fg">
                {name.trim() || template.name}
              </p>
              <span
                className="mt-1.5 inline-block max-w-full truncate rounded-full border border-line px-3 py-0.5 text-[11.5px] font-medium text-fg/90"
                style={{ background: badgeTint }}
              >
                {template.label}
              </span>
            </div>

            {/* Interactive customizer */}
            <div className="min-w-0 space-y-4">
              <div>
                <label htmlFor="wizard-bot-name" className="block text-[12px] font-medium text-muted">
                  Name
                </label>
                <input
                  id="wizard-bot-name"
                  aria-label="Name your Bot"
                  value={name}
                  maxLength={60}
                  onChange={(event) => { setName(event.target.value); setNamed(true); }}
                  onKeyDown={(event) => { if (event.key === "Enter") void create(); }}
                  className="mt-1.5 h-10 w-full rounded-xl border border-line-strong bg-elevated px-3.5 text-[14.5px] font-medium text-fg outline-none transition-colors focus:border-accent"
                />
                <p className="mt-1 text-[11.5px] text-muted">Short and friendly. It's how you'll @mention it.</p>
              </div>

              <div>
                <p className="text-[12px] font-medium text-muted">Shape</p>
                <div className="mt-1.5 flex flex-wrap gap-2" role="radiogroup" aria-label="Shape">
                  {WIZARD_SHAPES.map((option) => {
                    const selected = shape === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={option === "t3" ? "Shape: Threebot" : `Shape: ${option}`}
                        onClick={() => setShape(option)}
                        className={clsx(
                          "grid size-10 place-items-center rounded-xl border transition-all",
                          selected
                            ? "border-accent bg-active ring-1 ring-accent/40"
                            : "border-line bg-elevated/70 hover:border-line-strong hover:bg-hover",
                        )}
                      >
                        <Avatar shape={option} color={color} size={26} still />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
                  <span>Color</span>
                  {shape === "t3" && <span className="font-normal text-muted/75">· room tint</span>}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-2" role="radiogroup" aria-label="Color">
                  {WIZARD_COLORS.map((swatch) => {
                    const selected = color === swatch;
                    return (
                      <button
                        key={swatch}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={`Color: ${swatch}`}
                        onClick={() => setColor(swatch)}
                        className={clsx(
                          "size-6 rounded-full transition-transform",
                          selected ? "scale-110 ring-2 ring-fg ring-offset-2 ring-offset-[var(--bg-elevated)]" : "opacity-85 hover:scale-105 hover:opacity-100",
                        )}
                        style={{ background: colorHex(swatch) }}
                      />
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="text-[12px] font-medium text-muted">Helps with</p>
                <div role="radiogroup" aria-label="Starter template" className="mt-1.5 flex flex-wrap gap-2">
                  {STARTER_TEMPLATES.map((option) => {
                    const selected = templateId === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-template={option.id}
                        onClick={() => pickTemplate(option)}
                        className={clsx(
                          "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12.5px] font-medium transition-colors",
                          selected
                            ? "border-accent bg-active text-fg"
                            : "border-line bg-elevated/70 text-muted hover:border-line-strong hover:text-fg",
                        )}
                      >
                        <span className="inline-block size-2 shrink-0 rounded-full" style={{ background: colorHex(option.color) }} aria-hidden="true" />
                        <span>{option.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="text-[12px] font-medium text-muted">On its own, it should</p>
                <div role="radiogroup" aria-label="Autonomy" className="mt-1.5 inline-flex max-w-full rounded-full border border-line bg-elevated/70 p-0.5">
                  {AUTONOMY_LEVELS.map((level) => {
                    const Icon = AUTONOMY_ICON[level.id];
                    const selected = autonomy === level.id;
                    return (
                      <button
                        key={level.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={level.title}
                        title={level.title}
                        data-autonomy={level.id}
                        onClick={() => setAutonomy(level.id)}
                        className={clsx(
                          "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors",
                          selected ? "bg-pill text-pill-fg shadow-xs" : "text-muted hover:text-fg",
                        )}
                      >
                        <Icon size={13} aria-hidden="true" />
                        {level.short}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-muted" data-autonomy-detail>
                  {AUTONOMY_LEVELS.find((level) => level.id === autonomy)?.detail} Change it per Bot anytime.
                </p>
              </div>
            </div>
          </div>
        </div>
      </>
    );
    footer = (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {back && (
            <Pill variant="soft" className="h-9 gap-1.5 px-4" onClick={() => { setError(null); setStep(back); }}>
              <ArrowLeft size={14} aria-hidden="true" />Back
            </Pill>
          )}
          <Pill variant="ghost" onClick={() => finish(null)}>Not now</Pill>
        </div>
        <Pill className="h-9 gap-1.5 px-5" aria-label="Create Bot" disabled={busy || !name.trim()} onClick={() => void create()}>
          {busy ? "Creating…" : (
            <>Create {name.trim() || "Bot"}<ArrowRight size={14} aria-hidden="true" /></>
          )}
        </Pill>
      </div>
    );
  } else if (bot) {
    body = (
      <>
        <p className="text-[14.5px] leading-relaxed text-muted" data-greeting>
          {greeting(bot.name)}
        </p>

        {/* Summary checklist */}
        <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-card/70 text-[13px]">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-fg">T3 Code</span>
            <span className="text-muted">Connected on this computer</span>
          </div>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Check size={14} className={clsx("shrink-0", hasConnectedAccount ? "text-success" : "text-muted")} aria-hidden="true" />
            <span className="font-medium text-fg">AI accounts</span>
            <span className="text-muted">
              {hasConnectedAccount
                ? `${readyCount} ${readyCount === 1 ? "account" : "accounts"} ready`
                : "Skipped · add anytime in Settings"}
            </span>
          </div>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-fg">{bot.name}</span>
            <span className="text-muted">{template.label} · {AUTONOMY_SHORT[autonomy]}</span>
          </div>
        </div>

        {/* Starter prompts */}
        <div className="space-y-2" aria-label="Starter prompts" role="group">
          <p className="text-[12px] font-medium text-muted">Or kick off with a prompt</p>
          {template.prompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              data-starter-prompt
              className="group flex w-full items-center justify-between gap-3 rounded-2xl border border-line bg-card/70 px-4 py-3 text-start text-[13.5px] text-fg transition-colors hover:border-line-strong hover:bg-hover"
              onClick={() => { onOpenChat?.(bot, prompt); finish(bot); }}
            >
              <span>{prompt}</span>
              <ArrowRight size={14} className="shrink-0 text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-fg" aria-hidden="true" />
            </button>
          ))}
        </div>

        {(askStats || !starDismissed || starred) && (
          <div className="divide-y divide-line rounded-2xl border border-line bg-card/50 text-[13px]">
            {askStats && (
              <div data-wizard-stats className="px-4 py-3">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-fg">Share anonymous usage stats</p>
                    <p className="mt-0.5 text-[12px] leading-5 text-muted">
                      Versions, OS and feature counts once a day. Never messages, names or files.{" "}
                      <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-fg">Privacy details</a>
                      {!showPing && <> · <button type="button" className="underline underline-offset-2 hover:text-fg" onClick={() => setShowPing(true)}>See what's sent</button></>}
                    </p>
                  </div>
                  <Switch checked={shareStats} onChange={setShareStats} label="Share anonymous usage stats" />
                </div>
                {showPing && <div className="mt-3"><NextPing /></div>}
              </div>
            )}
            {(!starDismissed || starred) && (
              <div data-wizard-star className="flex items-center gap-3 px-4 py-3">
                <Star size={14} className="shrink-0 text-muted" aria-hidden="true" />
                <p className="min-w-0 flex-1 text-muted">Enjoying Threebot? Star us on GitHub.</p>
                {starred
                  ? <span role="status" className="shrink-0 text-[12.5px] font-medium text-success">Thanks!</span>
                  : <a href={STAR_URL} target="_blank" rel="noopener noreferrer" onClick={star} className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-pill-soft px-2.5 text-[12.5px] font-medium text-fg hover:bg-active">
                    <Star size={13} aria-hidden="true" />Star on GitHub
                  </a>}
              </div>
            )}
          </div>
        )}
      </>
    );
    footer = (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-[12px] text-muted">Guided setup is always available from Home.</span>
        <Pill className="h-9 gap-1.5 px-5" onClick={() => finish(bot)}>
          Say hi to {bot.name}
          <MessageCircle size={14} aria-hidden="true" />
        </Pill>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to Threebot"
      data-step={step ?? "checking"}
      data-accent={tinted ? accentHex : undefined}
      className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-app text-fg lg:flex-row"
      style={style}
    >
      {/* Persistent setup rail on desktop */}
      <aside className="hidden w-[280px] shrink-0 flex-col border-r border-line bg-sidebar/85 px-6 py-7 lg:flex xl:w-[304px]">
        <div className="flex items-center gap-2.5">
          <Avatar shape="t3" color="violet" size={28} state="happy" />
          <span className="text-[15px] font-semibold tracking-tight text-fg">Threebot</span>
        </div>

        <div className="mt-7">
          <h2 className="text-[22px] font-semibold tracking-tight text-fg">Set up Threebot</h2>
          <p className="mt-1 text-[13px] text-muted">Takes a minute. Every step can wait.</p>
        </div>

        <ol className="mt-7 space-y-1.5" aria-label="Setup steps">
          {steps.map((item, idx) => {
            const active = item === step;
            const completed = currentIndex > idx || (item === "celebrate" && Boolean(bot));
            const sub = railSubtitle(item, idx);
            return (
              <li
                key={item}
                className={clsx(
                  "flex items-start gap-3 rounded-2xl px-3 py-2.5 transition-colors",
                  active && "bg-active",
                )}
              >
                <span
                  className={clsx(
                    "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-[12px] font-semibold transition-colors",
                    completed && !active
                      ? "bg-[color-mix(in_srgb,var(--success,#3fa45b)_18%,transparent)] text-success"
                      : active
                        ? "bg-pill text-pill-fg"
                        : "border border-line-strong text-muted",
                  )}
                  aria-hidden="true"
                >
                  {completed && !active ? <Check size={13} strokeWidth={2.5} /> : idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className={clsx("text-[13.5px] leading-snug", active ? "font-medium text-fg" : completed ? "font-medium text-fg/90" : "text-muted")}>
                    {RAIL_LABELS[item]}
                  </p>
                  {sub && (
                    <p className={clsx("mt-0.5 truncate text-[11.5px]", sub.ok ? "text-success" : "text-muted")}>
                      {sub.text}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>

        <div className="mt-auto pt-6">
          <button
            type="button"
            onClick={() => finish(step === "celebrate" ? bot : null)}
            className="text-start transition-opacity hover:opacity-80"
          >
            <span className="block text-[13px] font-medium text-fg">Skip setup for now</span>
            <span className="mt-0.5 block text-[12px] text-muted">Finish it later from Home or Settings.</span>
          </button>
        </div>
      </aside>

      {/* Main setup stage */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[780px] flex-col justify-center px-4 py-6 sm:px-8 sm:py-10">
          <div className="flex flex-col overflow-hidden rounded-3xl border border-line bg-elevated/95 shadow-[var(--shadow-pop)]">
            {/* Animated crew & guide speech hero */}
            <div
              className="relative flex flex-wrap items-end justify-between gap-4 border-b border-line px-6 pt-6 pb-5 sm:px-8"
              style={{
                background: tinted
                  ? `radial-gradient(circle at 80% 35%, color-mix(in srgb, ${accentHex} 16%, transparent), transparent 65%)`
                  : "radial-gradient(circle at 80% 35%, color-mix(in srgb, var(--fg) 5%, transparent), transparent 65%)",
              }}
            >
              <div className="flex items-end gap-3.5">
                <Avatar shape="t3" color="violet" size={62} state={speech.state} />
                <div className="mb-1 max-w-[260px] rounded-2xl border border-line bg-card px-3.5 py-2 shadow-xs">
                  <p className="text-[12.5px] font-semibold text-fg">{speech.title}</p>
                  <p className="mt-0.5 text-[12px] leading-snug text-muted">{speech.subtitle}</p>
                </div>
              </div>

              <div className="hidden items-end gap-1.5 sm:flex" aria-hidden="true">
                {CREW_MEMBERS.map((member, index) => {
                  const replaceCenter = step === "celebrate" && bot && index === 2;
                  return (
                    <div key={`${member.shape}-${member.color}`} className="relative flex flex-col items-center">
                      {replaceCenter && (
                        <span className="mb-1.5 max-w-[120px] truncate rounded-full bg-[color-mix(in_srgb,var(--success,#3fa45b)_22%,var(--bg-elevated))] px-2 py-0.5 text-[10px] font-semibold tracking-wider text-success uppercase">
                          NEW · {bot.name}
                        </span>
                      )}
                      <Avatar
                        shape={replaceCenter ? shape : member.shape}
                        color={replaceCenter ? color : member.color}
                        size={replaceCenter ? 56 : member.size}
                        state={replaceCenter ? "celebrate" : "idle"}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Step content */}
            <div className="flex flex-col gap-4 px-6 py-6 sm:px-8 sm:py-7">
              <div className="flex items-center gap-2.5">
                {position && (
                  <p className="font-mono text-[11px] font-medium tracking-[0.14em] text-muted uppercase" data-position>
                    Step {position.index} of {position.total}
                  </p>
                )}
                {position && (
                  <div className="flex items-center gap-1 lg:hidden" aria-hidden="true">
                    {Array.from({ length: position.total }, (_, idx) => (
                      <span
                        key={idx}
                        className={clsx(
                          "h-1.5 rounded-full transition-all",
                          idx + 1 === position.index ? "w-5 bg-pill" : idx + 1 < position.index ? "w-1.5 bg-fg/40" : "w-1.5 bg-line-strong",
                        )}
                      />
                    ))}
                  </div>
                )}
                {step !== "bot" && step !== "celebrate" && (
                  <button
                    type="button"
                    onClick={() => finish(null)}
                    className="ms-auto text-[12.5px] font-medium text-muted transition-colors hover:text-fg"
                  >
                    Not now
                  </button>
                )}
              </div>

              <h1 className="text-[26px] leading-tight font-semibold tracking-tight text-fg">
                {step ? WIZARD_STEP_TITLES[step] : "Welcome"}
              </h1>

              {body}

              {error && (
                <p className="text-[13px] text-danger" role="alert">
                  {error}
                </p>
              )}
            </div>

            {/* Pinned bottom action bar */}
            {footer && (
              <div className="border-t border-line bg-card/40 px-6 py-4 sm:px-8">
                {footer}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
