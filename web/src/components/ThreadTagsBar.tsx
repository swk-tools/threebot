// Thread tags as chips (T3 Code's `thread.tags.set`) and "Snooze until I wake it" (`thread.snooze.set` with
// no end). Both are tried when asked and hide for good once T3 says it doesn't have them.
import { useState } from "react";
import { BellOff, Plus, X } from "lucide-react";
import { t3Extensions, useT3Features } from "../lib/t3Extensions";

/** Tags as T3 stores them: lowercase words joined by -, unique, at most 12. */
export function cleanTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 32);
}

export function ThreadTagsBar({ threadId, tags, onChange }: { threadId: string; tags: readonly string[]; onChange?: (tags: string[]) => void }) {
  const { features } = useT3Features();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (features.threadTags === "unsupported") return null;
  const save = async (next: string[]) => {
    setError(null);
    try { onChange?.((await t3Extensions.setTags(threadId, next)).tags); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Couldn't save the tags."); }
  };
  const add = () => {
    const tag = cleanTag(draft);
    setDraft(""); setAdding(false);
    if (tag && !tags.includes(tag) && tags.length < 12) void save([...tags, tag]);
  };
  return (
    <div className="flex flex-wrap items-center gap-1" aria-label="Thread tags" role="list">
      {tags.map((tag) => (
        <span key={tag} role="listitem" className="inline-flex items-center gap-1 rounded-full bg-pill-soft py-0.5 ps-2 pe-1 text-[12px]">
          #{tag}
          <button type="button" aria-label={`Remove tag ${tag}`} className="grid size-4 place-items-center rounded-full hover:bg-hover" onClick={() => void save(tags.filter((item) => item !== tag))}><X size={10} aria-hidden="true" /></button>
        </span>
      ))}
      {adding ? (
        <input autoFocus aria-label="New tag" value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={add}
          onKeyDown={(event) => { if (event.key === "Enter") add(); if (event.key === "Escape") { setDraft(""); setAdding(false); } }}
          className="w-24 rounded-full border border-line bg-transparent px-2 py-0.5 text-[12px] outline-none" />
      ) : tags.length < 12 && (
        <button type="button" aria-label="Add tag" onClick={() => setAdding(true)} className="grid size-6 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"><Plus size={12} aria-hidden="true" /></button>
      )}
      {error && <span className="text-[12px] text-danger" role="alert">{error}</span>}
    </div>
  );
}

export function SnoozeIndefinitelyButton({ threadId, onSnoozed }: { threadId: string; onSnoozed?: () => void }) {
  const { features } = useT3Features();
  const [busy, setBusy] = useState(false);
  if (features.threadSnooze === "unsupported") return null;
  return (
    <button type="button" disabled={busy} className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] hover:bg-hover disabled:opacity-40"
      onClick={() => { setBusy(true); void t3Extensions.snooze(threadId, null).then(() => onSnoozed?.(), () => {}).finally(() => setBusy(false)); }}>
      <BellOff size={14} aria-hidden="true" />Snooze until I wake it
    </button>
  );
}
