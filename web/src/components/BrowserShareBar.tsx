import { Globe, X } from "lucide-react";
import { useT } from "../i18n";
import { clearShareChip, setShareChip, useBrowserEmbed, type ShareErrorCode } from "../lib/browserEmbed";
import type { Bot } from "../lib/types";

/** Embed-only share affordance: prompt row, local chip (never transfers on bot/thread switch), inline refusals. */
export function BrowserShareBar({ bot }: { bot: Bot }) {
  const t = useT();
  const embed = useBrowserEmbed((s) => s.embed);
  const activeTab = useBrowserEmbed((s) => s.activeTab);
  const chip = useBrowserEmbed((s) => s.chip);
  const shareError = useBrowserEmbed((s) => s.shareError);
  const shareCurrentOrigin = useBrowserEmbed((s) => s.shareCurrentOrigin);
  if (!embed) return null;

  const errorText = (code: ShareErrorCode | null): string | null => {
    if (!code) return null;
    switch (code) {
      case "no_gesture": return t("browserEmbed.errorNoGesture");
      case "origin_changed": return t("browserEmbed.errorOriginChanged", { host: hostOf(shareCurrentOrigin) || "?" });
      case "tab_changed": return t("browserEmbed.errorTabChanged");
      case "bot_not_enabled": return t("browserEmbed.errorBotNotEnabled", { bot: bot.name });
      case "url_blocked": return t("browserEmbed.errorUrlBlocked");
      case "bridge_offline": return t("browserEmbed.errorBridgeOffline");
      case "tab_busy": return t("browserEmbed.errorTabBusy");
      case "send_failed": return t("browserEmbed.errorSendFailed");
      case "question_pending": return t("browserEmbed.errorQuestionPending");
      case "unsupported_path": return t("browserEmbed.errorUnsupportedPath");
      default: return null;
    }
  };

  if (chip) {
    return (
      <div className="browser-share-bar" role="status">
        <Globe size={14} aria-hidden="true" className="shrink-0" />
        <span className="browser-share-chip-text">
          {t("browserEmbed.chipLabel", { host: chip.host })}
          {errorText(shareError) && <span className="text-danger"> · {errorText(shareError)}</span>}
        </span>
        <button
          type="button"
          className="browser-share-dismiss"
          aria-label={t("browserEmbed.removeShareAria")}
          title={t("browserEmbed.removeShareAria")}
          onClick={() => clearShareChip()}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    );
  }
  if (!activeTab?.shareable) return null;
  return (
    <div className="browser-share-bar" role="status">
      {/* ARGUS-13: no third-party favicon request from the app; a neutral local icon. */}
      <Globe size={14} aria-hidden="true" className="shrink-0" />
      <button
        type="button"
        className="browser-share-prompt"
        onClick={() => setShareChip({ tabId: activeTab.tabId, host: activeTab.host, origin: activeTab.origin })}
      >
        <span className="browser-share-host">{activeTab.host}</span>
        <span className="browser-share-verb">· {t("browserEmbed.sharePrompt", { bot: bot.name })}</span>
      </button>
    </div>
  );
}

function hostOf(origin: string | null): string {
  if (!origin) return "";
  try { return new URL(origin).host; } catch { return origin; }
}
