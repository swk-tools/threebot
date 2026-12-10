// Read a message aloud. T3 Code's own voices first (POST /api/read-aloud → T3's /api/voice/synthesis/audio:
// ElevenLabs, xAI, OpenRouter), with paragraph and word timings for highlighting. When this T3 has no voice
// synthesis, or it fails, the browser's `speechSynthesis` reads it instead, highlighting from its word
// boundaries. Either way the caller gets the same callbacks and a `stop()`.

export type ReadAloudTiming = { start: number; end: number; text: string; offset: number };
export type ReadAloudAnswer =
  | { engine: "t3"; mimeType: string; audio: string; paragraphs: ReadAloudTiming[]; words: ReadAloudTiming[] }
  | { engine: "browser"; reason: string };

/** A paragraph of the text with where it starts, for highlighting and for the browser voice (one utterance each). */
export type Paragraph = { text: string; offset: number };
export function paragraphsOf(text: string): Paragraph[] {
  const out: Paragraph[] = [];
  const pattern = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  for (const match of text.matchAll(pattern)) {
    const trimmed = match[0].trim();
    if (trimmed) out.push({ text: trimmed, offset: (match.index ?? 0) + match[0].indexOf(trimmed) });
  }
  return out;
}

/** The timing playing at `seconds`, by binary search over sorted timings; -1 between or outside them. */
export function activeTiming(timings: readonly ReadAloudTiming[], seconds: number): number {
  let low = 0, high = timings.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const timing = timings[mid];
    if (seconds < timing.start) high = mid - 1;
    else if (seconds >= timing.end) low = mid + 1;
    else return mid;
  }
  return -1;
}

/** The word around a character index, as the browser's boundary events give it. */
export function wordAt(text: string, index: number): { offset: number; length: number } | null {
  if (index < 0 || index >= text.length) return null;
  const before = text.slice(0, index + 1).search(/\S+$/);
  const start = before === -1 ? index : before;
  const rest = /^\S+/.exec(text.slice(start));
  return rest ? { offset: start, length: rest[0].length } : null;
}

/** Ask the gateway for T3's voice. Any failure reads as "use the browser". */
export async function requestReadAloud(text: string, options: { voice?: string; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<ReadAloudAnswer> {
  const doFetch = options.fetch ?? fetch;
  try {
    const res = await doFetch("/api/read-aloud", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, ...(options.voice ? { voice: options.voice } : {}) }), signal: options.signal });
    if (!res.ok) return { engine: "browser", reason: "unavailable" };
    const value = await res.json() as ReadAloudAnswer;
    return value?.engine === "t3" && typeof value.audio === "string" ? value : { engine: "browser", reason: value?.engine === "browser" ? value.reason : "unavailable" };
  } catch {
    return { engine: "browser", reason: "unavailable" };
  }
}

export type ReadAloudHighlight = { offset: number; length: number };
export type ReadAloudCallbacks = {
  /** The word being spoken (character range in the text), or null between words. */
  onWord?: (word: ReadAloudHighlight | null) => void;
  /** The paragraph being spoken (its index in `paragraphsOf(text)`), or -1. */
  onParagraph?: (index: number) => void;
};
/** What reading aloud runs on. Tests and other hosts pass their own. */
export type ReadAloudHost = {
  fetch?: typeof fetch;
  createAudio?: (src: string) => HTMLAudioElement;
  speech?: Pick<SpeechSynthesis, "speak" | "cancel"> | null;
  createUtterance?: (text: string) => SpeechSynthesisUtterance;
};
export type ReadAloudPlayback = { engine: "t3" | "browser" | "none"; done: Promise<void>; stop: () => void };

function browserHost(): Required<Pick<ReadAloudHost, "speech" | "createUtterance">> | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance !== "function") return null;
  return { speech: window.speechSynthesis, createUtterance: (text) => new SpeechSynthesisUtterance(text) };
}

/** Read `text` aloud, highlighting as it goes. Resolves `done` when it ends or is stopped. */
export async function readAloud(text: string, callbacks: ReadAloudCallbacks & { voice?: string; lang?: string } = {}, host: ReadAloudHost = {}): Promise<ReadAloudPlayback> {
  const paragraphs = paragraphsOf(text);
  const answer = await requestReadAloud(text, { voice: callbacks.voice, fetch: host.fetch });
  if (answer.engine === "t3") {
    const audio = (host.createAudio ?? ((src: string) => new Audio(src)))(`data:${answer.mimeType};base64,${answer.audio}`);
    let lastWord = -2, lastParagraph = -2;
    const tick = () => {
      const t = audio.currentTime;
      const word = activeTiming(answer.words, t);
      if (word !== lastWord) { lastWord = word; callbacks.onWord?.(word === -1 ? null : { offset: answer.words[word].offset, length: answer.words[word].text.length }); }
      const paragraph = answer.paragraphs.length ? activeTiming(answer.paragraphs, t) : -1;
      if (paragraph !== lastParagraph) { lastParagraph = paragraph; callbacks.onParagraph?.(paragraph); }
    };
    const done = new Promise<void>((resolve) => {
      const finish = () => { callbacks.onWord?.(null); callbacks.onParagraph?.(-1); resolve(); };
      audio.addEventListener("timeupdate", tick);
      audio.addEventListener("ended", finish, { once: true });
      audio.addEventListener("error", finish, { once: true });
      audio.addEventListener("pause", () => { if (audio.currentTime < (audio.duration || Infinity)) finish(); }, { once: true });
    });
    void audio.play()?.catch?.(() => audio.dispatchEvent(new Event("error")));
    return { engine: "t3", done, stop: () => audio.pause() };
  }

  const browser = host.speech !== undefined && host.createUtterance ? { speech: host.speech, createUtterance: host.createUtterance } : browserHost();
  if (!browser?.speech) return { engine: "none", done: Promise.resolve(), stop: () => {} };
  const { speech, createUtterance } = browser;
  let stopped = false;
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    let ended = false;
    finish = () => { if (ended) return; ended = true; callbacks.onWord?.(null); callbacks.onParagraph?.(-1); resolve(); };
    let index = 0;
    const next = () => {
      if (stopped || index >= paragraphs.length) { finish(); return; }
      const paragraph = paragraphs[index];
      const utterance = createUtterance(paragraph.text);
      if (callbacks.lang) utterance.lang = callbacks.lang;
      const current = index;
      utterance.onstart = () => callbacks.onParagraph?.(current);
      utterance.onboundary = (event) => {
        if (event.name && event.name !== "word") return;
        const word = wordAt(paragraph.text, event.charIndex);
        callbacks.onWord?.(word ? { offset: paragraph.offset + word.offset, length: word.length } : null);
      };
      utterance.onend = () => { index++; next(); };
      utterance.onerror = () => { stopped = true; next(); };
      speech.speak(utterance);
    };
    next();
  });
  return { engine: "browser", done, stop: () => { stopped = true; speech.cancel(); finish(); } };
}
