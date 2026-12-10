import { useState, type CSSProperties } from "react";
import clsx from "clsx";
import { FileText, Image as ImageIcon, RotateCcw } from "lucide-react";
import type { UploadQueueStatus } from "../lib/uploadQueue";

export type FannedThumbnailItem = {
  id: string;
  name: string;
  mimeType?: string;
  previewUrl?: string | null;
  progress?: number;
  status?: UploadQueueStatus;
};

export type FannedThumbnailsProps = {
  items: readonly FannedThumbnailItem[];
  /** Maximum cards fanned in the stack before showing the `+N` overflow badge (1-4, default 3). */
  maxVisible?: number;
  size?: "sm" | "md";
  onSelect?: (item: FannedThumbnailItem, index: number) => void;
  /** Optional manual Retry callback rendered when one or more items failed to upload. */
  onRetry?: () => void;
  className?: string;
};

function isSafePreviewUrl(url?: string | null): url is string {
  if (!url) return false;
  return /^(?:blob:|data:image\/|https?:\/\/|\/)/i.test(url.trim());
}

function fileExtensionBadge(name: string, mimeType?: string): string {
  const match = /\.([a-z0-9]{1,5})$/i.exec(name.trim());
  if (match) return match[1]!.toUpperCase();
  if (mimeType?.startsWith("image/")) return "IMG";
  if (mimeType === "application/pdf") return "PDF";
  return "FILE";
}

function fanTransforms(count: number, stepPx: number): Array<{ rotate: number; translateX: number; translateY: number; zIndex: number }> {
  if (count <= 1) {
    return [{ rotate: 0, translateX: 0, translateY: 0, zIndex: 1 }];
  }
  const mid = (count - 1) / 2;
  const maxAngle = count === 2 ? 6 : count === 3 ? 8 : 10;
  return Array.from({ length: count }, (_, index) => {
    const offset = index - mid;
    const normalized = mid === 0 ? 0 : offset / mid;
    return {
      rotate: Number((normalized * maxAngle).toFixed(2)),
      translateX: Math.round(offset * stepPx),
      translateY: Math.round(Math.abs(offset) * 2),
      zIndex: index + 1,
    };
  });
}

/**
 * Compact fanned stack preview for 1-4+ shared images and files, with a `+N` overflow badge,
 * optional live upload progress bar, and manual Retry trigger on failure.
 */
export function FannedThumbnails({
  items,
  maxVisible = 3,
  size = "md",
  onSelect,
  onRetry,
  className,
}: FannedThumbnailsProps) {
  const [broken, setBroken] = useState<Record<string, true>>({});

  if (items.length === 0) return null;

  const limit = Math.max(1, Math.min(4, Math.floor(maxVisible)));
  const visible = items.slice(0, limit);
  const overflow = Math.max(0, items.length - visible.length);

  const cardSize = size === "sm" ? 44 : 56;
  const stepPx = size === "sm" ? 16 : 20;
  const stackWidth = cardSize + (visible.length - 1) * stepPx + 12;
  const stackHeight = cardSize + 10;
  const transforms = fanTransforms(visible.length, stepPx);

  const uploadingItems = items.filter((item) => item.status === "uploading" || item.status === "queued");
  const failedCount = items.filter((item) => item.status === "failed").length;
  const aggregateProgress =
    uploadingItems.length > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              items.reduce((sum, item) => sum + (item.status === "completed" ? 100 : item.progress ?? 0), 0) /
                items.length,
            ),
          ),
        )
      : null;

  const label = items.length === 1 ? `1 shared item: ${items[0]!.name}` : `${items.length} shared items`;

  return (
    <div
      data-fanned-thumbnails
      aria-label={label}
      className={clsx("inline-flex items-center gap-3", className)}
    >
      <div
        className="relative shrink-0 select-none"
        style={{ width: stackWidth, height: stackHeight }}
      >
        {visible.map((item, index) => {
          const layout = transforms[index]!;
          const showImage = isSafePreviewUrl(item.previewUrl) && !broken[item.id];
          const isImage = item.mimeType?.startsWith("image/") ?? false;
          const cardStyle: CSSProperties = {
            width: cardSize,
            height: cardSize,
            zIndex: layout.zIndex,
            left: "50%",
            top: "50%",
            transform: `translate(-50%, -50%) translate(${layout.translateX}px, ${layout.translateY}px) rotate(${layout.rotate}deg)`,
          };

          const content = showImage ? (
            <img
              src={item.previewUrl!}
              alt={item.name}
              onError={() => setBroken((prev) => ({ ...prev, [item.id]: true }))}
              className="size-full object-cover"
            />
          ) : (
            <span className="flex size-full flex-col items-center justify-center gap-0.5 bg-card px-1 text-muted">
              {isImage ? <ImageIcon size={size === "sm" ? 15 : 18} aria-hidden="true" /> : <FileText size={size === "sm" ? 15 : 18} aria-hidden="true" />}
              <span className="max-w-full truncate text-[9px] font-semibold tracking-wide text-fg/80">
                {fileExtensionBadge(item.name, item.mimeType)}
              </span>
            </span>
          );

          const cardClass = clsx(
            "absolute overflow-hidden rounded-xl border border-line-strong bg-elevated shadow-[var(--shadow-pop)] transition-transform motion-reduce:transition-none",
            item.status === "uploading" && "opacity-80",
            item.status === "failed" && "border-danger",
            onSelect && "cursor-pointer focus-visible:outline-2 focus-visible:outline-accent",
          );

          if (onSelect) {
            return (
              <button
                key={item.id}
                type="button"
                data-fanned-card
                aria-label={item.name}
                title={item.name}
                style={cardStyle}
                onClick={() => onSelect(item, index)}
                className={cardClass}
              >
                {content}
              </button>
            );
          }

          return (
            <div
              key={item.id}
              data-fanned-card
              title={item.name}
              style={cardStyle}
              className={cardClass}
            >
              {content}
            </div>
          );
        })}

        {overflow > 0 && (
          <span
            data-overflow-badge
            aria-label={`${overflow} more files`}
            style={{ zIndex: visible.length + 2 }}
            className="absolute -right-1 -bottom-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-line bg-pill px-1.5 text-[11px] font-semibold text-pill-fg shadow-[var(--shadow-pop)]"
          >
            +{overflow}
          </span>
        )}
      </div>

      {(aggregateProgress !== null || failedCount > 0) && (
        <div className="flex min-w-0 flex-col gap-1">
          {aggregateProgress !== null && (
            <div className="flex items-center gap-2">
              <div
                role="progressbar"
                aria-label="Upload progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={aggregateProgress}
                className="h-1.5 w-20 overflow-hidden rounded-full bg-card"
              >
                <div
                  className="h-full rounded-full bg-pill transition-[width] motion-reduce:transition-none"
                  style={{ width: `${aggregateProgress}%` }}
                />
              </div>
              <span className="text-[11.5px] font-medium tabular-nums text-muted">{aggregateProgress}%</span>
            </div>
          )}
          {failedCount > 0 && (
            <div className="flex items-center gap-1.5 text-[12px] text-danger">
              <span>{failedCount === 1 ? "Upload failed" : `${failedCount} uploads failed`}</span>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex h-6 items-center gap-1 rounded-full bg-pill-soft px-2 text-[11.5px] font-medium text-fg hover:bg-active focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
