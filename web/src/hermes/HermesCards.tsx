// Cards and lines for a Hermes chat. Every Hermes prompt that waits on the user gets buttons that
// answer it on the gateway; anything this client doesn't model gets the fallback card, never nothing.
import { useState, type FormEvent, type ReactNode } from "react";
import clsx from "clsx";
import { Bot as BotIcon, CalendarClock, CircleAlert, CircleHelp, KeyRound, ShieldQuestion, Sparkles, Wrench } from "lucide-react";
import type { HermesAnswer, HermesApprovalChoice, HermesItem } from "../../../shared/hermes.mts";
import { useT, type MessageKey } from "../i18n";
import { hermesApi } from "./store";

type Props<K extends HermesItem["kind"]> = { item: Extract<HermesItem, { kind: K }>; botId: string; sessionId: string };

const CHOICE_LABEL: Record<HermesApprovalChoice, MessageKey> = {
  once: "hermes.approval.once",
  session: "hermes.approval.session",
  always: "hermes.approval.always",
  deny: "hermes.approval.deny",
};
const CHOICE_DONE: Record<HermesApprovalChoice, MessageKey> = {
  once: "hermes.approval.answeredOnce",
  session: "hermes.approval.answeredSession",
  always: "hermes.approval.answeredAlways",
  deny: "hermes.approval.answeredDeny",
};

/** Sends one answer and reports its own busy and error state. */
function useAnswer(botId: string, sessionId: string, requestId: string | null) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (answer: HermesAnswer) => {
    if (!requestId || busy) return false;
    setBusy(true); setError(null);
    try { await hermesApi.answer(botId, sessionId, requestId, answer); return true; }
    catch (e) { setError((e as Error).message); return false; }
    finally { setBusy(false); }
  };
  return { busy, error, send };
}

function Card({ icon, title, answered, children, testId }: { icon: ReactNode; title: string; answered?: boolean; children?: ReactNode; testId?: string }) {
  return (
    <section className={clsx("question-card hermes-card", answered && "question-card-answered")} data-hermes-card={testId}>
      <header className="question-card-header">
        <span className="mt-0.5 shrink-0 text-muted" aria-hidden="true">{icon}</span>
        <h3 className="question-card-title">{title}</h3>
      </header>
      {children}
    </section>
  );
}

function Status({ text }: { text: string }) {
  return <p className="question-terminal-status" role="status">{text}</p>;
}

function ErrorText({ text }: { text: string | null }) {
  return text ? <p className="hermes-card-error" role="alert">{text}</p> : null;
}

export function ApprovalCard({ item, botId, sessionId }: Props<"approval">) {
  const t = useT();
  const { busy, error, send } = useAnswer(botId, sessionId, item.requestId);
  const pending = item.status === "pending";
  return (
    <Card testId="approval" icon={<ShieldQuestion size={16} />} title={t("hermes.approval.title")} answered={!pending}>
      {item.description && <p className="question-hint">{item.description}</p>}
      <pre className="hermes-command"><code>{item.command}</code></pre>
      {pending ? (
        <div className="hermes-actions">
          {item.choices.map((choice) => (
            <button key={choice} type="button" disabled={busy}
              className={clsx("hermes-action", choice === "deny" ? "hermes-action-deny" : choice === "once" && "hermes-action-primary")}
              onClick={() => void send({ kind: "approval", choice })}>{t(CHOICE_LABEL[choice])}</button>
          ))}
        </div>
      ) : (
        <Status text={item.status === "answered" && item.answer ? t(CHOICE_DONE[item.answer]) : t(item.status === "expired" ? "hermes.request.expired" : "hermes.request.cancelled")} />
      )}
      <ErrorText text={error} />
    </Card>
  );
}

export function ClarifyCard({ item, botId, sessionId }: Props<"clarify">) {
  const t = useT();
  const { busy, error, send } = useAnswer(botId, sessionId, item.requestId);
  const [custom, setCustom] = useState(item.choices.length === 0);
  const [text, setText] = useState("");
  const pending = item.status === "pending";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (value && await send({ kind: "clarify", text: value })) setText("");
  };
  return (
    <Card testId="clarify" icon={<CircleHelp size={16} />} title={item.question} answered={!pending}>
      {!pending && item.answer != null && <p className="question-custom-answer">{item.answer}</p>}
      {!pending && <Status text={t(item.status === "answered" ? "hermes.request.answered" : item.status === "expired" ? "hermes.request.expired" : "hermes.request.cancelled")} />}
      {pending && item.choices.length > 0 && (
        <div className="question-options" role="group" aria-label={item.question}>
          {item.choices.map((choice, index) => (
            <button key={`${index}:${choice}`} type="button" className="question-option" disabled={busy}
              onClick={() => void send({ kind: "clarify", text: choice })}>
              <span className="question-option-badge" aria-hidden="true">{index + 1}</span>
              <span className="question-option-copy"><span className="question-option-label">{choice}</span></span>
            </button>
          ))}
        </div>
      )}
      {pending && item.allowText && !custom && (
        <button type="button" className="question-custom-trigger" onClick={() => setCustom(true)}>{t("hermes.clarify.other")}</button>
      )}
      {pending && (custom || (!item.choices.length && item.allowText)) && (
        <form className="question-custom-form" onSubmit={submit}>
          <input className="question-custom-editor" value={text} onChange={(e) => setText(e.target.value)} disabled={busy}
            aria-label={t("hermes.clarify.answerLabel")} placeholder={t("hermes.clarify.placeholder")} autoFocus={item.choices.length > 0} />
          <button type="submit" className="hermes-action hermes-action-primary" disabled={busy || !text.trim()}>{t("hermes.clarify.send")}</button>
        </form>
      )}
      <ErrorText text={error} />
    </Card>
  );
}

export function SecretCard({ item, botId, sessionId }: Props<"secret">) {
  const t = useT();
  const { busy, error, send } = useAnswer(botId, sessionId, item.requestId);
  const [value, setValue] = useState("");
  const pending = item.status === "pending";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (value && await send({ kind: "secret", value })) setValue("");
  };
  return (
    <Card testId="secret" icon={<KeyRound size={16} />} title={item.prompt} answered={!pending}>
      {item.name && <p className="question-hint">{item.name}</p>}
      {pending ? (
        <form className="question-custom-form" onSubmit={submit}>
          <input type="password" autoComplete="off" className="question-custom-editor" value={value} disabled={busy}
            onChange={(e) => setValue(e.target.value)} aria-label={t("hermes.secret.label")} />
          <button type="submit" className="hermes-action hermes-action-primary" disabled={busy || !value}>{t("hermes.clarify.send")}</button>
          <button type="button" className="hermes-action" disabled={busy} onClick={() => void send({ kind: "secret", value: null })}>{t("hermes.secret.skip")}</button>
        </form>
      ) : <Status text={t(item.status === "answered" ? "hermes.request.answered" : "hermes.request.expired")} />}
      <ErrorText text={error} />
    </Card>
  );
}

export function UnknownCard({ item, botId, sessionId }: Props<"unknown">) {
  const t = useT();
  const { busy, error, send } = useAnswer(botId, sessionId, item.requestId);
  const waiting = item.needsResponse && (item.status ?? "pending") === "pending";
  return (
    <Card testId="unknown" icon={<Sparkles size={16} />} title={waiting ? t("hermes.unknown.waitingTitle") : t("hermes.unknown.title", { type: item.eventType })} answered={!waiting && item.needsResponse}>
      <p className="question-hint hermes-unknown-type"><code>{item.eventType}</code></p>
      {item.summary && <p className="hermes-unknown-summary">{item.summary}</p>}
      {waiting && <p className="question-expired-note">{t("hermes.unknown.waitingHint")}</p>}
      {waiting && item.requestId && (
        <div className="hermes-actions">
          <button type="button" className="hermes-action" disabled={busy} onClick={() => void send({ kind: "unknown", dismiss: true })}>{t("common.dismiss")}</button>
        </div>
      )}
      <ErrorText text={error} />
    </Card>
  );
}

const TOOL_STATUS: Record<"running" | "done" | "failed", MessageKey> = { running: "hermes.tool.running", done: "hermes.tool.done", failed: "hermes.tool.failed" };

export function ToolLine({ item }: { item: Extract<HermesItem, { kind: "tool" }> }) {
  const t = useT();
  return (
    <div className="hermes-tool" data-status={item.status} data-hermes-row="tool">
      <Wrench size={13} aria-hidden="true" className="shrink-0" />
      <span className="hermes-tool-name">{item.title || item.name}</span>
      <span className="hermes-tool-status">{t(TOOL_STATUS[item.status])}</span>
      {item.progress && <span className="hermes-tool-progress">{item.progress}</span>}
    </div>
  );
}

export function SubagentCard({ item }: { item: Extract<HermesItem, { kind: "subagent" }> }) {
  const t = useT();
  return (
    <Card testId="subagent" icon={<BotIcon size={16} />} title={item.title} answered={item.status !== "running"}>
      <Status text={t(item.status === "running" ? "hermes.subagent.running" : item.status === "done" ? "hermes.subagent.done" : "hermes.subagent.failed")} />
      {item.progress && <p className="question-hint">{item.progress}</p>}
      {item.detail && <p className="hermes-unknown-summary">{item.detail}</p>}
    </Card>
  );
}

export function CronLine({ item }: { item: Extract<HermesItem, { kind: "cron" }> }) {
  const t = useT();
  const key: MessageKey = item.status === "started" ? "hermes.cron.started" : item.status === "done" ? "hermes.cron.done" : "hermes.cron.failed";
  return (
    <div className="hermes-line" data-hermes-row="cron">
      <CalendarClock size={13} aria-hidden="true" />
      <span>{t(key, { job: item.job })}</span>
      {item.text && <span className="hermes-line-detail">{item.text}</span>}
    </div>
  );
}

export function NoticeLine({ item }: { item: Extract<HermesItem, { kind: "notice" | "error" | "usage" }> }) {
  const t = useT();
  if (item.kind === "usage") {
    if (item.total == null) return null;
    return <div className="hermes-line hermes-usage" data-hermes-row="usage">{t("hermes.usage.tokens", { count: item.total })}</div>;
  }
  return (
    <div className={clsx("hermes-line", item.kind === "error" && "hermes-line-error")} role={item.kind === "error" ? "alert" : undefined} data-hermes-row={item.kind}>
      {item.kind === "error" && <CircleAlert size={13} aria-hidden="true" />}
      <span>{item.text}</span>
    </div>
  );
}

/** One non-message row of a Hermes chat, or null for messages (the chat draws those). */
export function HermesRow({ item, botId, sessionId }: { item: HermesItem; botId: string; sessionId: string }) {
  switch (item.kind) {
    case "approval": return <ApprovalCard item={item} botId={botId} sessionId={sessionId} />;
    case "clarify": return <ClarifyCard item={item} botId={botId} sessionId={sessionId} />;
    case "secret": return <SecretCard item={item} botId={botId} sessionId={sessionId} />;
    case "unknown": return <UnknownCard item={item} botId={botId} sessionId={sessionId} />;
    case "tool": return <ToolLine item={item} />;
    case "subagent": return <SubagentCard item={item} />;
    case "cron": return <CronLine item={item} />;
    case "notice": case "error": case "usage": return <NoticeLine item={item} />;
    default: return null;
  }
}
