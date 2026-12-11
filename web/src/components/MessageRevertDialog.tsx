import { useEffect, useId, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { readRollbackFiles } from "../lib/runtimeApi";
import { RevertError, rollbackConversation, type RevertTarget } from "../lib/messageRevert";
import { useT } from "../i18n";
import { Modal, Pill, Spinner } from "./ui";

/** Files beyond this many collapse into one "and N more" line; the list itself scrolls. */
const FILE_LIST_LIMIT = 50;

type Files = { state: "loading" } | { state: "ready"; paths: string[] } | { state: "unavailable" };

/**
 * Confirms reverting the conversation to before one of your messages. Files are restored only when
 * the user ticks the box, and only when T3 reports files that changed since that message.
 */
export function MessageRevertDialog({ threadId, snippet, target, onClose, onReverted }: {
  threadId: string;
  snippet: string;
  target: RevertTarget;
  onClose: () => void;
  onReverted: (restoredFiles: boolean) => void;
}) {
  const t = useT();
  const [files, setFiles] = useState<Files>(() => target.latestTurn > (target.checkpoint.turn ?? 0) ? { state: "loading" } : { state: "ready", paths: [] });
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hintId = useId();
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    if (files.state !== "loading") return;
    let current = true;
    readRollbackFiles(threadId, target.checkpoint, target.latestTurn).then(
      (paths) => { if (current) setFiles({ state: "ready", paths }); },
      () => { if (current) setFiles({ state: "unavailable" }); },
    );
    return () => { current = false; };
  }, [threadId, target.checkpoint, target.latestTurn]);

  const changed = files.state === "ready" ? files.paths : [];
  const restoring = restoreFiles && changed.length > 0;
  const close = () => { if (!busy) onClose(); };
  const revert = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await rollbackConversation(threadId, target.checkpoint, restoring);
      if (!live.current) return;
      onReverted(restoring);
    } catch (cause) {
      if (!live.current) return;
      setBusy(false);
      setError(cause instanceof RevertError && cause.reason === "timeout"
        ? t("chat.revert.timeout")
        : cause instanceof Error && cause.message.trim()
          ? t("chat.revert.failed", { reason: cause.message.trim() })
          : t("chat.revert.failedGeneric"));
    }
  };

  return (
    <Modal title={t("chat.revert.title")} onClose={close} className="message-revert-dialog w-[440px] max-w-full">
      <div className="flex min-w-0 flex-col gap-3 p-4 text-[13.5px]" aria-busy={busy || undefined}>
        {snippet && <blockquote className="message-revert-snippet m-0 line-clamp-3 break-words rounded-xl bg-card px-3 py-2 whitespace-pre-wrap text-fg">{snippet}</blockquote>}
        <p className="m-0 text-fg">{t("chat.revert.summary", { count: target.turns })}</p>
        <p className="m-0 text-muted">{t("chat.revert.prefillNote")}</p>
        {files.state === "loading" && <p className="m-0 flex items-center gap-2 text-muted" role="status"><Spinner size={12} />{t("chat.revert.filesLoading")}</p>}
        {files.state === "unavailable" && <p className="m-0 text-muted">{t("chat.revert.filesUnavailable")}</p>}
        {files.state === "ready" && changed.length === 0 && <p className="m-0 text-muted">{t("chat.revert.noFiles")}</p>}
        {changed.length > 0 && <div className="flex min-w-0 flex-col gap-2">
          <p className="m-0 font-medium text-fg">{t("chat.revert.filesHeading", { count: changed.length })}</p>
          <ul className="message-revert-files scroll-thin m-0 max-h-40 min-w-0 list-none overflow-y-auto rounded-xl border border-line p-0 py-1">
            {changed.slice(0, FILE_LIST_LIMIT).map((path) => <li key={path} className="truncate px-3 py-0.5 font-mono text-[12px] text-muted" title={path}>{path}</li>)}
            {changed.length > FILE_LIST_LIMIT && <li className="px-3 py-0.5 text-[12px] text-muted">{t("chat.revert.filesMore", { count: changed.length - FILE_LIST_LIMIT })}</li>}
          </ul>
          <label className="flex cursor-pointer items-start gap-2.5 text-fg">
            <input type="checkbox" className="mt-[3px] size-4 shrink-0 accent-[var(--accent)]" checked={restoreFiles} disabled={busy} aria-describedby={hintId} onChange={(event) => setRestoreFiles(event.currentTarget.checked)} />
            <span>{t("chat.revert.restoreFiles")}</span>
          </label>
          <p id={hintId} className="m-0 text-[12.5px] text-muted">{restoreFiles ? t("chat.revert.restoreFilesOn") : t("chat.revert.restoreFilesOff")}</p>
        </div>}
        {error && <p className="m-0 break-words text-danger" role="alert">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-line p-3">
        <Pill variant="soft" disabled={busy} onClick={close}>{t("common.cancel")}</Pill>
        <Pill variant="danger" disabled={busy} onClick={() => void revert()}>
          {busy ? <Spinner size={12} /> : <RotateCcw size={14} aria-hidden="true" />}
          {busy ? t("chat.revert.reverting") : t("chat.revert.confirm")}
        </Pill>
      </div>
    </Modal>
  );
}
