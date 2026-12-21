// Zero-PII client-side "Share usage card" data extractor, 1200x675 Canvas 2D renderer,
// and clipboard/PNG download helpers for Settings -> Usage.
//
// Privacy guarantee: only aggregate lab-level token totals, turns, prompt cache hit rate,
// and daily stacked activity across the selected 7d/30d window are extracted or drawn.
// Bot names, project names, usernames, hostnames, model names/IDs, USD spend, prompts,
// and install IDs are never read into `UsageShareCardData` or rendered on the canvas.

import {
  formatTokens,
  USAGE_LABS,
  type UsageDashboardResponse,
  type UsageSlice,
} from "./usageApi";

export const USAGE_SHARE_CARD_WIDTH = 1200;
export const USAGE_SHARE_CARD_HEIGHT = 675;
export const USAGE_SHARE_CARD_WATERMARK = "Self-hosted on Threebot · threebot.dev/stats";
export const USAGE_SHARE_CARD_LICENSE = "MIT open-source";

export type UsageShareCardLabId =
  | "anthropic"
  | "openai"
  | "google"
  | "zai"
  | "deepseek"
  | "xai"
  | "other";

export type UsageShareCardLab = {
  readonly id: UsageShareCardLabId;
  readonly label: string;
  readonly color: string;
  readonly tokens: number;
  readonly sharePercent: number;
  readonly dailyTokens: readonly number[];
};

export type UsageShareCardData = {
  readonly days: 7 | 30;
  readonly dayLabels: readonly string[];
  readonly dateRangeLabel: string;
  readonly totalTokens: number;
  readonly totalTokensLabel: string;
  readonly totalTurns: number;
  readonly cacheHitRatePercent: number | null;
  readonly labs: readonly UsageShareCardLab[];
  readonly dailyTotalTokens: readonly number[];
};

export type UsageShareCardErrorReason = "unsupported" | "denied" | "render" | "failed";

export class UsageShareCardError extends Error {
  readonly reason: UsageShareCardErrorReason;

  constructor(message: string, reason: UsageShareCardErrorReason) {
    super(message);
    this.name = "UsageShareCardError";
    this.reason = reason;
  }
}

type CanonicalLabMeta = {
  readonly id: UsageShareCardLabId;
  readonly label: string;
  readonly color: string;
};

/**
 * Strictly allowlisted AI lab labels and colors matching `USAGE_LABS` (`usageApi.ts`)
 * and `threebot.dev/stats`. Arbitrary slice labels are never copied into the card payload.
 */
const CANONICAL_SHARE_LABS: Readonly<Record<UsageShareCardLabId, CanonicalLabMeta>> = {
  anthropic: {
    id: "anthropic",
    label: USAGE_LABS.anthropic.name,
    color: USAGE_LABS.anthropic.color,
  },
  openai: {
    id: "openai",
    label: USAGE_LABS.openai.name,
    color: USAGE_LABS.openai.color,
  },
  google: {
    id: "google",
    label: USAGE_LABS.google.name,
    color: USAGE_LABS.google.color,
  },
  zai: {
    id: "zai",
    label: "Z.ai (GLM)",
    color: "#ecd36e",
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    color: "#52cdd2",
  },
  xai: {
    id: "xai",
    label: USAGE_LABS.xai.name,
    color: USAGE_LABS.xai.color,
  },
  other: {
    id: "other",
    label: USAGE_LABS.other.name,
    color: USAGE_LABS.other.color,
  },
};

const SHORT_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function nonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeShareLabId(rawId: unknown): UsageShareCardLabId {
  if (typeof rawId !== "string") return "other";
  const id = rawId.trim().toLowerCase();
  if (id === "anthropic" || id === "claude") return "anthropic";
  if (id === "openai" || id === "codex") return "openai";
  if (id === "google" || id === "gemini") return "google";
  if (id === "zai" || id === "z.ai" || id === "z-ai" || id === "glm" || id === "z.ai (glm)") return "zai";
  if (id === "deepseek") return "deepseek";
  if (id === "xai" || id === "x-ai" || id === "grok") return "xai";
  return "other";
}

function formatCalendarDay(ymd: unknown): string {
  if (typeof ymd !== "string") return "";
  const match = ISO_DAY_RE.exec(ymd.trim());
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${SHORT_MONTHS[month - 1]} ${day}`;
}

/**
 * Compute lab share percentages to 1 decimal place using largest-remainder allocation
 * so the returned values always sum cleanly to 100.0%.
 */
function allocateSharePercents(items: readonly { id: UsageShareCardLabId; tokens: number }[]): Map<UsageShareCardLabId, number> {
  const result = new Map<UsageShareCardLabId, number>();
  const total = items.reduce((sum, item) => sum + item.tokens, 0);
  if (total <= 0) {
    for (const item of items) result.set(item.id, 0);
    return result;
  }

  const parts = items.map((item, index) => {
    const exact = (item.tokens * 1000) / total;
    const tenths = Math.floor(exact);
    return {
      id: item.id,
      index,
      tenths,
      remainder: exact - tenths,
    };
  });

  let remaining = 1000 - parts.reduce((sum, part) => sum + part.tenths, 0);
  const byRemainder = [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const part of byRemainder) {
    if (remaining <= 0) break;
    if (part.remainder > 0) {
      part.tenths += 1;
      remaining -= 1;
    }
  }

  for (const part of parts) {
    result.set(part.id, part.tenths / 10);
  }
  return result;
}

/** Format a share percentage cleanly (`62%`, `33.4%`, or `<0.1%` for tiny non-zero shares). */
export function formatShareCardPercent(percent: number, tokens = 1): string {
  if (!Number.isFinite(percent) || percent <= 0) {
    return tokens > 0 ? "<0.1%" : "0%";
  }
  if (Number.isInteger(percent)) return `${percent}%`;
  return `${percent.toFixed(1)}%`;
}

/** Format a prompt cache hit rate percentage (0..100) from cached reads and total input tokens. */
export function computePromptCacheHitRate(cachedTokens: number, inputTokens: number): number | null {
  const safeInput = nonNeg(inputTokens);
  if (safeInput <= 0) return null;
  const safeCached = nonNeg(cachedTokens);
  return Math.min(100, Math.max(0, Math.round((safeCached / safeInput) * 100)));
}

/**
 * Extract a strictly zero-PII `UsageShareCardData` snapshot from a `UsageDashboardResponse`.
 *
 * Always aggregates across all labs (`data.views?.all ?? data.view`) using ONLY `groups.lab`,
 * never reading bot names, model IDs, provider account names, or USD spend.
 * Returns `null` when there is no non-zero lab token usage in the selected timeframe.
 */
export function extractUsageShareCardData(
  data: UsageDashboardResponse | null | undefined,
  days: 7 | 30,
): UsageShareCardData | null {
  if (!data) return null;
  const allView = data.views?.all ?? data.view;
  if (!allView) return null;

  const labSlices: readonly UsageSlice[] = allView.groups?.lab?.slices ?? [];
  if (labSlices.length === 0) return null;

  const rawDays = Array.isArray(allView.days) ? allView.days : [];
  const dayCount = rawDays.length;
  const dayLabels = rawDays.map((day) => formatCalendarDay(day));

  // Fold slices strictly through the canonical lab allowlist so arbitrary labels can never leak.
  const buckets = new Map<UsageShareCardLabId, { tokens: number; dailyTokens: number[] }>();
  for (const slice of labSlices) {
    const tokens = nonNeg(slice.tokens);
    if (tokens <= 0) continue;
    const labId = normalizeShareLabId(slice.id);
    let bucket = buckets.get(labId);
    if (!bucket) {
      bucket = { tokens: 0, dailyTokens: Array.from({ length: dayCount }, () => 0) };
      buckets.set(labId, bucket);
    }
    bucket.tokens += tokens;
    const sliceDaily = Array.isArray(slice.dailyTokens) ? slice.dailyTokens : [];
    for (let i = 0; i < dayCount; i++) {
      bucket.dailyTokens[i]! += nonNeg(sliceDaily[i]);
    }
  }

  if (buckets.size === 0) return null;

  const orderedEntries = [...buckets.entries()].sort(([aId, a], [bId, b]) => {
    if (aId === "other" && bId !== "other") return 1;
    if (bId === "other" && aId !== "other") return -1;
    return b.tokens - a.tokens;
  });

  const totalTokens = orderedEntries.reduce((sum, [, entry]) => sum + entry.tokens, 0);
  if (totalTokens <= 0) return null;

  const shares = allocateSharePercents(
    orderedEntries.map(([id, entry]) => ({ id, tokens: entry.tokens })),
  );

  const labs: UsageShareCardLab[] = orderedEntries.map(([id, entry]) => {
    const meta = CANONICAL_SHARE_LABS[id];
    return {
      id,
      label: meta.label,
      color: meta.color,
      tokens: entry.tokens,
      sharePercent: shares.get(id) ?? 0,
      dailyTokens: entry.dailyTokens,
    };
  });

  const dailyTotalTokens = Array.from({ length: dayCount }, (_, dayIndex) =>
    labs.reduce((sum, lab) => sum + (lab.dailyTokens[dayIndex] ?? 0), 0),
  );

  const firstDayLabel = dayLabels.find((label) => label.length > 0) ?? "";
  const lastDayLabel = [...dayLabels].reverse().find((label) => label.length > 0) ?? "";
  const dateRangeLabel = firstDayLabel && lastDayLabel && firstDayLabel !== lastDayLabel
    ? `${firstDayLabel} – ${lastDayLabel}`
    : firstDayLabel;

  const totalTurns = Math.round(nonNeg(allView.turns));
  const cacheHitRatePercent = computePromptCacheHitRate(allView.cachedTokens, allView.inputTokens);

  return {
    days,
    dayLabels,
    dateRangeLabel,
    totalTokens,
    totalTokensLabel: formatTokens(totalTokens),
    totalTurns,
    cacheHitRatePercent,
    labs,
    dailyTotalTokens,
  };
}

// ---------- Pure Canvas 2D 1200x675 Card Renderer (Zero External Assets) ----------

const FONT_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const FONT_MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';

const STARFIELD: readonly (readonly [number, number, number, number])[] = [
  [148, 72, 1.2, 0.35],
  [490, 56, 1.0, 0.25],
  [688, 128, 1.5, 0.3],
  [980, 86, 1.2, 0.35],
  [1112, 168, 1.0, 0.25],
  [84, 240, 1.0, 0.2],
  [1048, 344, 1.4, 0.28],
  [1140, 492, 1.1, 0.22],
  [264, 622, 1.0, 0.22],
  [816, 614, 1.2, 0.24],
];

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function drawThreebotMark(ctx: CanvasRenderingContext2D, cx: number, cy: number, radius: number): void {
  // Soft violet halo
  ctx.save();
  const halo = ctx.createRadialGradient(cx, cy, radius * 0.2, cx, cy, radius * 1.9);
  halo.addColorStop(0, "rgba(169, 126, 254, 0.42)");
  halo.addColorStop(1, "rgba(169, 126, 254, 0)");
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 1.9, 0, Math.PI * 2);
  ctx.fill();

  // Sphere gradient body
  const orb = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
  orb.addColorStop(0, "#c8a8ff");
  orb.addColorStop(0.5, "#A97EFE");
  orb.addColorStop(1, "#5c3fd6");
  ctx.fillStyle = orb;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();

  // Signature two white vertical pill eyes
  ctx.fillStyle = "#ffffff";
  const eyeW = radius * 0.2;
  const eyeH = radius * 0.54;
  const eyeOffset = radius * 0.26;
  const eyeY = cy - eyeH * 0.54;
  roundedRectPath(ctx, cx - eyeOffset - eyeW / 2, eyeY, eyeW, eyeH, eyeW / 2);
  ctx.fill();
  roundedRectPath(ctx, cx + eyeOffset - eyeW / 2, eyeY, eyeW, eyeH, eyeW / 2);
  ctx.fill();
  ctx.restore();
}

function measureTextWidth(ctx: CanvasRenderingContext2D, text: string, fallbackPxPerChar: number): number {
  const measured = ctx.measureText?.(text)?.width;
  if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) return measured;
  return text.length * fallbackPxPerChar;
}

function selectDayTickIndices(dayCount: number): number[] {
  if (dayCount <= 0) return [];
  if (dayCount <= 7) return Array.from({ length: dayCount }, (_, i) => i);
  const targetTicks = 6;
  const step = (dayCount - 1) / (targetTicks - 1);
  const indices = new Set<number>([0, dayCount - 1]);
  for (let i = 1; i < targetTicks - 1; i++) {
    indices.add(Math.round(i * step));
  }
  return [...indices].sort((a, b) => a - b);
}

/**
 * Draw the 1200×675 zero-PII usage summary card onto a Canvas 2D context.
 * Uses only local vector primitives and system font stacks so the canvas never taints.
 */
export function drawUsageShareCard(
  ctx: CanvasRenderingContext2D,
  data: UsageShareCardData,
): void {
  const W = USAGE_SHARE_CARD_WIDTH;
  const H = USAGE_SHARE_CARD_HEIGHT;

  // 1. Night-sky background + ambient violet glows
  ctx.save();
  ctx.fillStyle = "#0b0a12";
  ctx.fillRect(0, 0, W, H);

  const topGlow = ctx.createRadialGradient(W * 0.78, H * 0.14, 16, W * 0.78, H * 0.14, 520);
  topGlow.addColorStop(0, "rgba(169, 126, 254, 0.20)");
  topGlow.addColorStop(0.55, "rgba(120, 103, 240, 0.08)");
  topGlow.addColorStop(1, "rgba(11, 10, 18, 0)");
  ctx.fillStyle = topGlow;
  ctx.fillRect(0, 0, W, H);

  const leftGlow = ctx.createRadialGradient(W * 0.16, H * 0.88, 10, W * 0.16, H * 0.88, 420);
  leftGlow.addColorStop(0, "rgba(169, 126, 254, 0.10)");
  leftGlow.addColorStop(1, "rgba(11, 10, 18, 0)");
  ctx.fillStyle = leftGlow;
  ctx.fillRect(0, 0, W, H);

  // Subtle starfield dots
  for (const [sx, sy, sr, alpha] of STARFIELD) {
    ctx.fillStyle = `rgba(244, 242, 251, ${alpha})`;
    ctx.beginPath();
    ctx.arc(sx, sy, sr, 0, Math.PI * 2);
    ctx.fill();
  }

  // 2. Main surface card frame
  const cardX = 28;
  const cardY = 28;
  const cardW = W - 56;
  const cardH = H - 56;
  roundedRectPath(ctx, cardX, cardY, cardW, cardH, 24);
  const surfaceGrad = ctx.createLinearGradient(cardX, cardY, cardX, cardY + cardH);
  surfaceGrad.addColorStop(0, "rgba(23, 21, 42, 0.92)");
  surfaceGrad.addColorStop(1, "rgba(17, 15, 27, 0.96)");
  ctx.fillStyle = surfaceGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const innerX = 68;
  const innerRight = W - 68;
  const innerW = innerRight - innerX;

  // 3. Header row: Brand mark + title (left) and timeframe badge (right)
  const headerY = 82;
  drawThreebotMark(ctx, innerX + 16, headerY, 16);

  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = "#f4f2fb";
  ctx.font = `600 22px ${FONT_SANS}`;
  ctx.fillText("Threebot", innerX + 44, headerY + 1);

  const brandWidth = measureTextWidth(ctx, "Threebot", 13);
  ctx.fillStyle = "rgba(244, 242, 251, 0.32)";
  ctx.font = `400 20px ${FONT_SANS}`;
  ctx.fillText("·", innerX + 44 + brandWidth + 12, headerY + 1);

  ctx.fillStyle = "rgba(244, 242, 251, 0.66)";
  ctx.font = `500 18px ${FONT_SANS}`;
  ctx.fillText("AI Usage Summary", innerX + 44 + brandWidth + 30, headerY + 1);

  // Right timeframe pill
  const rangeText = data.dateRangeLabel
    ? `Last ${data.days} days · ${data.dateRangeLabel}`
    : `Last ${data.days} days`;
  ctx.font = `500 14px ${FONT_SANS}`;
  const pillTextW = measureTextWidth(ctx, rangeText, 8);
  const pillW = pillTextW + 42;
  const pillH = 34;
  const pillX = innerRight - pillW;
  const pillY = headerY - pillH / 2;

  roundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2);
  ctx.fillStyle = "rgba(255, 255, 255, 0.06)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = "#A97EFE";
  ctx.beginPath();
  ctx.arc(pillX + 16, headerY, 4, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "rgba(244, 242, 251, 0.88)";
  ctx.textAlign = "left";
  ctx.fillText(rangeText, pillX + 28, headerY + 1);

  // 4. Headline KPI row: total tokens (left), turns + prompt cache hit rate (right)
  const kpiTop = 148;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#f4f2fb";
  ctx.font = `700 62px ${FONT_SANS}`;
  const heroValue = data.totalTokensLabel;
  ctx.fillText(heroValue, innerX, kpiTop + 48);

  const heroValueW = measureTextWidth(ctx, heroValue, 36);
  ctx.fillStyle = "rgba(244, 242, 251, 0.56)";
  ctx.font = `500 28px ${FONT_SANS}`;
  ctx.fillText("tokens", innerX + heroValueW + 14, kpiTop + 46);

  // Right-side KPI stats
  const turnsFormatted = data.totalTurns.toLocaleString("en-US");
  const hasCache = data.cacheHitRatePercent !== null;

  const drawStatBlock = (rightEdge: number, label: string, value: string, valueColor: string): number => {
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "rgba(244, 242, 251, 0.48)";
    ctx.font = `600 11.5px ${FONT_MONO}`;
    ctx.fillText(label, rightEdge, kpiTop + 12);
    const labelW = measureTextWidth(ctx, label, 7.2);

    ctx.fillStyle = valueColor;
    ctx.font = `600 34px ${FONT_SANS}`;
    ctx.fillText(value, rightEdge, kpiTop + 50);
    const valW = measureTextWidth(ctx, value, 20);
    return Math.max(labelW, valW);
  };

  if (hasCache) {
    const cacheWidth = drawStatBlock(
      innerRight,
      "PROMPT CACHE HIT",
      `${data.cacheHitRatePercent}%`,
      "#00C972",
    );
    const dividerX = innerRight - cacheWidth - 28;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(dividerX, kpiTop + 2);
    ctx.lineTo(dividerX, kpiTop + 52);
    ctx.stroke();

    drawStatBlock(dividerX - 28, "TURNS", turnsFormatted, "#f4f2fb");
  } else {
    drawStatBlock(innerRight, "TURNS", turnsFormatted, "#f4f2fb");
  }

  // 5. Horizontal stacked lab-share bar + legend
  const barSectionY = 242;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "rgba(244, 242, 251, 0.48)";
  ctx.font = `600 11.5px ${FONT_MONO}`;
  ctx.fillText("AI LAB SHARE", innerX, barSectionY);

  const barY = barSectionY + 14;
  const barH = 22;
  const barGap = 3;

  // Bar track
  roundedRectPath(ctx, innerX, barY, innerW, barH, barH / 2);
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.fill();

  // Clipped stacked lab segments
  ctx.save();
  roundedRectPath(ctx, innerX, barY, innerW, barH, barH / 2);
  ctx.clip();

  const segCount = data.labs.length;
  const totalGaps = Math.max(0, segCount - 1) * barGap;
  const usableW = Math.max(1, innerW - totalGaps);
  const minSegW = Math.min(10, usableW / Math.max(1, segCount));
  const rawWidths = data.labs.map((lab) => Math.max(minSegW, (lab.tokens / data.totalTokens) * usableW));
  const rawSum = rawWidths.reduce((sum, w) => sum + w, 0);
  const scaleFactor = rawSum > 0 ? usableW / rawSum : 1;

  let cursorX = innerX;
  for (let i = 0; i < data.labs.length; i++) {
    const lab = data.labs[i]!;
    const segW = i === data.labs.length - 1
      ? Math.max(1, innerX + innerW - cursorX)
      : Math.max(2, rawWidths[i]! * scaleFactor);
    ctx.fillStyle = lab.color;
    ctx.fillRect(cursorX, barY, segW, barH);
    cursorX += segW + barGap;
  }
  ctx.restore();

  // Clean lab legend (up to 4 columns per row; supports up to 7 labs gracefully)
  const legendTop = barY + barH + 22;
  const cols = Math.min(4, Math.max(1, data.labs.length));
  const colW = innerW / cols;
  const rowH = 30;

  for (let i = 0; i < data.labs.length; i++) {
    const lab = data.labs[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const lx = innerX + col * colW;
    const ly = legendTop + row * rowH;

    // Color swatch
    roundedRectPath(ctx, lx, ly - 5, 11, 11, 3);
    ctx.fillStyle = lab.color;
    ctx.fill();

    // Lab name
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = "#f4f2fb";
    ctx.font = `500 15px ${FONT_SANS}`;
    ctx.fillText(lab.label, lx + 19, ly + 1);

    // Lab percentage
    const labelW = measureTextWidth(ctx, lab.label, 8.5);
    const pctText = formatShareCardPercent(lab.sharePercent, lab.tokens);
    ctx.fillStyle = "rgba(244, 242, 251, 0.64)";
    ctx.font = `600 15px ${FONT_MONO}`;
    ctx.fillText(pctText, lx + 19 + labelW + 9, ly + 1);
  }

  // 6. Compact daily stacked activity bar sparkline panel
  const legendRows = Math.ceil(data.labs.length / cols);
  const sparkPanelY = legendRows > 1 ? 378 : 352;
  const sparkPanelBottom = 576;
  const sparkPanelH = sparkPanelBottom - sparkPanelY;

  roundedRectPath(ctx, innerX, sparkPanelY, innerW, sparkPanelH, 16);
  ctx.fillStyle = "rgba(255, 255, 255, 0.028)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1;
  ctx.stroke();

  const peakDayTokens = data.dailyTotalTokens.length > 0 ? Math.max(0, ...data.dailyTotalTokens) : 0;

  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(244, 242, 251, 0.48)";
  ctx.font = `600 11.5px ${FONT_MONO}`;
  ctx.fillText(`DAILY ACTIVITY (${data.days}D)`, innerX + 22, sparkPanelY + 26);

  if (peakDayTokens > 0) {
    ctx.textAlign = "right";
    ctx.fillStyle = "rgba(244, 242, 251, 0.54)";
    ctx.font = `500 12px ${FONT_MONO}`;
    ctx.fillText(`Peak ${formatTokens(peakDayTokens)} / day`, innerRight - 22, sparkPanelY + 26);
  }

  const plotX = innerX + 22;
  const plotW = innerW - 44;
  const plotTop = sparkPanelY + 42;
  const plotBottom = sparkPanelBottom - 32;
  const plotH = Math.max(40, plotBottom - plotTop);

  // Horizontal subtle guide lines
  ctx.save();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 5]);
  for (const frac of [0.5, 1]) {
    const gy = plotBottom - plotH * frac;
    ctx.beginPath();
    ctx.moveTo(plotX, gy);
    ctx.lineTo(plotX + plotW, gy);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  ctx.beginPath();
  ctx.moveTo(plotX, plotBottom + 0.5);
  ctx.lineTo(plotX + plotW, plotBottom + 0.5);
  ctx.stroke();
  ctx.restore();

  // Stacked vertical bars per day
  const dayCount = data.dailyTotalTokens.length;
  if (dayCount > 0 && peakDayTokens > 0) {
    const slotW = plotW / dayCount;
    const barGapX = dayCount <= 7 ? 20 : 6;
    const colBarW = Math.max(6, Math.min(72, slotW - barGapX));

    for (let d = 0; d < dayCount; d++) {
      const cx = plotX + slotW * (d + 0.5);
      const bx = cx - colBarW / 2;
      const dayTotal = data.dailyTotalTokens[d] ?? 0;

      if (dayTotal <= 0) {
        roundedRectPath(ctx, bx, plotBottom - 3, colBarW, 3, 1.5);
        ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
        ctx.fill();
        continue;
      }

      const activeDayLabs = data.labs.filter((lab) => (lab.dailyTokens[d] ?? 0) > 0);
      const totalBarH = Math.max(4, (dayTotal / peakDayTokens) * plotH);
      const segGapY = activeDayLabs.length > 1 ? 1.5 : 0;

      // Clip the day's total column with rounded top corners
      ctx.save();
      roundedRectPath(ctx, bx, plotBottom - totalBarH, colBarW, totalBarH, Math.min(6, colBarW / 2));
      ctx.clip();

      let stackBottom = plotBottom;
      for (let s = 0; s < activeDayLabs.length; s++) {
        const lab = activeDayLabs[s]!;
        const val = lab.dailyTokens[d] ?? 0;
        const rawH = (val / dayTotal) * totalBarH;
        const segH = s === activeDayLabs.length - 1
          ? Math.max(1, stackBottom - (plotBottom - totalBarH))
          : Math.max(2, rawH - segGapY);
        ctx.fillStyle = lab.color;
        ctx.fillRect(bx, stackBottom - segH, colBarW, segH);
        stackBottom -= segH + segGapY;
      }
      ctx.restore();
    }

    // X-axis date ticks
    const tickIndices = selectDayTickIndices(dayCount);
    ctx.fillStyle = "rgba(244, 242, 251, 0.50)";
    ctx.font = `500 11.5px ${FONT_MONO}`;
    ctx.textBaseline = "alphabetic";
    for (const idx of tickIndices) {
      const label = data.dayLabels[idx];
      if (!label) continue;
      const tx = plotX + slotW * (idx + 0.5);
      ctx.textAlign = idx === 0 ? "left" : idx === dayCount - 1 ? "right" : "center";
      const anchorX = idx === 0 ? plotX : idx === dayCount - 1 ? plotX + plotW : tx;
      ctx.fillText(label, anchorX, sparkPanelBottom - 10);
    }
  }

  // 7. Footer watermark row
  const footerDividerY = 594;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, footerDividerY);
  ctx.lineTo(innerRight, footerDividerY);
  ctx.stroke();

  const footerTextY = 621;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(244, 242, 251, 0.78)";
  ctx.font = `500 15px ${FONT_SANS}`;
  ctx.fillText(USAGE_SHARE_CARD_WATERMARK, innerX, footerTextY);

  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(169, 126, 254, 0.85)";
  ctx.font = `500 13px ${FONT_MONO}`;
  ctx.fillText(USAGE_SHARE_CARD_LICENSE, innerRight, footerTextY);

  ctx.restore();
}

export type RenderShareCardOptions = {
  /** Scale multiplier for output canvas pixels (default `1` -> exact 1200×675 PNG). */
  scale?: number;
  /** Optional canvas factory for tests. */
  createCanvas?: (width: number, height: number) => HTMLCanvasElement;
};

/**
 * Render `UsageShareCardData` to an untainted `image/png` `Blob` (1200×675 by default).
 */
export async function renderUsageShareCardBlob(
  data: UsageShareCardData,
  options: RenderShareCardOptions = {},
): Promise<Blob> {
  const scale = typeof options.scale === "number" && Number.isFinite(options.scale) && options.scale > 0
    ? options.scale
    : 1;
  const pixelWidth = Math.round(USAGE_SHARE_CARD_WIDTH * scale);
  const pixelHeight = Math.round(USAGE_SHARE_CARD_HEIGHT * scale);

  const canvas = options.createCanvas
    ? options.createCanvas(pixelWidth, pixelHeight)
    : (() => {
        if (typeof document === "undefined") {
          throw new UsageShareCardError("Canvas rendering is unavailable.", "render");
        }
        const el = document.createElement("canvas");
        el.width = pixelWidth;
        el.height = pixelHeight;
        return el;
      })();

  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new UsageShareCardError("Canvas 2D context is unavailable.", "render");
  }

  ctx.save();
  if (scale !== 1) ctx.scale(scale, scale);
  drawUsageShareCard(ctx, data);
  ctx.restore();

  return await new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob !== "function") {
      reject(new UsageShareCardError("PNG export is unsupported in this browser.", "render"));
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new UsageShareCardError("Could not encode PNG image.", "render"));
      },
      "image/png",
    );
  });
}

export type CopyShareCardOptions = {
  clipboard?: Pick<Clipboard, "write">;
  ClipboardItemCtor?: typeof ClipboardItem;
};

/**
 * Copy a PNG `Blob` (or pending PNG `Promise<Blob>`) to the system clipboard.
 * Starts `clipboard.write` synchronously within the click gesture for Safari compatibility.
 */
export async function copyUsageShareCardImage(
  blobOrPromise: Blob | Promise<Blob>,
  options: CopyShareCardOptions = {},
): Promise<void> {
  const clipboard = options.clipboard ?? (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
  const ClipboardItemCtor = options.ClipboardItemCtor ?? globalThis.ClipboardItem;
  if (!clipboard?.write || typeof ClipboardItemCtor !== "function") {
    throw new UsageShareCardError("Clipboard image copy isn't supported in this browser.", "unsupported");
  }

  const blobPromise = Promise.resolve(blobOrPromise);
  const blobFailure = blobPromise.then(() => null, (err: unknown) => err);

  try {
    // Pass the concrete Blob when already resolved (maximum browser compatibility),
    // or the Promise when still rendering (Safari user-gesture compatibility).
    const payload = blobOrPromise instanceof Blob ? blobOrPromise : blobPromise;
    await clipboard.write([new ClipboardItemCtor({ "image/png": payload })]);
  } catch (error) {
    const renderError = await blobFailure;
    if (renderError) throw renderError;
    const name = (error as Error)?.name;
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new UsageShareCardError("Clipboard access was blocked.", "denied");
    }
    throw new UsageShareCardError("Could not copy image to clipboard.", "failed");
  }

  const renderError = await blobFailure;
  if (renderError) throw renderError;
}

/** Suggested download filename for the selected timeframe (`threebot-usage-7d.png` / `threebot-usage-30d.png`). */
export function usageShareCardFilename(days: 7 | 30): string {
  return `threebot-usage-${days}d.png`;
}

/** Trigger a client-side PNG download of the rendered usage share card. */
export function downloadUsageShareCardPng(blob: Blob, days: 7 | 30): void {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = usageShareCardFilename(days);
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    if (typeof window !== "undefined") {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
