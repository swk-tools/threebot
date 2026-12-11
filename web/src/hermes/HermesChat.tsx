// A Hermes Bot's chat: its sessions, the streamed transcript with every card, and a composer.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { ArrowLeft, ArrowUp, Brain, Ellipsis, Square } from "lucide-react";
import type { HermesItem } from "../../../shared/hermes.mts";
import { hermesItemWaiting } from "../../../shared/hermes.mts";
import { RichMarkdown } from "../components/RichMarkdown";
import { Avatar } from "../components/Avatar";
import { Menu, Spinner } from "../components/ui";
import { useT, type MessageKey } from "../i18n";
import { HermesRow } from "./HermesCards";
import {
  hermesApi, loadSessions, loadTranscript, selectHermes, sendHermes, transcriptKey, useHermes,
} from "./store";
import "./hermes.css";

const LINK_LABEL: Record<string, MessageKey> = {
  connecting: "hermes.link.connecting", online: "hermes.link.online", offline: "hermes.link.offline",
  unauthorized: "hermes.link.unauthorized", disabled: "hermes.link.disabled",
};

export function HermesChat({ botId, sessionId, onBack }: { botId: string; sessionId: string | null; onBack?: () => void }) {
  const t = useT();
  const bot = useHermes((s) => s.bots[botId]);
  const sessions = useHermes((s) => s.sessions[botId]);
  const transcript = useHermes((s) => (sessionId ? s.transcripts[transcriptKey(botId, sessionId)] : undefined));
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => { if (!sessions) void loadSessions(botId); }, [botId, sessions]);
  useEffect(() => { if (sessionId && !transcript?.loaded) void loadTranscript(botId, sessionId); }, [botId, sessionId, transcript?.loaded]);

  const items = transcript?.items ?? [];
  const working = useMemo(() => items.some((it) => (it.kind === "assistant" || it.kind === "reasoning") && it.streaming) || items.some((it) => it.kind === "tool" && it.status === "running"), [items]);
  const sessionActivity = sessions?.find((session) => session.id === sessionId)?.activity;
  const waitingHere = useMemo(() => items.some(hermesItemWaiting), [items]);
  const busy = (working || sessionActivity === "working") && !waitingHere;

  useEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items]);

  if (!bot) return <div className="grid flex-1 place-items-center bg-chat text-muted"><Spinner size={18} /></div>;

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true); setError(null);
    try {
      stick.current = true;
      await sendHermes(botId, sessionId, text);
      setDraft("");
    } catch (e) { setError((e as Error).message); }
    finally { setSending(false); }
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  };
  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); } catch (e) { setError((e as Error).message); }
  };
  const menuItems = [
    { label: t("hermes.chat.newChat"), onSelect: () => void selectHermes(botId, null).then(() => useHermes.setState({ selected: { botId, sessionId: null } })) },
    ...(sessionId && bot.features.commands ? [
      { label: t("hermes.chat.compress"), onSelect: () => void run(() => hermesApi.command(botId, sessionId, "compress")) },
    ] : []),
    ...(sessionId && sessionId !== "cron" ? [
      { label: t("hermes.chat.reset"), onSelect: () => void run(async () => { const r = await hermesApi.command(botId, sessionId, "reset"); if (r.sessionId) await selectHermes(botId, r.sessionId); }) },
    ] : []),
  ];
  const online = bot.link === "online";

  return (
    <div className="hermes-chat chat-view flex min-w-0 flex-1 flex-col bg-chat" data-hermes-bot={bot.id}>
      <header className="hermes-chat-header">
        {onBack && <button type="button" className="hermes-icon-button" onClick={onBack} aria-label={t("common.back")}><ArrowLeft size={18} /></button>}
        <Avatar shape={bot.shape} color={bot.color} size={32} state={busy ? "working" : bot.activity === "waiting" ? "waiting" : "idle"} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-medium">{bot.name}</div>
          <div className={clsx("hermes-link truncate text-[12px]", !online && "hermes-link-off")} data-link={bot.link}>
            {busy ? t("hermes.status.working") : bot.activity === "waiting" ? t("hermes.status.waiting") : t(LINK_LABEL[bot.link])}
            {bot.lastError && !online ? ` · ${bot.lastError}` : ""}
          </div>
        </div>
        {sessions && sessions.length > 0 && (
          <select className="hermes-select" aria-label={t("hermes.chat.sessions")} value={sessionId ?? ""}
            onChange={(e) => void selectHermes(botId, e.target.value || null).then(() => { if (!e.target.value) useHermes.setState({ selected: { botId, sessionId: null } }); })}>
            <option value="">{t("hermes.chat.newChat")}</option>
            {sessions.map((s) => <option key={s.id} value={s.id}>{s.title || s.id}</option>)}
          </select>
        )}
        {bot.features.models && bot.models.length > 0 && (
          <select className="hermes-select hermes-model" aria-label={t("hermes.chat.model")} value={bot.model ?? ""}
            onChange={(e) => void run(() => hermesApi.setModel(botId, sessionId, e.target.value))}>
            {!bot.model && <option value="">{t("hermes.chat.defaultModel")}</option>}
            {bot.models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        )}
        <button type="button" className="hermes-icon-button" aria-label={t("hermes.chat.more")} onClick={(e) => setMenu({ x: e.clientX, y: e.clientY })}><Ellipsis size={18} /></button>
        {menu && <Menu items={menuItems} x={menu.x} y={menu.y} onClose={() => setMenu(null)} />}
      </header>

      <div ref={list} className="hermes-transcript scroll-thin" onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {sessionId && !transcript?.loaded && <div className="grid place-items-center py-10 text-muted"><Spinner size={16} /></div>}
        {transcript?.error && <p className="hermes-line hermes-line-error" role="alert">{transcript.error}</p>}
        {!sessionId && <p className="hermes-empty">{online ? t("hermes.chat.empty", { name: bot.name }) : t("hermes.chat.offline", { name: bot.name })}</p>}
        {items.map((item) => <HermesTranscriptRow key={item.id} item={item} botId={botId} sessionId={sessionId!} />)}
        {busy && <div className="hermes-working" aria-live="polite"><span className="working-dots" data-working="true" aria-hidden="true"><i /><i /><i /></span>{t("hermes.status.working")}</div>}
      </div>

      {error && <p className="hermes-composer-error" role="alert">{error}</p>}
      {sessionId !== "cron" && <form className="hermes-composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <textarea value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} rows={1}
          placeholder={t("hermes.chat.placeholder", { name: bot.name })} aria-label={t("hermes.chat.messageLabel", { name: bot.name })}
          disabled={!online} className="hermes-input" />
        {(busy || waitingHere || sessionActivity === "waiting") && sessionId
          ? <button type="button" className="hermes-send" aria-label={t("hermes.chat.stop")} onClick={() => void run(() => hermesApi.interrupt(botId, sessionId))}><Square size={14} /></button>
          : <button type="submit" className="hermes-send" aria-label={t("hermes.chat.send")} disabled={!draft.trim() || sending || !online}>{sending ? <Spinner size={14} /> : <ArrowUp size={16} />}</button>}
      </form>}
    </div>
  );
}

function HermesTranscriptRow({ item, botId, sessionId }: { item: HermesItem; botId: string; sessionId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (item.kind === "user") return <div className="hermes-msg hermes-msg-user"><div className="bubble hermes-bubble-user" data-message-body="plain">{item.text}</div></div>;
  if (item.kind === "assistant") {
    if (!item.text) return null;
    return <div className="hermes-msg"><div className="md bubble bg-bubble-bot hermes-bubble-bot"><RichMarkdown isAnimating={item.streaming}>{item.text}</RichMarkdown></div></div>;
  }
  if (item.kind === "reasoning") {
    if (!item.text) return null;
    return (
      <div className="hermes-reasoning">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}><Brain size={13} aria-hidden="true" /> {t("hermes.reasoning")}</button>
        {open && <p>{item.text}</p>}
      </div>
    );
  }
  return <div className="hermes-row"><HermesRow item={item} botId={botId} sessionId={sessionId} /></div>;
}
