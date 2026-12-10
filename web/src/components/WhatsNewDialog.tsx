import { Sparkles } from "lucide-react";
import { ReleaseNotesView, type ReleaseSummary } from "./ReleaseNotes";
import { Modal, Pill } from "./ui";

export const WHATS_NEW_STORAGE_KEY = "threebot:whats-new:last-seen-version";

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Normalizes a semver string (stripping any leading `v`), or returns null if invalid. */
export function normalizeVersion(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return match[4] ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}-${match[4]}` : `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`;
}

/**
 * Compares two semver strings (`> 0` when `a > b`, `0` when equal, `< 0` when `a < b`).
 * Returns `null` if either value is not a valid semver string.
 */
export function compareAppVersions(a: string, b: string): number | null {
  const ma = SEMVER_RE.exec(String(a).trim());
  const mb = SEMVER_RE.exec(String(b).trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  // A prerelease (e.g. 0.2.0-rc.1) precedes its matching stable release (0.2.0).
  if (!ma[4] || !mb[4]) return ma[4] ? -1 : mb[4] ? 1 : 0;
  return ma[4].localeCompare(mb[4], "en", { numeric: true });
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Reads the last-seen app version from localStorage safely. */
export function readLastSeenVersion(
  storage: StorageLike | null | undefined = defaultStorage(),
  key = WHATS_NEW_STORAGE_KEY,
): string | null {
  if (!storage) return null;
  try {
    return normalizeVersion(storage.getItem(key));
  } catch {
    return null;
  }
}

/** Persists the last-seen app version into localStorage safely. */
export function writeLastSeenVersion(
  version: string,
  storage: StorageLike | null | undefined = defaultStorage(),
  key = WHATS_NEW_STORAGE_KEY,
): boolean {
  const clean = normalizeVersion(version);
  if (!clean || !storage) return false;
  try {
    storage.setItem(key, clean);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when `runningVersion` is a valid non-zero version newer than `lastSeenVersion`.
 * When `lastSeenVersion` is absent (first run or upgrade from a version before tracking existed),
 * respects `showOnFirstRun` (defaults to `true`).
 */
export function isNewerVersion(
  runningVersion: string | null | undefined,
  lastSeenVersion: string | null | undefined,
  options?: { showOnFirstRun?: boolean },
): boolean {
  const running = normalizeVersion(runningVersion);
  if (!running || running === "0.0.0") return false;
  const seen = normalizeVersion(lastSeenVersion);
  if (!seen) return options?.showOnFirstRun !== false;
  const cmp = compareAppVersions(running, seen);
  return cmp !== null && cmp > 0;
}

// ---------- WhatsNewModal ----------

export type WhatsNewModalProps = {
  release: ReleaseSummary;
  /** Optional fallback copy displayed when `release.notes` is empty. */
  fallbackSummary?: string;
  onClose: () => void;
};

/**
 * Clean changelog modal summarizing a release's notes via Threebot's safe ReleaseNotesView.
 */
export function WhatsNewModal({ release, fallbackSummary, onClose }: WhatsNewModalProps) {
  const versionLabel = normalizeVersion(release.version) ?? release.version.replace(/^v/, "");
  const hasNotes = release.notes.trim().length > 0;

  return (
    <Modal
      onClose={onClose}
      className="whats-new-modal w-[min(560px,calc(100vw-32px))] max-w-[560px] overflow-y-hidden"
      title={
        <span className="inline-flex items-center gap-2">
          <Sparkles size={15} aria-hidden="true" className="shrink-0 text-attention" />
          <span>What's new in v{versionLabel}</span>
        </span>
      }
    >
      <div data-whats-new-modal="" className="dialog-body scroll-thin flex-auto px-5 py-4">
        {!hasNotes && fallbackSummary && (
          <p className="mb-3 text-[13.5px] leading-5 text-muted">{fallbackSummary}</p>
        )}
        <ReleaseNotesView release={{ ...release, version: versionLabel }} />
      </div>
      <div className="dialog-footer flex items-center justify-end gap-2 border-t border-line px-5 py-3">
        <Pill data-whats-new-close="" onClick={onClose}>
          Got it
        </Pill>
      </div>
    </Modal>
  );
}

// ---------- WhatsNewDialog ----------

export type WhatsNewDialogProps = {
  /** Release notes metadata for the running version. */
  release: ReleaseSummary | null | undefined;
  /** Optional fallback text if `release.notes` is empty. */
  fallbackSummary?: string;
  /** Opened on demand from the account menu (What's new) or Settings → Updates. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/**
 * The changelog modal, opened only on request. There is no floating badge: it covered the composer's
 * Send button on phones and appeared on fresh installs.
 */
export function WhatsNewDialog({ release, fallbackSummary, open, onOpenChange }: WhatsNewDialogProps) {
  if (!release || !open) return null;
  return <WhatsNewModal release={release} fallbackSummary={fallbackSummary} onClose={() => onOpenChange(false)} />;
}
