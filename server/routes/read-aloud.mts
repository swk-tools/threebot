// Read aloud: POST /api/read-aloud and POST /api/voice/read-aloud { text, voice? }.
// Prefers T3 Code's own voices (`/api/voice/synthesis/audio`: ElevenLabs, xAI, OpenRouter) with paragraph
// and word timings for highlighting. A T3 without synthesis answers `{ engine: "browser" }`, and the app
// reads aloud with the browser's `speechSynthesis` instead. Never an error for a missing feature.
import type { IncomingMessage } from "node:http";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

export const READ_ALOUD_MAX_CHARS = 20_000;

export type ReadAloudTiming = { start: number; end: number; text: string; offset: number };
export type ReadAloudAnswer =
  | { engine: "t3"; mimeType: string; audio: string; paragraphs: ReadAloudTiming[]; words: ReadAloudTiming[] }
  | { engine: "browser"; reason: "unsupported" | "unavailable" };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Timings as T3 sends them, in seconds, sorted, with anything malformed dropped. */
export function readTimings(raw: unknown): ReadAloudTiming[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): ReadAloudTiming[] => {
    if (!isRecord(item)) return [];
    const start = Number(item.start ?? item.startSeconds), end = Number(item.end ?? item.endSeconds);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return [];
    return [{ start, end, text: typeof item.text === "string" ? item.text.slice(0, 5000) : "", offset: Math.max(0, Math.floor(Number(item.offset ?? item.charOffset ?? 0)) || 0) }];
  }).sort((a, b) => a.start - b.start).slice(0, 20_000);
}

/** T3's synthesis answer as the app gets it: JSON with base64 audio and timings, or bare audio bytes. */
export async function readSynthesis(res: Response): Promise<ReadAloudAnswer> {
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/json") {
    const value: unknown = await res.json().catch(() => null);
    if (!isRecord(value) || typeof value.audio !== "string" || !/^[A-Za-z0-9+/=]+$/.test(value.audio)) return { engine: "browser", reason: "unavailable" };
    const mimeType = typeof value.mimeType === "string" && /^audio\/[\w.+-]+$/.test(value.mimeType) ? value.mimeType : "audio/mpeg";
    return { engine: "t3", mimeType, audio: value.audio, paragraphs: readTimings(value.paragraphs), words: readTimings(value.words) };
  }
  if (!type.startsWith("audio/")) return { engine: "browser", reason: "unavailable" };
  const audio = Buffer.from(await res.arrayBuffer()).toString("base64");
  return { engine: "t3", mimeType: type, audio, paragraphs: [], words: [] };
}

export function createReadAloudRoutes({ synthesize, supported, send, readBody, requireJson }: {
  /** T3's synthesis response, or null when this T3 has none (`T3ExtendedRpc.synthesize`). */
  synthesize: (input: { text: string; voice?: string; timings?: boolean }) => Promise<Response | null>;
  /** Whether T3 is already known not to have synthesis (feature cache), to skip the round trip. */
  supported?: () => boolean;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  const handleReadAloud = async ({ req, res }: RouteContext) => {
    try {
      requireJson(req);
      const value = await readBody(req, 128 * 1024);
      const text = isRecord(value) && typeof value.text === "string" ? value.text.trim() : "";
      if (!text) return send(res, 400, { error: "Send the text to read." });
      if (text.length > READ_ALOUD_MAX_CHARS) return send(res, 413, { error: `Read up to ${READ_ALOUD_MAX_CHARS} characters at a time.` });
      const voice = isRecord(value) && typeof value.voice === "string" && /^[\w:.-]{1,120}$/.test(value.voice) ? value.voice : undefined;
      if (supported && !supported()) return send(res, 200, { engine: "browser", reason: "unsupported" } satisfies ReadAloudAnswer, { "cache-control": "no-store" });
      const answer = await synthesize({ text, voice, timings: true });
      const result: ReadAloudAnswer = answer ? await readSynthesis(answer) : { engine: "browser", reason: supported && !supported() ? "unsupported" : "unavailable" };
      return send(res, 200, result, { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      if (status !== 500) return send(res, status, { error: String((error as Error).message) });
      return send(res, 200, { engine: "browser", reason: "unavailable" } satisfies ReadAloudAnswer, { "cache-control": "no-store" });
    }
  };
  router.post("/api/read-aloud", handleReadAloud);
  router.post("/api/voice/read-aloud", handleReadAloud);
  return { handle: router.handle };
}
