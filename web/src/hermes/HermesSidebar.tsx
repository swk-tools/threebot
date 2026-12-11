// Hermes Bots in the sidebar, under their own heading, beside the T3 Bots.
import clsx from "clsx";
import { useT } from "../i18n";
import { Avatar } from "../components/Avatar";
import { useApp } from "../store";
import { selectHermes, useHermes } from "./store";
import "./hermes.css";

/** Opens a Hermes Bot and closes whatever T3 Bot, room or page was open. */
export function openHermesBot(botId: string, sessionId?: string | null) {
  useApp.setState({ selected: null, selectedThreadId: null, page: null, selectedRoom: null });
  void selectHermes(botId, sessionId);
}

export function HermesSidebar({ large }: { large: boolean }) {
  const t = useT();
  const order = useHermes((s) => s.order);
  const bots = useHermes((s) => s.bots);
  const selected = useHermes((s) => s.selected?.botId ?? null);
  if (!order.length) return null;
  const waitingTotal = order.reduce((n, id) => n + (bots[id]?.waiting ?? 0), 0);
  const firstWaiting = order.find((id) => (bots[id]?.waiting ?? 0) > 0);
  return (
    <div className="hermes-sidebar mb-2" data-hermes-sidebar="">
      <div className="hermes-sidebar-title">{t("hermes.sidebar.title")}</div>
      {waitingTotal > 0 && firstWaiting && (
        <button type="button" onClick={() => openHermesBot(firstWaiting)} data-hermes-needs-you=""
          aria-label={t("nav.needsYouAria", { count: waitingTotal })}
          className={clsx("mb-1 flex min-w-0 items-center gap-2 rounded-[10px] bg-attention/15 px-3 text-left font-medium text-attention hover:bg-attention/20", large ? "mx-2 min-h-11 w-[calc(100%-16px)] text-[15px]" : "min-h-9 w-full text-[13.5px]")}>
          <span className="size-2 shrink-0 rounded-full bg-attention" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t("nav.needsYou")} · <span className="tabular-nums">{waitingTotal}</span></span>
        </button>
      )}
      {order.map((id) => {
        const bot = bots[id];
        if (!bot) return null;
        const working = bot.activity === "working";
        const waiting = bot.waiting > 0 || bot.activity === "waiting";
        const status = bot.link !== "online"
          ? t(bot.link === "unauthorized" ? "hermes.link.unauthorized" : bot.link === "disabled" ? "hermes.link.disabled" : bot.link === "connecting" ? "hermes.link.connecting" : "hermes.link.offline")
          : waiting ? t("hermes.status.needsYou") : working ? t("hermes.status.working") : bot.preview?.text ?? t("hermes.link.online");
        return (
          <div key={id} className="roster-row relative" data-status={waiting ? "waiting" : working ? "working" : "idle"} data-working={working || undefined}>
            <button type="button" onClick={() => openHermesBot(id)}
              aria-label={t("hermes.sidebar.open", { name: bot.name }) + (waiting ? `, ${t("hermes.status.needsYou")}` : "")}
              className={clsx("bot-row flex w-full items-center gap-3 rounded-[10px] px-2 py-[9px] text-left transition-colors", selected === id ? "bg-active" : "hover:bg-hover")}>
              <Avatar shape={bot.shape} color={bot.color} size={large ? 44 : 36} state={working ? "working" : waiting ? "waiting" : bot.link === "online" ? "idle" : "sleeping"} />
              <span className="min-w-0 flex-1">
                <span className="bot-row-name block truncate text-[13.5px] leading-5 text-fg">{bot.name}</span>
                <span className={clsx("bot-row-preview block truncate text-[12.5px] leading-[18px]", waiting ? "text-attention" : "text-muted")}>{status}</span>
              </span>
              <span className="row-indicators">
                {working && <span className="working-dots row-status" data-working="true" aria-hidden="true"><i /><i /><i /></span>}
                {waiting && <span className="hermes-dot" aria-hidden="true" />}
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
