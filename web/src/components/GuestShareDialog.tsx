// Guest share links: a 24-hour link to a thread for someone without an account. Read-only, or moderated
// (they can write, and you approve each message). Needs T3 Code's `guestShare`; renders nothing without it.
import { useEffect, useState } from "react";
import { Check, Copy, Trash2 } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { copyText } from "../lib/t3";
import { t3Extensions, type GuestShareLink } from "../lib/t3Extensions";

export function GuestShareDialog({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const [links, setLinks] = useState<GuestShareLink[] | null>(null);
  const [supported, setSupported] = useState(true);
  const [mode, setMode] = useState<"read-only" | "moderated">("read-only");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    t3Extensions.guestShares(threadId).then((answer) => {
      if (!live) return;
      setSupported(answer.supported);
      setLinks(answer.links ?? []);
      // An older T3 Code: there's nothing to share with, so the dialog closes itself.
      if (!answer.supported) onClose();
    }, () => { if (live) setLinks([]); });
    return () => { live = false; };
  }, [threadId]);
  if (!supported) return null;
  const create = async () => {
    setBusy(true); setError(null);
    try {
      const { link } = await t3Extensions.createGuestShare(threadId, mode);
      setLinks((current) => [link, ...(current ?? [])]);
      await copyText(link.url).then(() => setCopied(link.id), () => {});
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Couldn't make a link."); }
    finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    try { await t3Extensions.revokeGuestShare(id); setLinks((current) => (current ?? []).filter((link) => link.id !== id)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Couldn't turn the link off."); }
  };
  return (
    <Modal onClose={onClose} title="Share with a guest" className="w-[440px]">
      <div className="dialog-body space-y-3 px-5 pb-5">
        <p className="text-[13px] text-muted">Anyone with the link can open this thread for 24 hours, without an account.</p>
        <div role="radiogroup" aria-label="What guests can do" className="grid grid-cols-2 gap-2">
          {(["read-only", "moderated"] as const).map((option) => (
            <button key={option} type="button" role="radio" aria-checked={mode === option} onClick={() => setMode(option)}
              className={`rounded-xl border p-2 text-start text-[13px] ${mode === option ? "border-line-strong bg-active" : "border-line hover:bg-hover"}`}>
              <span className="block font-medium">{option === "read-only" ? "Read only" : "Moderated"}</span>
              <span className="block text-[12px] text-muted">{option === "read-only" ? "They can read along." : "They can write; you approve each message."}</span>
            </button>
          ))}
        </div>
        <Pill disabled={busy} onClick={() => void create()}>{busy ? "Making a link…" : "Create link"}</Pill>
        {error && <p className="text-[12.5px] text-danger" role="alert">{error}</p>}
        {links === null ? <Spinner /> : links.map((link) => (
          <div key={link.id} className="flex items-center gap-2 rounded-lg border border-line py-1 ps-2 pe-1">
            <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{link.url}</span>
            <span className="text-[11.5px] text-muted">{link.mode === "moderated" ? "Moderated" : "Read only"}</span>
            <button type="button" aria-label="Copy link" className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover" onClick={() => void copyText(link.url).then(() => setCopied(link.id), () => {})}>
              {copied === link.id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            </button>
            <button type="button" aria-label="Turn off link" className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover" onClick={() => void revoke(link.id)}><Trash2 size={13} aria-hidden="true" /></button>
          </div>
        ))}
      </div>
    </Modal>
  );
}
