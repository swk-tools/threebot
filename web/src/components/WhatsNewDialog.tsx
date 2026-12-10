import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { Sparkles, X } from "lucide-react";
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
      className="whats-new-modal w-full max-w-[520px]"
      title={
        <span className="inline-flex items-center gap-2">
          <Sparkles size={15} aria-hidden="true" className="text-muted" />
          <span>What's new in v{versionLabel}</span>
        </span>
      }
    >
      <div data-whats-new-modal="" className="px-4 py-3.5">
        {!hasNotes && fallbackSummary && (
          <p className="mb-3 text-[13.5px] leading-5 text-muted">{fallbackSummary}</p>
        )}
        <ReleaseNotesView release={{ ...release, version: versionLabel }} />
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <Pill data-whats-new-close="" onClick={onClose}>
          Got it
        </Pill>
      </div>
    </Modal>
  );
}

// ---------- WhatsNewBadge ----------

export type WhatsNewBadgeProps = {
  version: string;
  onOpen: () => void;
  onDismiss: () => void;
  position?: "corner" | "inline";
  className?: string;
};

/**
 * Subtle dismissible corner badge alerting the user to release notes for a newly installed version.
 */
export function WhatsNewBadge({
  version,
  onOpen,
  onDismiss,
  position = "corner",
  className,
}: WhatsNewBadgeProps) {
  const clean = normalizeVersion(version) ?? version.replace(/^v/, "");
  return (
    <div
      role="region"
      aria-label={`What's new in v${clean}`}
      data-whats-new-badge=""
      data-version={clean}
      className={clsx(
        "whats-new-badge pop-in inline-flex items-center gap-1 rounded-full border border-line-strong bg-elevated py-1 pr-1 pl-2.5 text-[12.5px] text-fg shadow-[var(--shadow-pop)]",
        position === "corner" && "fixed right-4 bottom-4 z-40",
        className,
      )}
    >
      <button
        type="button"
        data-whats-new-open=""
        onClick={onOpen}
        className="inline-flex items-center gap-1.5 rounded-full py-0.5 pr-1 text-left transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <Sparkles size={13} aria-hidden="true" className="shrink-0 text-attention" />
        <span className="font-medium">What's new</span>
        <span className="rounded-full bg-pill-soft px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted">
          v{clean}
        </span>
      </button>
      <button
        type="button"
        data-whats-new-dismiss=""
        aria-label="Dismiss what's new"
        title="Dismiss"
        onClick={onDismiss}
        className="grid size-6 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

// ---------- WhatsNewDialog ----------

export type WhatsNewDialogProps = {
  /** Running application version (defaults to `release.version`). */
  runningVersion?: string;
  /** Release notes metadata for the running version. */
  release: ReleaseSummary | null | undefined;
  /** Optional fallback text if `release.notes` is empty. */
  fallbackSummary?: string;
  /** Badge layout: floating corner badge (default) or inline. */
  position?: "corner" | "inline";
  /** Whether to show the badge when no last-seen version is saved yet (default true). */
  showOnFirstRun?: boolean;
  /** Controlled modal visibility (lets Settings/Help reopen the changelog on demand). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Called whenever a version is marked seen (by opening or dismissing the badge). */
  onMarkSeen?: (version: string) => void;
  /** Optional storage override (defaults to `window.localStorage`). */
  storage?: StorageLike | null;
  storageKey?: string;
  className?: string;
};

/**
 * Tracks last-seen app version in `localStorage`, renders a subtle dismissible corner badge
 * when the running version is newer than last-seen, and opens the changelog modal on click.
 */
export function WhatsNewDialog({
  runningVersion,
  release,
  fallbackSummary,
  position = "corner",
  showOnFirstRun = true,
  open: controlledOpen,
  onOpenChange,
  onMarkSeen,
  storage,
  storageKey = WHATS_NEW_STORAGE_KEY,
  className,
}: WhatsNewDialogProps) {
  const resolvedStorage = storage === undefined ? defaultStorage() : storage;
  const effectiveVersion = useMemo(
    () => normalizeVersion(runningVersion ?? release?.version),
    [runningVersion, release?.version],
  );
  const [lastSeen, setLastSeen] = useState<string | null>(() => readLastSeenVersion(resolvedStorage, storageKey));
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);

  const modalOpen = controlledOpen ?? uncontrolledOpen;

  // Keep local state in sync if storageKey or storage changes.
  useEffect(() => {
    setLastSeen(readLastSeenVersion(resolvedStorage, storageKey));
  }, [resolvedStorage, storageKey]);

  // When first-run display is suppressed, seed localStorage silently so subsequent upgrades show.
  useEffect(() => {
    if (!showOnFirstRun && lastSeen === null && effectiveVersion && effectiveVersion !== "0.0.0") {
      writeLastSeenVersion(effectiveVersion, resolvedStorage, storageKey);
      setLastSeen(effectiveVersion);
    }
  }, [showOnFirstRun, lastSeen, effectiveVersion, resolvedStorage, storageKey]);

  if (!release || !effectiveVersion) return null;

  const markSeen = () => {
    writeLastSeenVersion(effectiveVersion, resolvedStorage, storageKey);
    setLastSeen(effectiveVersion);
    onMarkSeen?.(effectiveVersion);
  };

  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const handleOpenFromBadge = () => {
    markSeen();
    setOpen(true);
  };

  const handleDismiss = () => {
    markSeen();
  };

  const handleCloseModal = () => {
    if (isNewerVersion(effectiveVersion, lastSeen, { showOnFirstRun })) {
      markSeen();
    }
    setOpen(false);
  };

  const showBadge = !modalOpen && isNewerVersion(effectiveVersion, lastSeen, { showOnFirstRun });

  return (
    <>
      {showBadge && (
        <WhatsNewBadge
          version={effectiveVersion}
          position={position}
          onOpen={handleOpenFromBadge}
          onDismiss={handleDismiss}
          className={className}
        />
      )}
      {modalOpen && (
        <WhatsNewModal
          release={release}
          fallbackSummary={fallbackSummary}
          onClose={handleCloseModal}
        />
      )}
    </>
  );
}
