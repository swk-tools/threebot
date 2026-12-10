import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assertSafeTranscriptionTarget,
  buildTranscriptionFormData,
  classifyTranscriptionIp,
  createCustomTranscriptionConfig,
  createTranscriptionConfigRoutes,
  normalizeTranscriptionLanguages,
  validateTranscriptionBaseUrl,
} from "./transcription-config.mts";

function makeWav(seconds: number, rate = 16_000): Buffer {
  const data = Math.round(seconds * rate) * 2;
  const out = Buffer.alloc(44 + data);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + data, 4);
  out.write("WAVEfmt ", 8, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(data, 40);
  return out;
}

const wav = makeWav(0.5);

test("SSRF URL validation allows self-hosted loopback/LAN Whisper and HTTPS public APIs, while blocking metadata IPs", () => {
  // Self-hosted loopback and private LAN over HTTP are explicitly allowed.
  const local = validateTranscriptionBaseUrl("http://127.0.0.1:8000");
  assert.equal(local.endpointUrl, "http://127.0.0.1:8000/v1/audio/transcriptions");
  assert.equal(local.isLocalOrPrivate, true);

  const lan = validateTranscriptionBaseUrl("http://192.168.1.42:9000/v1/");
  assert.equal(lan.endpointUrl, "http://192.168.1.42:9000/v1/audio/transcriptions");
  assert.equal(lan.isLocalOrPrivate, true);

  const tailnet = validateTranscriptionBaseUrl("http://whisper.tail99a1.ts.net:8000/v1/audio/transcriptions");
  assert.equal(tailnet.endpointUrl, "http://whisper.tail99a1.ts.net:8000/v1/audio/transcriptions");

  // Public APIs work over HTTPS (e.g. Groq / OpenAI).
  const groq = validateTranscriptionBaseUrl("https://api.groq.com/openai/v1");
  assert.equal(groq.endpointUrl, "https://api.groq.com/openai/v1/audio/transcriptions");
  assert.equal(groq.isLocalOrPrivate, false);

  // Plain HTTP to public internet hosts is rejected.
  assert.throws(() => validateTranscriptionBaseUrl("http://api.groq.com/openai/v1"), /https:\/\//);

  // Cloud metadata IPs, link-local ranges, IPv4-mapped IPv6 metadata, and metadata hostnames are strictly blocked.
  const blockedUrls = [
    "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/v1",
    "http://169.254.170.2/v2/credentials",
    "http://2852039166/latest/meta-data",
    "http://0xa9fea9fe/latest/meta-data",
    "http://[::ffff:169.254.169.254]/v1",
    "http://[::ffff:0:169.254.169.254]/v1",
    "http://[64:ff9b::169.254.169.254]/v1",
    "http://[fe80::1]:8000/v1",
    "http://[fd00:ec2::254]/latest/meta-data",
    "http://100.100.100.200/latest/meta-data",
    "http://0.0.0.0:8000/v1",
    "http://metadata.google.internal/computeMetadata/v1",
    "file:///etc/passwd",
    "https://user:pass@api.groq.com/openai/v1",
    "https://api.groq.com/openai/v1?foo=bar",
  ];
  for (const bad of blockedUrls) {
    assert.throws(() => validateTranscriptionBaseUrl(bad), `expected ${bad} to be rejected`);
  }

  assert.equal(classifyTranscriptionIp("169.254.169.254"), "blocked");
  assert.equal(classifyTranscriptionIp("::ffff:169.254.169.254"), "blocked");
  assert.equal(classifyTranscriptionIp("fd00:ec2::254"), "blocked");
  assert.equal(classifyTranscriptionIp("100.100.100.200"), "blocked");
  assert.equal(classifyTranscriptionIp("127.0.0.1"), "local-or-private");
  assert.equal(classifyTranscriptionIp("192.168.1.50"), "local-or-private");
  assert.equal(classifyTranscriptionIp("100.88.10.2"), "local-or-private");
  assert.equal(classifyTranscriptionIp("93.184.216.34"), "public");
});

test("DNS rebinding to 169.254.169.254 or plain-HTTP resolution to public IP is blocked at request time", async () => {
  await assert.rejects(
    assertSafeTranscriptionTarget("https://rebind.example.com/v1", async () => [{ address: "169.254.169.254", family: 4 }]),
    /blocked/i,
  );
  await assert.rejects(
    assertSafeTranscriptionTarget("http://whisper.local:8000/v1", async () => [{ address: "93.184.216.34", family: 4 }]),
    /private LAN/i,
  );
  const ok = await assertSafeTranscriptionTarget("http://whisper.local:8000/v1", async () => [{ address: "192.168.1.99", family: 4 }]);
  assert.equal(ok.endpointUrl, "http://whisper.local:8000/v1/audio/transcriptions");
});

test("multi-language hints normalize mixed pt-BR/en and es/en and build OpenAI-compatible FormData", () => {
  const mixedPt = normalizeTranscriptionLanguages("pt-br, en");
  assert.deepEqual(mixedPt, { bcp47: ["pt-BR", "en"], iso: ["pt", "en"] });

  const mixedEs = normalizeTranscriptionLanguages(["es-MX", "en-US"]);
  assert.deepEqual(mixedEs, { bcp47: ["es-MX", "en-US"], iso: ["es", "en"] });

  const multiForm = buildTranscriptionFormData(wav, {
    model: "whisper-large-v3-turbo",
    languages: ["pt-BR", "en"],
  });
  assert.equal(multiForm.get("model"), "whisper-large-v3-turbo");
  assert.equal(multiForm.get("language"), null, "omits single-language lock so mixed speech code-switches");
  assert.deepEqual(multiForm.getAll("languages[]"), ["pt", "en"]);
  assert.match(String(multiForm.get("prompt")), /pt-BR, en/);

  const singleForm = buildTranscriptionFormData(wav, {
    model: "whisper-1",
    languages: ["es-ES"],
  });
  assert.equal(singleForm.get("language"), "es");
  assert.deepEqual(singleForm.getAll("languages[]"), []);
});

test("createCustomTranscriptionConfig encrypts optional API key, supports keyless local Whisper, and transcribes cleanly", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-custom-stt-"));
  try {
    const calls: { url: string; init: RequestInit }[] = [];
    const config = createCustomTranscriptionConfig({
      file: path.join(dir, "custom-transcription.json"),
      keyFile: path.join(dir, ".vault-key"),
      lookup: async (hostname) => {
        if (hostname === "api.groq.com") return [{ address: "104.18.0.1", family: 4 }];
        return [{ address: "127.0.0.1", family: 4 }];
      },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return Response.json({ text: "  Oi, let's ship o release hoje.  " });
      }) as typeof fetch,
    });

    // Self-hosted local Faster-Whisper works WITHOUT any API key.
    const localStatus = await config.update({
      enabled: true,
      baseUrl: "http://127.0.0.1:8000",
      model: "Systran/faster-whisper-medium",
      languages: ["pt-BR", "en"],
    });
    assert.equal(localStatus.enabled, true);
    assert.equal(localStatus.hasApiKey, false);
    assert.equal(localStatus.endpointUrl, "http://127.0.0.1:8000/v1/audio/transcriptions");
    assert.deepEqual(localStatus.languages, ["pt-BR", "en"]);

    const transcript = await config.transcribe(wav);
    assert.equal(transcript, "Oi, let's ship o release hoje.");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8000/v1/audio/transcriptions");
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, undefined);
    assert.equal(calls[0]!.init.redirect, "error");

    // Switching to Groq with an API key stores the key encrypted at rest and sends Bearer auth.
    const groqStatus = await config.update({
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "sk-groq-super-secret-999",
      model: "whisper-large-v3-turbo",
      languages: ["es", "en"],
    });
    assert.equal(groqStatus.hasApiKey, true);
    assert.doesNotMatch(JSON.stringify(groqStatus), /sk-groq/);
    assert.doesNotMatch(await readFile(path.join(dir, "custom-transcription.json"), "utf8"), /sk-groq/);

    await config.transcribe(wav);
    assert.equal(calls[1]!.url, "https://api.groq.com/openai/v1/audio/transcriptions");
    assert.equal((calls[1]!.init.headers as Record<string, string>).authorization, "Bearer sk-groq-super-secret-999");

    // Clearing the key works cleanly.
    const cleared = await config.update({ apiKey: "" });
    assert.equal(cleared.hasApiKey, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createTranscriptionConfigRoutes exposes GET/PUT with auth and origin guards", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-stt-routes-"));
  try {
    const config = createCustomTranscriptionConfig({
      file: path.join(dir, "custom-transcription.json"),
      keyFile: path.join(dir, ".vault-key"),
    });
    let isAuthed = true;
    let sameOrigin = true;
    const routes = createTranscriptionConfigRoutes({
      config,
      authed: () => isAuthed,
      checkOrigin: () => sameOrigin,
      requireJson: (req) => {
        if (req.headers["content-type"] !== "application/json") {
          throw Object.assign(new Error("content-type must be application/json"), { status: 415 });
        }
      },
      readBody: async (req) => (req as unknown as { body: unknown }).body,
      send: (res, status, body, headers = {}) => {
        Object.assign(res, { status, body, headers });
      },
    });

    async function call(method: string, body?: unknown) {
      const req = {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : {},
        body,
      } as unknown as IncomingMessage;
      const res = {} as ServerResponse & { status: number; body: any };
      assert.equal(await routes.handle(req, res, new URL("https://bot.tail.ts.net/api/voice/custom-transcription")), true);
      return res;
    }

    isAuthed = false;
    assert.equal((await call("GET")).status, 401);

    isAuthed = true;
    sameOrigin = false;
    assert.equal((await call("PUT", { baseUrl: "http://127.0.0.1:8000" })).status, 403);

    sameOrigin = true;
    const blocked = await call("PUT", { enabled: true, baseUrl: "http://169.254.169.254/latest/meta-data" });
    assert.equal(blocked.status, 400);

    const saved = await call("PUT", {
      enabled: true,
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "whisper-large-v3-turbo",
      languages: ["pt-BR", "en"],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.enabled, true);
    assert.equal(saved.body.endpointUrl, "http://127.0.0.1:8000/v1/audio/transcriptions");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
