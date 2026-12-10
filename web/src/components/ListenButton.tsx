import { useEffect, useMemo, useSyncExternalStore } from "react";
import clsx from "clsx";
import { Pause, Play, Square, Volume2 } from "lucide-react";
import { stripMarkdownForSpeech, tts, type TtsController } from "../lib/tts";

export type ListenButtonProps = {
  /** Unique id for this reply so switching replies cancels the previous one cleanly. */
  replyId: string;
  /** Raw Markdown or plain text of the reply. */
  text: string;
  lang?: string;
  rate?: number;
  /** Injectable TTS controller (defaults to the shared `tts` singleton). */
  controller?: TtsController;
  /** Compact icon-only presentation suitable for reply action bars. */
  compact?: boolean;
  /** When true, render a disabled fallback button instead of hiding when speechSynthesis is unavailable. */
  showUnsupported?: boolean;
  className?: string;
};

/**
 * Per-reply Listen button: reads a Bot reply aloud using browser speech synthesis with
 * play / pause / stop controls, graceful degradation when unavailable, and automatic
 * cancellation when switching replies or unmounting.
 */
export function ListenButton({
  replyId,
  text,
  lang,
  rate,
  controller = tts,
  compact = false,
  showUnsupported = false,
  className,
}: ListenButtonProps) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const speakable = useMemo(() => stripMarkdownForSpeech(text), [text]);

  // Cancel playback automatically if this reply unmounts or its replyId changes while active.
  useEffect(() => () => {
    controller.stop(replyId);
  }, [controller, replyId]);

  if (!speakable) return null;

  if (!snapshot.supported) {
    if (!showUnsupported) return null;
    return (
      <button
        type="button"
        disabled
        aria-disabled="true"
        aria-label="Listen unavailable"
        title="Read aloud isn't available in this browser"
        className={clsx(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12px] text-muted opacity-40",
          className,
        )}
      >
        <Volume2 size={14} aria-hidden="true" />
        {!compact && <span>Listen</span>}
      </button>
    );
  }

  const isActive = snapshot.activeId === replyId;
  const isPlaying = isActive && snapshot.status === "playing";
  const isPaused = isActive && snapshot.status === "paused";
  const primaryLabel = isPlaying ? "Pause" : isPaused ? "Resume" : "Listen";

  return (
    <span className={clsx("inline-flex items-center gap-1", className)} data-listen-state={isActive ? snapshot.status : "idle"}>
      <button
        type="button"
        onClick={() => controller.toggle(replyId, text, { lang, rate })}
        aria-label={primaryLabel}
        aria-pressed={isActive}
        title={primaryLabel}
        className={clsx(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12px] transition-colors focus-visible:outline-2 focus-visible:outline-accent",
          isActive
            ? "bg-active text-fg hover:bg-hover"
            : "text-muted hover:bg-hover hover:text-fg",
        )}
      >
        {isPlaying ? (
          <Pause size={13} aria-hidden="true" />
        ) : isPaused ? (
          <Play size={13} aria-hidden="true" />
        ) : (
          <Volume2 size={14} aria-hidden="true" />
        )}
        {!compact && <span>{primaryLabel}</span>}
      </button>
      {isActive && (
        <button
          type="button"
          onClick={() => controller.stop(replyId)}
          aria-label="Stop"
          title="Stop"
          className="grid size-7 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
        >
          <Square size={11} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
