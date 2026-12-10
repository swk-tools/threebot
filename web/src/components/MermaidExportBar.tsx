import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Check, Copy, Download, LoaderCircle } from "lucide-react";
import { safeDownloadFilename, triggerBlobDownload } from "../lib/htmlRenderProtocol";
import { useHtmlRenderTheme } from "../lib/useHtmlRenderTheme";
import "./HtmlRender.css";

export type MermaidExportBarProps = {
  /** Rendered sanitized SVG markup string from Mermaid. */
  svg: string;
  /** Optional base filename (defaults to `"diagram"`). */
  filename?: string;
  /** Optional background color used when rasterizing PNG (defaults to active Threebot theme background). */
  background?: string;
  /** Optional PNG rasterization scale (default `2`). */
  scale?: number;
  /** Disable export controls while diagram is loading or errored. */
  disabled?: boolean;
  /** Optional clipboard override (for testing). */
  clipboard?: Pick<Clipboard, "write">;
  /** Optional ClipboardItem constructor override (for testing). */
  ClipboardItemCtor?: typeof ClipboardItem;
  /** Optional PNG renderer override (for testing). */
  renderPng?: (svg: string, options: { scale: number; background: string }) => Promise<Blob>;
  /** Optional SVG download override (for testing). */
  onDownloadSvg?: (args: { svg: string; filename: string; blob: Blob }) => void;
  className?: string;
};

export type NormalizedSvgExport = {
  svg: string;
  width: number;
  height: number;
};

/**
 * Parse and normalize Mermaid SVG output so it has an explicit `xmlns`, valid dimensions,
 * and optional background rect for standalone `.svg` download or high-DPI PNG rasterization.
 */
export function normalizeSvgForExport(
  svgMarkup: string,
  options?: { background?: string; pixelWidth?: number; pixelHeight?: number },
): NormalizedSvgExport {
  const parsed = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
  const svg = parsed.documentElement;
  if (parsed.querySelector("parsererror") || svg.localName.toLowerCase() !== "svg") {
    throw new Error("Invalid SVG markup.");
  }

  if (!svg.getAttribute("xmlns")) {
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }

  let width = 0;
  let height = 0;
  const viewBox = svg
    .getAttribute("viewBox")
    ?.trim()
    .split(/[ ,]+/)
    .map(Number);

  if (viewBox && viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
    width = viewBox[2];
    height = viewBox[3];
  } else {
    const attrW = Number.parseFloat(svg.getAttribute("width") ?? "");
    const attrH = Number.parseFloat(svg.getAttribute("height") ?? "");
    width = Number.isFinite(attrW) && attrW > 0 ? attrW : 800;
    height = Number.isFinite(attrH) && attrH > 0 ? attrH : 480;
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }

  const outWidth = options?.pixelWidth ? Math.max(1, Math.ceil(options.pixelWidth)) : Math.ceil(width);
  const outHeight = options?.pixelHeight ? Math.max(1, Math.ceil(options.pixelHeight)) : Math.ceil(height);
  svg.setAttribute("width", String(outWidth));
  svg.setAttribute("height", String(outHeight));

  if (options?.background && options.background !== "transparent") {
    const rect = parsed.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", String(viewBox?.[0] ?? 0));
    rect.setAttribute("y", String(viewBox?.[1] ?? 0));
    rect.setAttribute("width", "100%");
    rect.setAttribute("height", "100%");
    rect.setAttribute("fill", options.background);
    svg.insertBefore(rect, svg.firstChild);
  }

  return {
    svg: new XMLSerializer().serializeToString(svg),
    width: Math.ceil(width),
    height: Math.ceil(height),
  };
}

/** Rasterize an SVG markup string into a high-DPI PNG `Blob` via Canvas 2D. */
export async function svgToPngBlob(
  svgMarkup: string,
  options: { scale?: number; maxDimension?: number; background?: string } = {},
): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new Error("PNG export requires a browser document.");
  }
  const measured = normalizeSvgForExport(svgMarkup);
  const maxDimension = Math.max(256, options.maxDimension ?? 4096);
  const desiredScale = Math.max(1, options.scale ?? 2);
  const safeScale = Math.min(desiredScale, maxDimension / Math.max(measured.width, measured.height));
  const pixelWidth = Math.max(1, Math.ceil(measured.width * safeScale));
  const pixelHeight = Math.max(1, Math.ceil(measured.height * safeScale));

  const sizedSvg = normalizeSvgForExport(svgMarkup, { pixelWidth, pixelHeight }).svg;

  const svgUrl = URL.createObjectURL(new Blob([sizedSvg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = document.createElement("img");
    img.src = svgUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable.");
    if (options.background && options.background !== "transparent") {
      ctx.fillStyle = options.background;
      ctx.fillRect(0, 0, pixelWidth, pixelHeight);
    }
    ctx.drawImage(img, 0, 0, pixelWidth, pixelHeight);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode diagram PNG."))),
        "image/png",
      );
    });
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

/**
 * Copy a rendered Mermaid SVG diagram onto the clipboard as a PNG image.
 * Starts `clipboard.write` synchronously within the click gesture so Safari permits it.
 */
export async function copySvgAsPng(
  svgMarkup: string,
  options: {
    scale?: number;
    background?: string;
    clipboard?: Pick<Clipboard, "write">;
    ClipboardItemCtor?: typeof ClipboardItem;
    renderPng?: (svg: string, opts: { scale: number; background: string }) => Promise<Blob>;
  } = {},
): Promise<Blob> {
  const clipboard = options.clipboard ?? (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
  const ClipboardItemCtor = options.ClipboardItemCtor ?? globalThis.ClipboardItem;
  if (!clipboard?.write || typeof ClipboardItemCtor !== "function") {
    throw new Error("Image clipboard copy isn't supported in this browser.");
  }

  const scale = options.scale ?? 2;
  const background = options.background ?? "transparent";
  const pngPromise = options.renderPng
    ? options.renderPng(svgMarkup, { scale, background })
    : svgToPngBlob(svgMarkup, { scale, background });
  const pngFailure = pngPromise.then(() => null, (err: unknown) => err);

  try {
    await clipboard.write([new ClipboardItemCtor({ "image/png": pngPromise })]);
  } catch (err) {
    const renderErr = await pngFailure;
    if (renderErr) throw renderErr;
    throw err;
  }
  const renderErr = await pngFailure;
  if (renderErr) throw renderErr;
  return await pngPromise;
}

/** Serialize and download a Mermaid diagram as a standalone `.svg` file. */
export function downloadSvg(
  svgMarkup: string,
  filename = "diagram",
  options?: { background?: string; onDownload?: (args: { svg: string; filename: string; blob: Blob }) => void },
): Blob {
  const normalized = normalizeSvgForExport(svgMarkup, { background: options?.background });
  const blob = new Blob([normalized.svg], { type: "image/svg+xml;charset=utf-8" });
  const resolvedName = safeDownloadFilename(filename, "svg");
  if (options?.onDownload) {
    options.onDownload({ svg: normalized.svg, filename: resolvedName, blob });
  } else {
    triggerBlobDownload(blob, resolvedName);
  }
  return blob;
}

/**
 * Compact drop-in toolbar for Mermaid diagrams adding **Copy PNG** (SVG→Canvas→PNG clipboard)
 * and **Download SVG** actions.
 */
export function MermaidExportBar({
  svg,
  filename = "diagram",
  background,
  scale = 2,
  disabled = false,
  clipboard,
  ClipboardItemCtor,
  renderPng,
  onDownloadSvg,
  className,
}: MermaidExportBarProps) {
  const theme = useHtmlRenderTheme();
  const effectiveBg = background ?? theme.background;
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  const handleCopyPng = async () => {
    if (disabled || !svg.trim() || copyState === "copying") return;
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setCopyState("copying");
    setErrorMessage(null);
    try {
      await copySvgAsPng(svg, {
        scale,
        background: effectiveBg,
        clipboard,
        ClipboardItemCtor,
        renderPng,
      });
      setCopyState("copied");
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setCopyState("idle");
      }, 2000);
    } catch {
      setCopyState("error");
      setErrorMessage("Couldn't copy diagram PNG.");
    }
  };

  const handleDownloadSvg = () => {
    if (disabled || !svg.trim()) return;
    setErrorMessage(null);
    try {
      downloadSvg(svg, filename, {
        onDownload: onDownloadSvg,
      });
    } catch {
      setErrorMessage("Couldn't download SVG.");
    }
  };

  const copyLabel =
    copyState === "copied" ? "Copied PNG" : copyState === "copying" ? "Copying PNG…" : "Copy PNG";

  return (
    <div className={clsx("mermaid-export-bar", className)} role="group" aria-label="Diagram export actions">
      <button
        type="button"
        className="mermaid-export-btn"
        aria-label={copyLabel}
        title={copyLabel}
        disabled={disabled || !svg.trim() || copyState === "copying"}
        onClick={() => void handleCopyPng()}
      >
        {copyState === "copied" ? (
          <Check size={14} aria-hidden="true" />
        ) : copyState === "copying" ? (
          <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
        <span>{copyState === "copied" ? "Copied" : "Copy PNG"}</span>
      </button>
      <button
        type="button"
        className="mermaid-export-btn"
        aria-label="Download SVG"
        title="Download SVG"
        disabled={disabled || !svg.trim()}
        onClick={handleDownloadSvg}
      >
        <Download size={14} aria-hidden="true" />
        <span>SVG</span>
      </button>
      <span role="status" className="sr-only">
        {copyState === "copied" ? "Diagram PNG copied." : ""}
      </span>
      {errorMessage && (
        <span role="alert" className="text-[11.5px] text-danger">
          {errorMessage}
        </span>
      )}
    </div>
  );
}
