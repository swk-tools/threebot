import { useId, useRef, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Row } from "./SettingsParts";

/** Release channels supported by Threebot updates. Legacy `"preview"` normalizes to `"nightly"`. */
export type UpdateChannel = "stable" | "nightly";
export type UpdateChannelInput = UpdateChannel | "preview";

const OPTIONS: readonly { id: UpdateChannel; label: string }[] = [
  { id: "stable", label: "Stable" },
  { id: "nightly", label: "Nightly" },
];

/** Normalize a configured or API-provided release channel, mapping legacy `"preview"` to `"nightly"`. */
export function normalizeUpdateChannel(value: unknown, fallback: UpdateChannel = "stable"): UpdateChannel {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "nightly" || normalized === "preview") return "nightly";
  if (normalized === "stable") return "stable";
  return fallback;
}

/** True when a version string carries a prerelease suffix such as `0.2.0-nightly.20261210.1`. */
export function isNightlyBuild(version?: string | null): boolean {
  if (!version) return false;
  return /^v?\d+\.\d+\.\d+-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(version.trim());
}

/** Infer the release channel corresponding to an installed version string. */
export function channelForVersion(version?: string | null): UpdateChannel {
  return isNightlyBuild(version) ? "nightly" : "stable";
}

/** Channel-switch and rollback guidance shown below the Release channel selector. */
export function updateChannelDescription(channel: UpdateChannelInput, currentVersion?: string | null): string {
  const selected = normalizeUpdateChannel(channel, "stable");
  const onNightlyBuild = isNightlyBuild(currentVersion);
  if (selected === "nightly") {
    return onNightlyBuild
      ? "Daily prerelease builds from main. Switch back to Stable anytime, or run threebot rollback if a nightly build fails to start."
      : "Daily prerelease builds from main. Updating moves this install to the latest nightly; switch back to Stable or run threebot rollback anytime.";
  }
  return onNightlyBuild
    ? "You are running a nightly build. Check for updates to move back to the latest Stable release, or run threebot rollback to restore your previous version."
    : "Tested releases from main. Switch to Nightly anytime for daily builds; switching back or running threebot rollback restores your previous version.";
}

export interface NightlyBadgeProps {
  /** Currently running version; displays the badge whenever it is a nightly/prerelease build. */
  version?: string | null;
  /** Selected update channel; displays the badge whenever `"nightly"` (or legacy `"preview"`). */
  channel?: UpdateChannelInput | null;
  className?: string;
}

/** Compact pill badge shown when the user is on a nightly build or the Nightly update channel. */
export function NightlyBadge({ version, channel, className }: NightlyBadgeProps) {
  const active = isNightlyBuild(version) || normalizeUpdateChannel(channel, "stable") === "nightly";
  if (!active) return null;
  return (
    <span
      data-nightly-badge=""
      className={clsx(
        "inline-flex shrink-0 items-center rounded-full border border-merged/30 bg-merged/15 px-2 py-0.5 text-[11px] font-medium leading-[16px] text-merged",
        className,
      )}
    >
      Nightly
    </span>
  );
}

export interface UpdateChannelPickerProps {
  /** Active release channel (`"stable"`, `"nightly"`, or legacy `"preview"`). */
  value: UpdateChannelInput;
  /** Invoked when the user switches to the other channel. */
  onChange: (channel: UpdateChannel) => void | Promise<void>;
  /** Currently running Threebot version, used to detect nightly builds and tailor guidance. */
  currentVersion?: string | null;
  /** Disable interactions (for example, while an update is running). */
  disabled?: boolean;
  /** Marks the control as saving or checking the newly selected channel. */
  busy?: boolean;
  className?: string;
}

/**
 * Settings → Updates channel row: a Stable vs Nightly segmented control, a compact Nightly badge
 * whenever on a nightly build or channel, and clear channel-switch & rollback guidance.
 */
export function UpdateChannelPicker({
  value,
  onChange,
  currentVersion,
  disabled = false,
  busy = false,
  className,
}: UpdateChannelPickerProps) {
  const descId = useId();
  const buttons = useRef<Record<UpdateChannel, HTMLButtonElement | null>>({ stable: null, nightly: null });
  const selected = normalizeUpdateChannel(value, "stable");
  const isDisabled = disabled || busy;
  const description = updateChannelDescription(selected, currentVersion);

  const selectChannel = (next: UpdateChannel) => {
    if (isDisabled || next === selected) return;
    void onChange(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (isDisabled) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const delta = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
    const next = OPTIONS[(index + delta + OPTIONS.length) % OPTIONS.length];
    buttons.current[next.id]?.focus();
    selectChannel(next.id);
  };

  return (
    <Row
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>Release channel</span>
          <NightlyBadge version={currentVersion} channel={selected} />
        </span>
      }
      desc={<span id={descId}>{description}</span>}
    >
      <div
        role="radiogroup"
        aria-label="Release channel"
        aria-describedby={descId}
        aria-busy={busy || undefined}
        className={clsx(
          "update-channel-picker inline-flex shrink-0 items-center gap-0.5 rounded-full border border-line bg-pill-soft p-0.5",
          className,
        )}
      >
        {OPTIONS.map((option, index) => {
          const checked = selected === option.id;
          return (
            <button
              key={option.id}
              ref={(el) => { buttons.current[option.id] = el; }}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              disabled={isDisabled}
              data-channel={option.id}
              onClick={() => selectChannel(option.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={clsx(
                "inline-flex h-7 items-center justify-center rounded-full px-3 text-[13px] font-medium transition-colors disabled:cursor-default disabled:opacity-50",
                checked ? "bg-pill text-pill-fg shadow-xs" : "text-muted hover:text-fg",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </Row>
  );
}
