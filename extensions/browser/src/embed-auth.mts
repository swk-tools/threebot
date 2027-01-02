// Embed v3 pairing & session declarativeNetRequest manager for the Side Panel iframe.
// The X-Threebot-Device credential lives only in chrome.storage.local and in session DNR
// rules strictly anchored (`|origin/`) and initiator-scoped to the paired Threebot origin;
// it is NEVER sent to panel JS.
import type { EmbedPublicState } from "./types.mts";

const STORAGE_KEY = "embedAuth";
const PENDING_STORAGE_KEY = "embedAuthPending";
const DNR_HTTP_RULE_ID = 9001;
const DNR_WS_RULE_ID = 9002;
const PENDING_TTL_MS = 5 * 60_000;
const CREDENTIAL_RE = /^tbd1\.[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/;
const PAIR_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface StoredEmbedAuth {
  address: string;
  origin: string;
  deviceId: string;
  credential: string;
}

interface PendingPair {
  address: string;
  origin: string;
  nonce: string;
  code: string;
  expiresAt: number;
}

export function normalizeThreebotAddress(raw: string): { address: string; origin: string } | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const url = URL.parse(trimmed);
  if (!url) return null;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return { address: url.origin, origin: url.origin };
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomCrossCheckCode(): string {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => PAIR_CODE_ALPHABET[b % PAIR_CODE_ALPHABET.length]).join("");
}

function sessionArea(): chrome.storage.Area | undefined {
  return (globalThis as { chrome?: typeof chrome }).chrome?.storage?.session;
}

async function setSessionDnrRule(origin: string | null, credential: string | null): Promise<void> {
  const dnr = (globalThis as { chrome?: typeof chrome }).chrome?.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return;
  if (!origin || !credential) {
    await dnr.updateSessionRules({ removeRuleIds: [DNR_HTTP_RULE_ID, DNR_WS_RULE_ID] }).catch(() => {});
    return;
  }
  const parsed = URL.parse(origin);
  if (!parsed) return;
  const extId = (globalThis as { chrome?: typeof chrome }).chrome?.runtime?.id;
  const initiatorDomains = [parsed.hostname, ...(extId ? [extId] : [])];
  const wsOrigin = origin.replace(/^http/, "ws");
  await dnr.updateSessionRules({
    removeRuleIds: [DNR_HTTP_RULE_ID, DNR_WS_RULE_ID],
    addRules: [
      {
        id: DNR_HTTP_RULE_ID,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "X-Threebot-Device", operation: "set", value: credential }],
        },
        condition: {
          urlFilter: `|${origin}/`,
          resourceTypes: ["sub_frame", "xmlhttprequest", "other"],
          initiatorDomains,
        },
      },
      {
        id: DNR_WS_RULE_ID,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "X-Threebot-Device", operation: "set", value: credential }],
        },
        condition: {
          urlFilter: `|${wsOrigin}/`,
          resourceTypes: ["websocket"],
          initiatorDomains,
        },
      },
    ],
  });
}

function validPending(raw: unknown): PendingPair | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const p = raw as Partial<PendingPair>;
  if (
    typeof p.address === "string"
    && typeof p.origin === "string"
    && typeof p.nonce === "string"
    && typeof p.code === "string"
    && typeof p.expiresAt === "number"
    && Date.now() <= p.expiresAt
  ) {
    return p as PendingPair;
  }
  return null;
}

export function createEmbedAuth({
  onChange,
  onBridgeCode,
}: {
  onChange: () => void;
  onBridgeCode: (address: string, code: string) => Promise<void>;
}) {
  let stored: StoredEmbedAuth | null = null;
  let pending: PendingPair | null = null;

  const ready = Promise.all([
    chrome.storage.local.get(STORAGE_KEY).then((data) => {
      const raw = data[STORAGE_KEY] as Partial<StoredEmbedAuth> | undefined;
      if (raw && typeof raw.address === "string" && typeof raw.origin === "string" && typeof raw.deviceId === "string" && typeof raw.credential === "string") {
        stored = raw as StoredEmbedAuth;
      }
    }).catch(() => {}),
    (sessionArea()?.get(PENDING_STORAGE_KEY) ?? Promise.resolve({})).then((data) => {
      pending = validPending((data as Record<string, unknown>)[PENDING_STORAGE_KEY]);
    }).catch(() => {}),
  ]).then(() => {});

  async function savePending(next: PendingPair | null): Promise<void> {
    pending = next;
    const area = sessionArea();
    if (!area) return;
    if (next) await area.set({ [PENDING_STORAGE_KEY]: next }).catch(() => {});
    else await area.remove(PENDING_STORAGE_KEY).catch(() => {});
  }

  async function ensureDnrRule(): Promise<void> {
    await ready;
    await setSessionDnrRule(stored?.origin ?? null, stored?.credential ?? null);
  }

  async function publicState(): Promise<EmbedPublicState | null> {
    await ready;
    if (pending && Date.now() > pending.expiresAt) await savePending(null);
    if (stored) {
      return { address: stored.address, origin: stored.origin, paired: true, pendingCode: null };
    }
    if (pending) {
      return { address: pending.address, origin: pending.origin, paired: false, pendingCode: pending.code };
    }
    return null;
  }

  async function startPair(rawAddress: string): Promise<{ ok: true; url: string; code: string } | { ok: false; error: "address" }> {
    await ready;
    const normalized = normalizeThreebotAddress(rawAddress);
    if (!normalized) return { ok: false, error: "address" };
    const nonce = randomHex(16);
    const code = randomCrossCheckCode();
    await savePending({
      address: normalized.address,
      origin: normalized.origin,
      nonce,
      code,
      expiresAt: Date.now() + PENDING_TTL_MS,
    });
    const extId = chrome.runtime.id;
    const url = `${normalized.origin}/?pair-browser=1#ext=${encodeURIComponent(extId)}&n=${encodeURIComponent(nonce)}&c=${encodeURIComponent(code)}`;
    onChange();
    return { ok: true, url, code };
  }

  async function applyCredential(
    origin: string,
    address: string,
    deviceId: string,
    credential: string,
    bridgeCode?: string,
  ): Promise<void> {
    stored = { address, origin, deviceId, credential };
    await savePending(null);
    await chrome.storage.local.set({ [STORAGE_KEY]: stored });
    await setSessionDnrRule(origin, credential);
    onChange();
    if (bridgeCode) {
      await onBridgeCode(address, bridgeCode).catch(() => {});
    }
  }

  async function handleExternalMessage(
    raw: unknown,
    sender: { origin?: string; url?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    await ready;
    if (!raw || typeof raw !== "object") return { ok: false, error: "invalid_message" };
    const msg = raw as Record<string, unknown>;
    if (msg.type !== "threebot:device-credential" || msg.v !== 1) return { ok: false, error: "unknown_type" };
    if (!pending || Date.now() > pending.expiresAt) {
      await savePending(null);
      return { ok: false, error: "no_pending_pair" };
    }
    const senderOrigin = sender.origin ?? (sender.url ? URL.parse(sender.url)?.origin ?? "" : "");
    if (senderOrigin !== pending.origin) return { ok: false, error: "bad_sender" };
    if (typeof msg.nonce !== "string" || msg.nonce !== pending.nonce) return { ok: false, error: "bad_nonce" };
    if (typeof msg.deviceId !== "string" || !/^[0-9a-f]{16}$/.test(msg.deviceId)) return { ok: false, error: "bad_device_id" };
    if (typeof msg.credential !== "string" || !CREDENTIAL_RE.test(msg.credential) || !msg.credential.startsWith(`tbd1.${msg.deviceId}.`)) {
      return { ok: false, error: "bad_credential" };
    }
    const bridgeCode = typeof msg.bridgeCode === "string" && msg.bridgeCode.trim() ? msg.bridgeCode.trim() : undefined;
    await applyCredential(pending.origin, pending.address, msg.deviceId, msg.credential, bridgeCode);
    return { ok: true };
  }

  async function redeemManualToken(rawToken: string): Promise<{ ok: boolean; error?: string }> {
    await ready;
    if (!pending || Date.now() > pending.expiresAt) {
      await savePending(null);
      return { ok: false, error: "no_pending_pair" };
    }
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith("tbpair1.")) return { ok: false, error: "bad_token" };
    let decoded: unknown;
    try {
      const b64 = trimmed.slice("tbpair1.".length).replace(/-/g, "+").replace(/_/g, "/");
      decoded = JSON.parse(atob(b64));
    } catch {
      return { ok: false, error: "bad_token" };
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return { ok: false, error: "bad_token" };
    const parsed = decoded as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.nonce !== pending.nonce) return { ok: false, error: "bad_nonce" };
    if (typeof parsed.deviceId !== "string" || !/^[0-9a-f]{16}$/.test(parsed.deviceId)) return { ok: false, error: "bad_device_id" };
    if (typeof parsed.credential !== "string" || !CREDENTIAL_RE.test(parsed.credential) || !parsed.credential.startsWith(`tbd1.${parsed.deviceId}.`)) {
      return { ok: false, error: "bad_credential" };
    }
    const bridgeCode = typeof parsed.bridgeCode === "string" && parsed.bridgeCode.trim() ? parsed.bridgeCode.trim() : undefined;
    await applyCredential(pending.origin, pending.address, parsed.deviceId, parsed.credential, bridgeCode);
    return { ok: true };
  }

  async function clear(): Promise<void> {
    await ready;
    stored = null;
    await savePending(null);
    await chrome.storage.local.remove(STORAGE_KEY).catch(() => {});
    await setSessionDnrRule(null, null);
    onChange();
  }

  return {
    ready,
    ensureDnrRule,
    publicState,
    startPair,
    handleExternalMessage,
    redeemManualToken,
    clear,
  };
}
