// Paired-browser device credentials for the My Browser Side Panel embed (Phase 2a):
// DNR-injected `X-Threebot-Device` header, never seen by page JS; only SHA-256 hashes
// are stored, mode 0600, in a file excluded from node-sync.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeTextAtomic } from "./memory.mts";

export const DEVICE_HEADER = "x-threebot-device";
export const DEVICE_ERROR_LOG_INTERVAL_MS = 60_000;
export const MAX_BROWSER_DEVICES = 32;

export interface BrowserDeviceRecord {
  id: string;
  label: string;
  extensionOrigin: string;
  secretHash: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt?: string;
}

export interface PublicBrowserDevice {
  id: string;
  label: string;
  extensionOrigin: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type DeviceVerifyStatus = "valid" | "invalid" | "absent";
export interface DeviceVerifyResult {
  status: DeviceVerifyStatus;
  device: BrowserDeviceRecord | null;
}

const CREDENTIAL_RE = /^tbd1\.([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const LAST_USED_UPDATE_MS = 60_000;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function publicDevice(record: BrowserDeviceRecord): PublicBrowserDevice {
  return {
    id: record.id,
    label: record.label,
    extensionOrigin: record.extensionOrigin,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
}

/**
 * Fail-closed path allowlist for requests authenticated ONLY via `X-Threebot-Device`.
 * Administrative, secret, vault, settings, machine/cluster, profile, update, executor,
 * OAuth, approval-rule, and untracked SSE routes require a real cookie session.
 */
export function isDeviceAllowedPath(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  // T3 chat/orchestration proxy (X-Threebot-Device is stripped by proxyT3 before forwarding).
  if (pathname.startsWith("/t3/")) return true;
  if (m === "GET" || m === "HEAD") {
    if (
      pathname === "/api/events"
      || pathname === "/api/browser-devices/self"
      || pathname === "/api/settings"
      || pathname === "/api/access"
      || pathname === "/api/machines"
      || pathname === "/api/mcp"
      || pathname === "/api/browser-bridge"
      || pathname === "/api/projects"
      || pathname === "/api/t3/models"
      || pathname === "/api/t3/providers"
    ) return true;
    // Read-only bot/room/theme/catalog/docs/draft/meta/usage/file/voice/read-aloud data used by the chat UI.
    if (/^\/api\/(bots|rooms|open-tasks|themes|catalog|docs|thread-meta|drafts|usage|routines|skills|files|snapshots|voice|read-aloud)(\/|$)/.test(pathname)) {
      return true;
    }
    return false;
  }
  // Interactive chat-only mutations allowed from inside the embedded Side Panel.
  if (
    pathname === "/api/voice/cloud/transcribe"
    || pathname === "/api/voice/custom-transcription/transcribe"
    || pathname === "/api/voice/read-aloud"
    || pathname === "/api/read-aloud"
    || pathname.startsWith("/api/read-aloud/")
    || pathname.startsWith("/api/drafts/")
    || pathname.startsWith("/api/thread-meta/")
    || /^\/api\/rooms\/[^/]+\/(messages|turns)(\/|$)/.test(pathname)
  ) return true;
  return false;
}

export function createBrowserDevices({
  file,
  log = (line: string) => console.warn(line),
}: {
  file: string;
  log?: (line: string) => void;
}) {
  let records: BrowserDeviceRecord[] = [];
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) {
        records = parsed.filter(
          (r): r is BrowserDeviceRecord =>
            typeof r === "object" && r !== null && typeof (r as BrowserDeviceRecord).id === "string"
            && typeof (r as BrowserDeviceRecord).secretHash === "string"
            && typeof (r as BrowserDeviceRecord).extensionOrigin === "string",
        );
      }
    } catch { records = []; }
  }

  let onRevoke: ((deviceId: string) => void) | null = null;
  let mutationChain: Promise<unknown> = Promise.resolve();
  let lastInvalidLogAt = 0;

  /** Serialize every read-modify-write so concurrent issue()/revoke() calls never clobber each other (ARGUS-09). */
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(fn, fn);
    mutationChain = run.catch(() => {});
    return run;
  }

  function noteInvalid() {
    const now = Date.now();
    if (now - lastInvalidLogAt < DEVICE_ERROR_LOG_INTERVAL_MS) return;
    lastInvalidLogAt = now;
    log("browser devices: invalid X-Threebot-Device header (treated as absent)");
  }

  /** Issue a credential. Serialized and persisted before updating memory so disk failure never leaks into CSP. */
  async function issue({ label, extensionOrigin }: { label: string; extensionOrigin: string }) {
    return serialized(async () => {
      const active = records.filter((r) => !r.revokedAt);
      if (active.length >= MAX_BROWSER_DEVICES) {
        throw Object.assign(new Error(`Too many paired browsers (max ${MAX_BROWSER_DEVICES})`), { status: 409 });
      }
      const secret = randomBytes(32).toString("base64url");
      const record: BrowserDeviceRecord = {
        id: randomBytes(8).toString("hex"),
        label,
        extensionOrigin,
        secretHash: sha256Hex(secret),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      const next = [...records, record];
      await writeTextAtomic(file, `${JSON.stringify(next, null, 2)}\n`, 0o600);
      records = next;
      return { device: publicDevice(record), credential: `tbd1.${record.id}.${secret}` };
    });
  }

  function verifyHeader(header: string | string[] | undefined): DeviceVerifyResult {
    const value = Array.isArray(header) ? header[0] : header;
    if (value === undefined || value === "") return { status: "absent", device: null };
    const match = CREDENTIAL_RE.exec(value);
    if (!match) { noteInvalid(); return { status: "invalid", device: null }; }
    const record = records.find((r) => r.id === match[1]);
    if (!record || record.revokedAt || !hashEqual(record.secretHash, sha256Hex(match[2]!))) {
      noteInvalid();
      return { status: "invalid", device: null };
    }
    const now = Date.now();
    if (!record.lastUsedAt || now - Date.parse(record.lastUsedAt) > LAST_USED_UPDATE_MS) {
      record.lastUsedAt = new Date(now).toISOString();
      // Best-effort only: a failed stamp write must not fail authentication.
      void serialized(() => writeTextAtomic(file, `${JSON.stringify(records, null, 2)}\n`, 0o600))
        .catch((error) => log(`browser devices: could not save lastUsedAt (${(error as Error).message})`));
    }
    return { status: "valid", device: record };
  }

  /** Revoke one device. Always cuts live connections in finally even if disk persistence fails (fail-closed). */
  async function revoke(deviceId: string): Promise<boolean> {
    return serialized(async () => {
      const record = records.find((r) => r.id === deviceId);
      if (!record || record.revokedAt) return false;
      record.revokedAt = new Date().toISOString();
      try {
        await writeTextAtomic(file, `${JSON.stringify(records, null, 2)}\n`, 0o600);
      } finally {
        onRevoke?.(deviceId);
      }
      return true;
    });
  }

  /** Revoke every active device. Always cuts live connections in finally even if disk persistence fails. */
  async function revokeAll(): Promise<number> {
    return serialized(async () => {
      const now = new Date().toISOString();
      const revokedIds: string[] = [];
      for (const record of records) {
        if (!record.revokedAt) {
          record.revokedAt = now;
          revokedIds.push(record.id);
        }
      }
      if (!revokedIds.length) return 0;
      try {
        await writeTextAtomic(file, `${JSON.stringify(records, null, 2)}\n`, 0o600);
      } finally {
        for (const id of revokedIds) onRevoke?.(id);
      }
      return revokedIds.length;
    });
  }

  return {
    file,
    issue,
    verifyHeader,
    revoke,
    revokeAll,
    setOnRevoke: (fn: (deviceId: string) => void) => { onRevoke = fn; },
    list: (): PublicBrowserDevice[] => records.filter((r) => !r.revokedAt).map(publicDevice),
    get: (deviceId: string) => records.find((r) => r.id === deviceId) ?? null,
    flush: async () => { await mutationChain; },
  };
}

export type BrowserDevices = ReturnType<typeof createBrowserDevices>;
