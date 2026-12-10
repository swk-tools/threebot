import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import clsx from "clsx";
import {
  ArrowUpRight,
  Check,
  LoaderCircle,
  Pencil,
  Square,
  Trash2,
  Type,
  Undo2,
} from "lucide-react";
import { readableTextOn } from "../lib/htmlRenderProtocol";
import { Modal, Pill } from "./ui";
import "./HtmlRender.css";

export type AnnotationTool = "pen" | "arrow" | "rect" | "text";

export type AnnotationPoint = {
  readonly x: number;
  readonly y: number;
};

export type AnnotationItem =
  | {
      readonly kind: "pen";
      readonly color: string;
      readonly width: number;
      readonly points: readonly AnnotationPoint[];
    }
  | {
      readonly kind: "arrow";
      readonly color: string;
      readonly width: number;
      readonly start: AnnotationPoint;
      readonly end: AnnotationPoint;
    }
  | {
      readonly kind: "rect";
      readonly color: string;
      readonly width: number;
      readonly start: AnnotationPoint;
      readonly end: AnnotationPoint;
    }
  | {
      readonly kind: "text";
      readonly color: string;
      readonly width: number;
      readonly at: AnnotationPoint;
      readonly text: string;
    };

export type ImageAnnotatorSaveResult = {
  file: File;
  blob: Blob;
  annotations: readonly AnnotationItem[];
  width: number;
  height: number;
};

export type ImageAnnotatorModalProps = {
  open: boolean;
  /** Image source URL (object/data/signed URL) or File/Blob to annotate before sending. */
  image: string | File | Blob;
  /** Original attachment filename (used to derive the exported `.png` filename). */
  fileName?: string;
  /** Called with the flattened PNG `File` and `Blob` ready to replace the pending attachment. */
  onSave: (result: ImageAnnotatorSaveResult) => void | Promise<void>;
  /** Called when the modal is dismissed without saving. */
  onClose: () => void;
  /** Optional initial annotations (e.g. re-editing or tests). */
  initialAnnotations?: readonly AnnotationItem[];
  /** Fallback canvas dimensions when image dimensions are unavailable (defaults to 800×600). */
  fallbackDimensions?: { width: number; height: number };
  /** Optional custom PNG flattening function (useful for tests or custom encoders). */
  exportPng?: (args: {
    image: HTMLImageElement | null;
    width: number;
    height: number;
    annotations: readonly AnnotationItem[];
  }) => Promise<Blob>;
};

export const ANNOTATION_COLORS: readonly { id: string; label: string; value: string }[] = [
  { id: "red", label: "Red", value: "#ef4444" },
  { id: "amber", label: "Amber", value: "#f59e0b" },
  { id: "green", label: "Green", value: "#22c55e" },
  { id: "blue", label: "Blue", value: "#3b82f6" },
  { id: "purple", label: "Purple", value: "#a855f7" },
  { id: "white", label: "White", value: "#ffffff" },
  { id: "ink", label: "Black", value: "#111827" },
];

export const ANNOTATION_STROKE_WIDTHS: readonly { id: string; label: string; value: number }[] = [
  { id: "thin", label: "S", value: 2 },
  { id: "medium", label: "M", value: 4 },
  { id: "thick", label: "L", value: 8 },
];

/** Derive a clean `.png` filename for the flattened annotated image attachment. */
export function annotatedFileName(originalName?: string): string {
  const base = (originalName ?? "image")
    .trim()
    .replace(/\.[a-z0-9]{1,10}$/i, "")
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^-+|-+$/g, "");
  if (!base) return "annotated.png";
  return base.endsWith("-annotated") ? `${base}.png` : `${base}-annotated.png`;
}

/** Paint a single annotation onto a Canvas 2D context in image-pixel coordinates. */
export function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  item: AnnotationItem,
  scale = 1,
): void {
  const strokeWidth = Math.max(1, item.width * scale);
  ctx.save();
  ctx.strokeStyle = item.color;
  ctx.fillStyle = item.color;
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (item.kind) {
    case "pen": {
      if (item.points.length === 0) break;
      ctx.beginPath();
      const first = item.points[0];
      ctx.moveTo(first.x * scale, first.y * scale);
      if (item.points.length === 1) {
        ctx.lineTo(first.x * scale + 0.01, first.y * scale + 0.01);
      } else {
        for (let i = 1; i < item.points.length; i++) {
          const pt = item.points[i];
          ctx.lineTo(pt.x * scale, pt.y * scale);
        }
      }
      ctx.stroke();
      break;
    }
    case "rect": {
      const x = Math.min(item.start.x, item.end.x) * scale;
      const y = Math.min(item.start.y, item.end.y) * scale;
      const w = Math.abs(item.end.x - item.start.x) * scale;
      const h = Math.abs(item.end.y - item.start.y) * scale;
      ctx.strokeRect(x, y, w, h);
      break;
    }
    case "arrow": {
      const sx = item.start.x * scale;
      const sy = item.start.y * scale;
      const ex = item.end.x * scale;
      const ey = item.end.y * scale;
      const dx = ex - sx;
      const dy = ey - sy;
      const len = Math.hypot(dx, dy);
      if (len < 1) break;
      const angle = Math.atan2(dy, dx);
      const headLen = Math.min(len * 0.45, Math.max(12 * scale, strokeWidth * 3.8));
      const headSpread = Math.PI / 7;

      // Shaft stops slightly inside arrowhead base for a razor-sharp tip.
      const shaftEndX = ex - Math.cos(angle) * (headLen * 0.65);
      const shaftEndY = ey - Math.sin(angle) * (headLen * 0.65);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.stroke();

      // Solid triangular arrowhead.
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(
        ex - headLen * Math.cos(angle - headSpread),
        ey - headLen * Math.sin(angle - headSpread),
      );
      ctx.lineTo(
        ex - headLen * Math.cos(angle + headSpread),
        ey - headLen * Math.sin(angle + headSpread),
      );
      ctx.closePath();
      ctx.fill();
      break;
    }
    case "text": {
      const trimmed = item.text.trim();
      if (!trimmed) break;
      const fontSize = Math.max(14, (14 + item.width * 2) * scale);
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`;
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      const x = item.at.x * scale;
      const y = item.at.y * scale;
      const halo = readableTextOn(item.color);
      // High-contrast halo makes labels crisp over any bright or dark screenshot region.
      ctx.lineWidth = Math.max(3, fontSize * 0.18);
      ctx.strokeStyle = halo === "#ffffff" ? "rgba(255,255,255,0.9)" : "rgba(15,17,23,0.88)";
      ctx.strokeText(trimmed, x, y);
      ctx.fillStyle = item.color;
      ctx.fillText(trimmed, x, y);
      break;
    }
  }

  ctx.restore();
}

/**
 * Flatten the source image and all annotation layers onto an offscreen canvas and encode a crisp
 * PNG `Blob`.
 */
export async function flattenAnnotationsToBlob(
  image: CanvasImageSource | null,
  width: number,
  height: number,
  annotations: readonly AnnotationItem[],
  options?: { background?: string },
): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new Error("Flattening annotations requires a browser document.");
  }
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const canvas = document.createElement("canvas");
  canvas.width = safeW;
  canvas.height = safeH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");

  if (options?.background) {
    ctx.fillStyle = options.background;
    ctx.fillRect(0, 0, safeW, safeH);
  }
  if (image) {
    ctx.drawImage(image, 0, 0, safeW, safeH);
  }
  for (const item of annotations) {
    drawAnnotation(ctx, item, 1);
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Couldn't encode annotated PNG."))),
      "image/png",
    );
  });
}

const TOOL_BUTTONS: readonly { id: AnnotationTool; label: string }[] = [
  { id: "pen", label: "Pen" },
  { id: "arrow", label: "Arrow" },
  { id: "rect", label: "Rectangle" },
  { id: "text", label: "Text" },
];

/**
 * Lightweight Canvas-based pre-send image annotation modal (T3 `#44657` / `#45251` parity).
 *
 * Supports Freehand Pen, Arrow, Rectangle, Text label, color swatches + custom color picker,
 * stroke size, Undo (`Cmd/Ctrl+Z`), Clear, and Save (flattens annotations onto a crisp PNG `File`).
 */
export function ImageAnnotatorModal({
  open,
  image,
  fileName,
  onSave,
  onClose,
  initialAnnotations = [],
  fallbackDimensions = { width: 800, height: 600 },
  exportPng,
}: ImageAnnotatorModalProps) {
  const [tool, setTool] = useState<AnnotationTool>("pen");
  const [color, setColor] = useState<string>(ANNOTATION_COLORS[0].value);
  const [strokeWidth, setStrokeWidth] = useState<number>(ANNOTATION_STROKE_WIDTHS[1].value);
  const [annotations, setAnnotations] = useState<AnnotationItem[]>(() => [...initialAnnotations]);
  const [draft, setDraft] = useState<AnnotationItem | null>(null);
  const [pendingText, setPendingText] = useState<{ at: AnnotationPoint; value: string } | null>(null);
  const [dimensions, setDimensions] = useState(fallbackDimensions);
  const [loadedImage, setLoadedImage] = useState<HTMLImageElement | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activePointerRef = useRef<number | null>(null);
  const draftRef = useRef<AnnotationItem | null>(null);
  const textInputRef = useRef<HTMLInputElement>(null);

  const updateDraft = useCallback((next: AnnotationItem | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  // Sync initial annotations when opening with a new image.
  const derivedFileName = fileName ?? (image instanceof File ? image.name : "image.png");
  useEffect(() => {
    if (!open) return;
    setAnnotations([...initialAnnotations]);
    updateDraft(null);
    setPendingText(null);
    setSaveError(null);
  }, [open, image, updateDraft]);

  // Resolve File/Blob to an object URL and decode dimensions.
  useEffect(() => {
    if (!open) return;
    let objectUrl: string | null = null;
    const src =
      typeof image === "string"
        ? image
        : (objectUrl = URL.createObjectURL(image));
    let active = true;
    const img = document.createElement("img");
    if (/^https?:\/\//i.test(src)) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => {
      if (!active) return;
      const w = img.naturalWidth || fallbackDimensions.width;
      const h = img.naturalHeight || fallbackDimensions.height;
      setDimensions({ width: w, height: h });
      setLoadedImage(img);
    };
    img.onerror = () => {
      if (!active) return;
      setDimensions(fallbackDimensions);
      setLoadedImage(null);
    };
    img.src = src;
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [open, image, fallbackDimensions.width, fallbackDimensions.height]);

  // Repaint the live preview canvas whenever the image, committed annotations, or active draft change.
  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = dimensions.width;
    canvas.height = dimensions.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, dimensions.width, dimensions.height);
    if (loadedImage) {
      ctx.drawImage(loadedImage, 0, 0, dimensions.width, dimensions.height);
    }
    for (const item of annotations) {
      drawAnnotation(ctx, item, 1);
    }
    if (draft) {
      drawAnnotation(ctx, draft, 1);
    }
  }, [open, loadedImage, dimensions, annotations, draft]);

  const undo = useCallback(() => {
    setPendingText(null);
    updateDraft(null);
    setAnnotations((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, [updateDraft]);

  const clear = useCallback(() => {
    setPendingText(null);
    updateDraft(null);
    setAnnotations([]);
  }, [updateDraft]);

  // Support Cmd/Ctrl+Z undo when modal is open.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingText) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
        event.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pendingText, undo]);

  useEffect(() => {
    if (pendingText) {
      textInputRef.current?.focus();
    }
  }, [pendingText]);

  const toCanvasPoint = (event: ReactPointerEvent<HTMLCanvasElement>): AnnotationPoint => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? dimensions.width / rect.width : 1;
    const scaleY = rect.height > 0 ? dimensions.height / rect.height : 1;
    return {
      x: Math.max(0, Math.min(dimensions.width, (event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(dimensions.height, (event.clientY - rect.top) * scaleY)),
    };
  };

  const commitPendingText = () => {
    if (!pendingText) return;
    const trimmed = pendingText.value.trim();
    if (trimmed) {
      setAnnotations((prev) => [
        ...prev,
        { kind: "text", color, width: strokeWidth, at: pendingText.at, text: trimmed },
      ]);
    }
    setPendingText(null);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const pt = toCanvasPoint(event);
    if (tool === "text") {
      if (pendingText && pendingText.value.trim()) {
        commitPendingText();
      }
      setPendingText({ at: pt, value: "" });
      return;
    }

    if (pendingText) commitPendingText();
    activePointerRef.current = event.pointerId;
    event.currentTarget.setPointerCapture?.(event.pointerId);

    if (tool === "pen") {
      updateDraft({ kind: "pen", color, width: strokeWidth, points: [pt] });
    } else if (tool === "arrow") {
      updateDraft({ kind: "arrow", color, width: strokeWidth, start: pt, end: pt });
    } else if (tool === "rect") {
      updateDraft({ kind: "rect", color, width: strokeWidth, start: pt, end: pt });
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = draftRef.current;
    if (activePointerRef.current !== event.pointerId || !current) return;
    const pt = toCanvasPoint(event);
    if (current.kind === "pen") {
      const last = current.points[current.points.length - 1];
      if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 1.5) return;
      updateDraft({ ...current, points: [...current.points, pt] });
    } else if (current.kind === "arrow" || current.kind === "rect") {
      updateDraft({ ...current, end: pt });
    }
  };

  const finishStroke = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current !== event.pointerId) return;
    activePointerRef.current = null;
    const current = draftRef.current;
    if (current) {
      const meaningful =
        current.kind === "pen"
          ? current.points.length >= 1
          : current.kind === "arrow" || current.kind === "rect"
            ? Math.hypot(current.end.x - current.start.x, current.end.y - current.start.y) >= 2
            : true;
      if (meaningful) {
        setAnnotations((prev) => [...prev, current]);
      }
      updateDraft(null);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    let finalAnnotations = annotations;
    if (pendingText && pendingText.value.trim()) {
      const textItem: AnnotationItem = {
        kind: "text",
        color,
        width: strokeWidth,
        at: pendingText.at,
        text: pendingText.value.trim(),
      };
      finalAnnotations = [...annotations, textItem];
      setAnnotations(finalAnnotations);
      setPendingText(null);
    }
    setSaving(true);
    setSaveError(null);
    try {
      const blob = exportPng
        ? await exportPng({
            image: loadedImage,
            width: dimensions.width,
            height: dimensions.height,
            annotations: finalAnnotations,
          })
        : await flattenAnnotationsToBlob(
            loadedImage,
            dimensions.width,
            dimensions.height,
            finalAnnotations,
          );
      const outputName = annotatedFileName(derivedFileName);
      const file = new File([blob], outputName, { type: "image/png" });
      await onSave({
        file,
        blob,
        annotations: finalAnnotations,
        width: dimensions.width,
        height: dimensions.height,
      });
    } catch {
      setSaveError("Couldn't save annotated image. Try again.");
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  const toolIcon = (id: AnnotationTool) => {
    switch (id) {
      case "pen":
        return <Pencil size={14} aria-hidden="true" />;
      case "arrow":
        return <ArrowUpRight size={15} aria-hidden="true" />;
      case "rect":
        return <Square size={14} aria-hidden="true" />;
      case "text":
        return <Type size={14} aria-hidden="true" />;
    }
  };

  return (
    <Modal
      title={`Annotate ${derivedFileName}`}
      onClose={onClose}
      className="image-annotator-modal"
    >
      <div className="image-annotator-toolbar" data-annotator-toolbar>
        <div className="html-render-dialog-group" role="group" aria-label="Annotation tools">
          {TOOL_BUTTONS.map((btn) => (
            <button
              key={btn.id}
              type="button"
              className="html-render-dialog-btn"
              aria-pressed={tool === btn.id}
              aria-label={btn.label}
              title={btn.label}
              onClick={() => setTool(btn.id)}
            >
              {toolIcon(btn.id)}
              <span>{btn.label}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5" role="group" aria-label="Annotation colors">
          {ANNOTATION_COLORS.map((swatch) => (
            <button
              key={swatch.id}
              type="button"
              aria-label={`Color ${swatch.label}`}
              aria-pressed={color.toLowerCase() === swatch.value.toLowerCase()}
              title={swatch.label}
              onClick={() => setColor(swatch.value)}
              className={clsx(
                "size-6 rounded-full border transition-transform",
                color.toLowerCase() === swatch.value.toLowerCase()
                  ? "scale-110 border-fg ring-2 ring-accent"
                  : "border-line-strong hover:scale-105",
              )}
              style={{ backgroundColor: swatch.value }}
            />
          ))}
          <label className="inline-flex items-center" title="Custom color">
            <span className="sr-only">Custom annotation color</span>
            <input
              type="color"
              aria-label="Custom annotation color"
              value={color}
              onChange={(event) => setColor(event.target.value)}
              className="size-6 cursor-pointer rounded-full border border-line bg-transparent p-0"
            />
          </label>
        </div>

        <div className="html-render-dialog-group" role="group" aria-label="Stroke size">
          {ANNOTATION_STROKE_WIDTHS.map((size) => (
            <button
              key={size.id}
              type="button"
              className="html-render-dialog-btn"
              aria-pressed={strokeWidth === size.value}
              aria-label={`Stroke ${size.label}`}
              onClick={() => setStrokeWidth(size.value)}
            >
              {size.label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="html-render-dialog-btn"
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
            disabled={annotations.length === 0}
            onClick={undo}
          >
            <Undo2 size={14} aria-hidden="true" />
            <span>Undo</span>
          </button>
          <button
            type="button"
            className="html-render-dialog-btn"
            aria-label="Clear"
            title="Clear all annotations"
            disabled={annotations.length === 0 && !pendingText}
            onClick={clear}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      <div className="image-annotator-stage">
        <div className="image-annotator-canvas-wrap">
          <canvas
            ref={canvasRef}
            width={dimensions.width}
            height={dimensions.height}
            data-annotator-canvas
            data-annotation-count={annotations.length}
            aria-label="Image annotation canvas"
            className="image-annotator-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
          />
          {pendingText && (
            <form
              className="absolute z-10 flex items-center gap-1 rounded-lg border border-line-strong bg-elevated p-1 shadow-[var(--shadow-pop)]"
              style={{
                left: `${Math.min(72, Math.max(2, (pendingText.at.x / dimensions.width) * 100))}%`,
                top: `${Math.min(82, Math.max(2, (pendingText.at.y / dimensions.height) * 100))}%`,
              }}
              onSubmit={(event) => {
                event.preventDefault();
                commitPendingText();
              }}
            >
              <input
                ref={textInputRef}
                type="text"
                aria-label="Annotation text"
                placeholder="Add label…"
                value={pendingText.value}
                onChange={(event) =>
                  setPendingText((prev) => (prev ? { ...prev, value: event.target.value } : null))
                }
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    setPendingText(null);
                  }
                }}
                className="w-40 bg-transparent px-1.5 py-0.5 text-[13px] text-fg outline-none placeholder:text-faint"
              />
              <button
                type="submit"
                aria-label="Apply text annotation"
                className="inline-flex h-6 items-center rounded-md bg-pill px-2 text-[12px] font-medium text-pill-fg"
              >
                Add
              </button>
            </form>
          )}
        </div>
      </div>

      {saveError && (
        <div role="alert" className="px-4 py-1.5 text-[12.5px] text-danger">
          {saveError}
        </div>
      )}

      <footer className="image-annotator-footer">
        <span className="text-[12px] text-muted" data-annotator-summary>
          {annotations.length === 0
            ? "Draw, point, box, or label before sending"
            : `${annotations.length} ${annotations.length === 1 ? "annotation" : "annotations"}`}
        </span>
        <div className="flex items-center gap-2">
          <Pill variant="soft" onClick={onClose} disabled={saving}>
            Cancel
          </Pill>
          <Pill onClick={() => void handleSave()} disabled={saving}>
            {saving ? (
              <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <Check size={14} aria-hidden="true" />
            )}
            <span>Save</span>
          </Pill>
        </div>
      </footer>
    </Modal>
  );
}
