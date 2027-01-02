// Voice transcription routes + live dictation WebSocket upgrade:
//   GET/PUT /api/voice/cloud
//   POST    /api/voice/cloud/transcribe
//   GET/PUT /api/voice/custom-transcription
//   POST    /api/voice/custom-transcription/transcribe
//   WS      /api/voice/cloud/live
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import {
  createCloudTranscription,
  LIVE_CONNECT_MS,
  MAX_AUDIO_BYTES,
  MAX_LIVE_FRAME_BYTES,
  relayLiveDictation,
} from "../cloud-transcription.mts";
import {
  createCustomTranscriptionConfig,
  createTranscriptionConfigRoutes,
} from "../transcription-config.mts";
import { createRouter, type HttpError, type SendFn } from "./router.mts";

const MAX_WS_PAYLOAD = 32 * 1024 * 1024;

export function createVoiceRoutes({
  vaultKeyFile,
  authed,
  checkOrigin,
  send,
  readBody,
  readRaw,
  requireJson,
}: {
  vaultKeyFile: string;
  authed: (req: IncomingMessage) => Promise<boolean>;
  checkOrigin: (req: IncomingMessage) => boolean;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  readRaw: (req: IncomingMessage, limit: number) => Promise<Buffer>;
  requireJson: (req: IncomingMessage) => void;
}) {
  // Settings → Voice → Cloud transcription: API key encrypted beside the Vault key, never in the browser.
  const cloudTranscription = createCloudTranscription({
    file: path.join(path.dirname(vaultKeyFile), "transcription.json"),
    keyFile: vaultKeyFile,
  });

  // Custom OpenAI-compatible transcription endpoint (Groq Whisper, Faster-Whisper, whisper.cpp, etc.).
  const customTranscription = createCustomTranscriptionConfig({
    file: path.join(path.dirname(vaultKeyFile), "custom-transcription.json"),
    keyFile: vaultKeyFile,
  });

  const customTranscriptionRoutes = createTranscriptionConfigRoutes({
    config: customTranscription,
    send,
    readBody,
    requireJson,
    authed,
    checkOrigin,
  });

  const router = createRouter();

  router.get("/api/voice/cloud", async ({ res }) => {
    return send(res, 200, await cloudTranscription.status(), { "cache-control": "no-store" });
  });

  router.put("/api/voice/cloud", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await cloudTranscription.update(await readBody(req, 4096)), { "cache-control": "no-store" });
  });

  router.post("/api/voice/cloud/transcribe", async ({ req, res, url }) => {
    // A non-form content type means a cross-site page can't send this without a CORS preflight.
    if (!/^audio\/wav\b/i.test(String(req.headers["content-type"] ?? ""))) {
      throw Object.assign(new Error("content-type must be audio/wav"), { status: 415 });
    }
    const text = await cloudTranscription.transcribe(await readRaw(req, MAX_AUDIO_BYTES), url.searchParams.get("lang") ?? "");
    return send(res, 200, { text }, { "cache-control": "no-store" });
  });

  router.post("/api/voice/custom-transcription/transcribe", async ({ req, res, url }) => {
    if (!/^audio\/wav\b/i.test(String(req.headers["content-type"] ?? ""))) {
      throw Object.assign(new Error("content-type must be audio/wav"), { status: 415 });
    }
    const langParam = url.searchParams.get("lang") ?? url.searchParams.get("languages");
    const text = await customTranscription.transcribe(
      await readRaw(req, MAX_AUDIO_BYTES),
      langParam !== null ? langParam : undefined,
    );
    return send(res, 200, { text }, { "cache-control": "no-store" });
  });

  const liveWss = new WebSocketServer({ noServer: true, maxPayload: MAX_LIVE_FRAME_BYTES, perMessageDeflate: false });

  /** Dictation streamed to OpenAI: the browser talks to us, we talk to OpenAI with the saved key. */
  async function liveDictationUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    if (!(await authed(req).catch(() => false))) {
      if (!socket.destroyed) socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    if (socket.destroyed) return;
    let target: { key: string; model: string };
    try {
      target = await cloudTranscription.liveTarget();
    } catch (error) {
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${(error as HttpError).status ?? 500} Live dictation unavailable\r\nConnection: close\r\n\r\n`);
      return;
    }
    if (socket.destroyed) return;
    liveWss.handleUpgrade(req, socket, head, (client) => {
      const upstream = new WebSocket("wss://api.openai.com/v1/realtime?intent=transcription", {
        headers: { authorization: `Bearer ${target.key}` },
        handshakeTimeout: LIVE_CONNECT_MS,
        maxPayload: MAX_WS_PAYLOAD,
      });
      relayLiveDictation(client, upstream, { model: target.model, lang: url.searchParams.get("lang") ?? "" });
    });
  }

  return {
    cloudTranscription,
    customTranscription,
    liveDictationUpgrade,
    async handle(req: IncomingMessage, res: Parameters<typeof router.handle>[1], url: URL): Promise<boolean> {
      if (await customTranscriptionRoutes.handle(req, res, url)) return true;
      return router.handle(req, res, url);
    },
  };
}
