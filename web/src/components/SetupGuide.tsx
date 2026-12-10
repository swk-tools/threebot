import clsx from "clsx";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, RefreshCw, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type SetupStatus } from "../lib/api";
import { watchProviderData } from "../lib/providerData";
import { buildProviderGuides, detectSetupPlatform, type ProviderGuide } from "../lib/providerSetup";
import { copyText } from "../lib/t3";
import { applyServerConfig, completeT3Setup, defaultModel, openDialog, refreshProviders, saveSettings, toast, useApp } from "../store";
import { Avatar } from "./Avatar";
import { ModelPicker } from "./ModelPicker";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Modal, Pill, Spinner } from "./ui";
import { useT } from "../i18n";
import { HermesSetupCard } from "../hermes/HermesOnboarding";

const T3_STEPS: ReadonlyArray<{ id: "installing" | "starting" | "token"; label: string }> = [
  { id: "installing", label: "Install T3 Code" },
  { id: "starting", label: "Start T3 Code background service" },
  { id: "token", label: "Connect Threebot to T3 Code" },
];

function stepOrder(step: SetupStatus["task"]["step"]): number {
  if (step === "checking") return 0;
  if (step === "installing") return 1;
  if (step === "starting") return 2;
  if (step === "token") return 3;
  if (step === "ready") return 4;
  return -1;
}

function CopyCommand({ command }: { command: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await copyText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast("Couldn't copy command");
    }
  };
  return (
    <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-line bg-app px-3 py-2 font-mono text-[12px]">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-fg">{command}</code>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={copied ? "Copied command" : `Copy ${command}`}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-sans text-muted hover:bg-hover hover:text-fg"
      >
        {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
        <span>{copied ? t("common.copied") : t("common.copy")}</span>
      </button>
    </div>
  );
}

function ProviderCard({ guide, expanded, onToggle, t3Url }: { guide: ProviderGuide; expanded: boolean; onToggle: () => void; t3Url: string | null }) {
  const ready = guide.state === "ready";
  const disabled = guide.state === "disabled";
  return (
    <div className={clsx("rounded-2xl border transition-colors", ready ? "border-emerald-500/30 bg-emerald-500/[0.04]" : "border-line bg-card")}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-3 px-4 py-3 text-left"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-elevated">
          <ProviderInstanceIcon driver={guide.driver} displayName={guide.displayName} className="size-5" iconClassName="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-[14px] font-medium">{guide.displayName}</span>
            <span
              className={clsx(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                ready ? "bg-emerald-500/15 text-emerald-400" : disabled ? "bg-active text-muted" : "bg-amber-500/15 text-amber-400",
              )}
            >
              {ready && <Check size={11} aria-hidden="true" />}
              {guide.statusLabel}
            </span>
          </span>
          <span className="mt-0.5 block truncate text-[12.5px] text-muted">{guide.detail ?? guide.summary}</span>
        </span>
        {!ready && (expanded ? <ChevronDown size={16} className="shrink-0 text-muted" /> : <ChevronRight size={16} className="shrink-0 text-muted" />)}
      </button>
      {expanded && (
        <div className="border-t border-line px-4 py-3 text-[12.5px]">
          <p className="text-muted">{guide.summary}</p>
          {guide.steps.length > 0 && (
            <ol className="mt-3 space-y-2.5">
              {guide.steps.map((step, index) => (
                <li key={`${guide.id}-${index}`}>
                  <div className="font-medium text-fg">
                    {index + 1}. {step.label}
                  </div>
                  {step.command && <CopyCommand command={step.command} />}
                  {step.note && <p className="mt-1 text-[12px] text-muted">{step.note}</p>}
                </li>
              ))}
            </ol>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-3 text-[12px]">
            {disabled && t3Url && (
              <a href={t3Url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-fg underline underline-offset-2">
                Open T3 Code settings <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
            {guide.docsUrl && (
              <a href={guide.docsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-muted hover:text-fg">
                Provider docs <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Remote-friendly hints for a Threebot machine with no desktop (headless Linux, a VPS, a container). */
function HeadlessHint() {
  return (
    <div className="rounded-2xl border border-line bg-card px-4 py-3 text-[12.5px] text-muted">
      <div className="flex items-center gap-1.5 font-medium text-fg">
        <Terminal size={14} aria-hidden="true" /> This machine has no desktop
      </div>
      <p className="mt-1">
        Run the commands below in an SSH session on the machine running Threebot. Sign-in links can be opened on your phone or laptop,
        and API keys work too. To open Threebot from your computer, tunnel it over SSH:
      </p>
      <CopyCommand command="ssh -L 3780:127.0.0.1:3780 you@your-server" />
      <p className="mt-1">Then open http://127.0.0.1:3780 on your computer, or run <code>threebot tailscale on</code> on the server.</p>
    </div>
  );
}

export function ProviderSetupBody({ platform: serverPlatform, t3Url, headless = false, onDone }: { platform?: string | null; t3Url?: string | null; headless?: boolean; onDone?: () => void }) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const allProviders = useApp((s) => s.allProviders);
  const settings = useApp((s) => s.settings);
  const [checking, setChecking] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const platform = detectSetupPlatform(serverPlatform);
  const guides = useMemo(() => buildProviderGuides(allProviders, platform, { headless }), [allProviders, platform, headless]);

  // Expand the first actionable provider card automatically when none are ready yet.
  useEffect(() => {
    if (expandedId !== null || providers.length > 0) return;
    const firstNeedsSetup = guides.find((g) => g.state === "needs-setup") ?? guides[0];
    if (firstNeedsSetup) setExpandedId(firstNeedsSetup.id);
  }, [expandedId, guides, providers.length]);

  // Watch live provider status updates from T3 Code so signing in flips the card to Ready automatically.
  useEffect(() => {
    const stop = watchProviderData(
      (data) => {
        if (data && typeof data === "object") applyServerConfig(data);
      },
      () => {},
    );
    return stop;
  }, []);

  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      const ready = await refreshProviders();
      if (ready.length > 0) toast(`${ready.length} provider${ready.length === 1 ? "" : "s"} ready`);
      else toast("No signed-in provider found yet — finish signing in and check again.");
    } finally {
      setChecking(false);
    }
  }, []);

  const currentDefault = settings?.defaultModel ?? defaultModel();

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-muted">
          {providers.length > 0
            ? `${providers.length} provider${providers.length === 1 ? "" : "s"} ready in T3 Code. You can add more anytime.`
            : "Pick an AI provider you already use, install or sign into its CLI, then check again. Your credentials stay with that provider's CLI and T3 Code."}
        </p>
        <Pill variant="soft" disabled={checking} onClick={() => void checkNow()}>
          {checking ? <Spinner size={13} /> : <RefreshCw size={13} aria-hidden="true" />}
          {checking ? t("common.checking") : "Check providers"}
        </Pill>
      </div>

      {headless && <HeadlessHint />}

      <div className="space-y-2">
        {guides.map((guide) => (
          <ProviderCard
            key={guide.id}
            guide={guide}
            expanded={expandedId === guide.id}
            onToggle={() => setExpandedId((current) => (current === guide.id ? null : guide.id))}
            t3Url={t3Url ?? null}
          />
        ))}
      </div>

      {providers.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-card px-4 py-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium">Default model for new Bots</div>
            <div className="text-[12px] text-muted">Each Bot can also switch models anytime.</div>
          </div>
          <ModelPicker
            value={currentDefault}
            onChange={(model) => { void saveSettings({ defaultModel: model }); }}
          />
        </div>
      )}

      {onDone && (
        <div className="flex justify-end pt-1">
          <Pill onClick={onDone}>{t("common.done")}</Pill>
        </div>
      )}
    </div>
  );
}

/** Modal version opened from Settings, Welcome, or NewBotDialog. */
export function ProviderSetupDialog() {
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  useEffect(() => {
    let active = true;
    void api.setupStatus().then((status) => { if (active) setSetup(status); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const close = () => openDialog(null);
  return (
    <Modal onClose={close} title="Set up an AI provider" className="w-[560px] max-w-full">
      <div className="dialog-body p-4">
        <ProviderSetupBody platform={setup?.platform} t3Url={setup?.t3Url} headless={setup?.headless} onDone={close} />
      </div>
    </Modal>
  );
}

/** Full-pane first-run guided onboarding: Step 1 (T3 Code) → Step 2 (AI provider) → Step 3 (First Bot). */
export function SetupExperience({ onSkip }: { onSkip?: () => void }) {
  const t = useT();
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const connection = useApp((s) => s.connection);
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await api.setupStatus();
      setStatus(next);
      if (!next.needsT3 && useApp.getState().needsT3Setup) {
        completeT3Setup();
      }
      return next;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Poll while the gateway is installing or starting T3 Code so progress updates even without SSE.
  const isRunning = status?.task.state === "running";
  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => { void loadStatus(); }, 1_000);
    return () => window.clearInterval(timer);
  }, [isRunning, loadStatus]);

  const startT3 = async () => {
    setStarting(true);
    setRequestError(null);
    try {
      const next = await api.setupT3();
      setStatus(next);
      if (!next.needsT3) completeT3Setup();
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : "Couldn't start T3 Code setup");
    } finally {
      setStarting(false);
    }
  };

  const step1Done = !needsT3Setup;
  const step2Done = step1Done && providers.length > 0;
  const activeStep = !step1Done ? 1 : !step2Done ? 2 : 3;
  const currentStepIdx = stepOrder(status?.task.step ?? null);
  const errorText = requestError ?? status?.task.error ?? null;

  const t3ActionLabel = !status
    ? "Install & start T3 Code"
    : status.t3Reachable
      ? "Connect to T3 Code"
      : status.t3Installed
        ? "Start & connect T3 Code"
        : "Install & start T3 Code";

  return (
    <div className="flex flex-1 flex-col items-center overflow-y-auto bg-chat px-5 py-10">
      <div className="w-full max-w-[580px]">
        <div className="flex flex-col items-center text-center">
          <div className="flex -space-x-2">
            <Avatar shape="t3" color="violet" size={48} state="happy" />
            <Avatar shape="sparkle" color="teal" size={48} />
            <Avatar shape="clover" color="orange" size={48} />
          </div>
          <h1 className="mt-4 text-[24px] font-medium tracking-tight">{t("setup.title")}</h1>
          <p className="mt-1.5 max-w-[440px] text-[13.5px] text-muted">
            {activeStep === 1
              ? "Threebot runs your personal agents on T3 Code using your own AI subscriptions or local models."
              : activeStep === 2
                ? "T3 Code is connected. Now connect an AI provider so your Bots can think and reply."
                : "Everything is connected. You're ready to create your first Bot."}
          </p>

          {/* 3-step progress indicator */}
          <ol aria-label="Setup steps" className="mt-5 flex flex-wrap items-center justify-center gap-2 text-[12px]">
            {[
              { n: 1, label: "T3 Code", done: step1Done },
              { n: 2, label: "AI provider", done: step2Done },
              { n: 3, label: "First Bot", done: false },
            ].map((item, idx) => (
              <li key={item.n} className="flex items-center gap-2">
                <span
                  className={clsx(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium",
                    item.done
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                      : activeStep === item.n
                        ? "border-line-strong bg-elevated text-fg"
                        : "border-line text-muted",
                  )}
                >
                  {item.done ? <Check size={12} aria-hidden="true" /> : <span>{item.n}.</span>}
                  <span>{item.label}</span>
                </span>
                {idx < 2 && <ChevronRight size={13} aria-hidden="true" className="text-faint" />}
              </li>
            ))}
          </ol>
        </div>

        {/* Step 1: Install & connect T3 Code */}
        {activeStep === 1 && (
          <section className="mt-6 rounded-2xl border border-line bg-card p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-[15px] font-semibold">
                  {status?.t3Reachable
                    ? "T3 Code is running on this machine"
                    : status?.t3Installed
                      ? "T3 Code is installed"
                      : t("setup.steps.installT3Title")}
                </h2>
                <p className="mt-1 text-[13px] text-muted">
                  {status?.t3Reachable
                    ? "Connect Threebot to your running T3 Code server with a local session token."
                    : status?.t3Installed
                      ? "Start T3 Code's background service and connect Threebot to it."
                      : "We'll download T3 Code's official standalone runtime (~160 MB), start its background service, and connect it automatically."}
                </p>
              </div>
              {status?.t3Version && (
                <span className="shrink-0 rounded-full border border-line px-2 py-0.5 text-[11px] text-muted">
                  v{status.t3Version}
                </span>
              )}
            </div>

            {isRunning && (
              <ol className="mt-4 space-y-2 rounded-xl border border-line bg-app p-3.5 text-[13px]" role="status">
                {T3_STEPS.map((s) => {
                  const targetIdx = stepOrder(s.id);
                  const done = currentStepIdx > targetIdx;
                  const active = currentStepIdx === targetIdx;
                  return (
                    <li key={s.id} className={clsx("flex items-center gap-2.5", done ? "text-emerald-400" : active ? "text-fg" : "text-muted")}>
                      {done ? <Check size={14} aria-hidden="true" /> : active ? <Spinner size={14} /> : <span className="inline-block size-3.5 rounded-full border border-line" />}
                      <span>{s.label}</span>
                    </li>
                  );
                })}
                {status?.task.message && <p className="pt-1 text-[12px] text-muted">{status.task.message}</p>}
              </ol>
            )}

            {errorText && (
              <div role="alert" className="mt-4 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[12.5px] text-danger">
                {errorText}
              </div>
            )}

            {status && !status.localAllowed ? (
              <div className="mt-4 rounded-xl border border-line bg-app p-3.5 text-[12.5px] text-muted">
                <div className="flex items-center gap-1.5 font-medium text-fg">
                  <Terminal size={14} aria-hidden="true" /> Finish setup on the host machine
                </div>
                <p className="mt-1">Open Threebot locally on the machine running it, or run this command in a terminal there:</p>
                <CopyCommand command="threebot up" />
                {status.headless && (
                  <p className="mt-2">
                    No desktop there? Tunnel it over SSH (<code>ssh -L 3780:127.0.0.1:3780 you@your-server</code>) and open
                    http://127.0.0.1:3780 here to finish setup.
                  </p>
                )}
                <div className="mt-3">
                  <Pill variant="soft" onClick={() => void loadStatus()}>{t("common.checkAgain")}</Pill>
                </div>
              </div>
            ) : (
              <div className="mt-5 flex flex-wrap items-center gap-2.5">
                <Pill className="h-9 px-4 text-[13.5px]" disabled={starting || isRunning} onClick={() => void startT3()}>
                  {(starting || isRunning) && <Spinner size={14} />}
                  {isRunning ? "Setting up T3 Code…" : t3ActionLabel}
                </Pill>
                <Pill variant="soft" disabled={starting || isRunning} onClick={() => void loadStatus()}>
                  {t("common.checkAgain")}
                </Pill>
                <a
                  href="https://t3.codes"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ml-auto inline-flex items-center gap-1 text-[12.5px] text-muted hover:text-fg"
                >
                  About T3 Code <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            )}
          </section>
        )}

        {activeStep === 1 && <HermesSetupCard />}

        {/* Step 2: Connect an AI provider */}
        {activeStep === 2 && (
          <section className="mt-6">
            {status?.task.warning && (
              <div role="alert" className="mb-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-[12.5px] text-amber-300">
                <div className="font-medium">Threebot saved its T3 token, but T3 Code isn't running yet.</div>
                <p className="mt-1 text-muted">{status.task.warning}</p>
                <p className="mt-1 text-muted">Start it in a terminal on this machine (keep it running with tmux, systemd or your container's start command):</p>
                <CopyCommand command="t3 serve --no-browser" />
                <div className="mt-2">
                  <Pill variant="soft" onClick={() => void loadStatus()}>{t("common.checkAgain")}</Pill>
                </div>
              </div>
            )}
            {!providersLoaded && connection !== "open" ? (
              <div role="status" className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-card p-6 text-[13.5px] text-muted">
                <Spinner size={15} /> Connecting to T3 Code…
              </div>
            ) : (
              <ProviderSetupBody platform={status?.platform} t3Url={status?.t3Url} headless={status?.headless} />
            )}
            {onSkip && (
              <div className="mt-4 flex justify-center">
                <button type="button" onClick={onSkip} className="text-[12.5px] text-muted underline underline-offset-2 hover:text-fg">
                  Skip for now and explore Threebot
                </button>
              </div>
            )}
          </section>
        )}

        {/* Step 3: Ready for first Bot */}
        {activeStep === 3 && (
          <section className="mt-6 rounded-2xl border border-line bg-card p-5">
            <ProviderSetupBody platform={status?.platform} t3Url={status?.t3Url} headless={status?.headless} />
            <div className="mt-5 flex justify-center">
              <Pill className="h-10 px-5 text-[14px]" onClick={() => { useApp.setState({ setupFlowActive: false }); openDialog("new-bot"); }}>
                {t("setup.welcome.meetFirstBot")}
              </Pill>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
