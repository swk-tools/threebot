// Voice speech tuning (T3 Code's `voice.getSpeechTuning` / `voice.setSpeechTuning`): words dictation should
// know (names, jargon), how fast replies are spoken, and an instruction applied to every transcript.
// Renders nothing on a T3 Code without it.
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Pill } from "./ui";
import { t3Extensions, type SpeechTuning } from "../lib/t3Extensions";

/** Words typed as "a, b; c" or one per line, trimmed and deduplicated. */
export function parseVocabulary(text: string, current: readonly string[] = []): string[] {
  return [...new Set([...current, ...text.split(/[,;\n]/).map((word) => word.trim()).filter(Boolean)])].slice(0, 200);
}

export function SpeechTuningPanel() {
  const [tuning, setTuning] = useState<SpeechTuning | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    t3Extensions.speechTuning().then((answer) => { if (live && answer.supported && answer.tuning) setTuning(answer.tuning); }, () => {});
    return () => { live = false; };
  }, []);
  if (!tuning) return null;
  const save = async () => {
    setBusy(true); setMessage(null);
    try { setTuning((await t3Extensions.setSpeechTuning({ ...tuning, vocabulary: parseVocabulary(draft, tuning.vocabulary) })).tuning); setDraft(""); setMessage("Saved."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Couldn't save."); }
    finally { setBusy(false); }
  };
  return (
    <section aria-label="Speech tuning" className="space-y-3">
      <div>
        <p className="text-[13px] font-medium">Custom words</p>
        <p className="text-[12px] text-muted">Names and terms dictation should spell your way.</p>
        <div className="mt-1 flex flex-wrap gap-1">
          {tuning.vocabulary.map((word) => (
            <span key={word} className="inline-flex items-center gap-1 rounded-full bg-pill-soft py-0.5 ps-2 pe-1 text-[12px]">
              {word}
              <button type="button" aria-label={`Remove ${word}`} className="grid size-4 place-items-center rounded-full hover:bg-hover" onClick={() => setTuning({ ...tuning, vocabulary: tuning.vocabulary.filter((item) => item !== word) })}><X size={10} aria-hidden="true" /></button>
            </span>
          ))}
        </div>
        <input aria-label="Add words" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Threebot, Kubernetes, Siobhán"
          className="mt-1 w-full rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
      </div>
      <label className="block">
        <span className="text-[13px] font-medium">Speaking speed: {tuning.acceleration.toFixed(1)}×</span>
        <input type="range" min={0.5} max={2} step={0.1} value={tuning.acceleration} aria-label="Speaking speed" className="mt-1 block w-full"
          onChange={(event) => setTuning({ ...tuning, acceleration: Number(event.target.value) })} />
      </label>
      <label className="block">
        <span className="text-[13px] font-medium">After each transcript</span>
        <textarea rows={2} value={tuning.postPrompt} aria-label="After each transcript" placeholder="Fix punctuation and keep my wording."
          onChange={(event) => setTuning({ ...tuning, postPrompt: event.target.value })}
          className="mt-1 w-full rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
      </label>
      <div className="flex items-center gap-2"><Pill disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Pill>{message && <span className="text-[12.5px] text-muted" role="status">{message}</span>}</div>
    </section>
  );
}
