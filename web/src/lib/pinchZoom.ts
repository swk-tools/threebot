// Smooth touch pinch-zoom & trackpad ctrl+wheel gesture helper for diagrams and visual stages.
import { useEffect, useRef, type RefObject } from "react";

export type PinchPoint = { readonly x: number; readonly y: number };

export type ZoomTransform = {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
};

export type PinchZoomBounds = {
  minScale?: number;
  maxScale?: number;
};

export type PinchZoomOptions = PinchZoomBounds & {
  /** Read the current zoom scale (defaults to internal tracked scale if omitted). */
  getScale: () => number;
  /** Called continuously as pinch or ctrl+wheel changes scale. */
  onScaleChange: (nextScale: number, midpoint: PinchPoint) => void;
  /** Optional current pan getter for focal-point-preserving pan updates. */
  getPan?: () => PinchPoint;
  /** Optional pan callback invoked alongside `onScaleChange` when zooming around a focal point. */
  onPanChange?: (nextPan: PinchPoint) => void;
  /** Enable Ctrl/Meta + wheel pinch zoom (default `true`). */
  wheelZoom?: boolean;
  /** Enable gesture listeners (default `true`). */
  enabled?: boolean;
};

export const DEFAULT_PINCH_MIN_SCALE = 0.5;
export const DEFAULT_PINCH_MAX_SCALE = 4;

export function pinchDistance(a: PinchPoint, b: PinchPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function pinchMidpoint(a: PinchPoint, b: PinchPoint): PinchPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function clampScale(
  scale: number,
  minScale = DEFAULT_PINCH_MIN_SCALE,
  maxScale = DEFAULT_PINCH_MAX_SCALE,
): number {
  if (!Number.isFinite(scale)) return 1;
  const lo = Math.min(minScale, maxScale);
  const hi = Math.max(minScale, maxScale);
  return Math.min(hi, Math.max(lo, Math.round(scale * 1000) / 1000));
}

/**
 * Compute the next scale factor for a two-finger pinch gesture.
 * Guards against zero or non-finite initial distance.
 */
export function computePinchScale(
  initialScale: number,
  startDistance: number,
  currentDistance: number,
  bounds?: PinchZoomBounds,
): number {
  const minScale = bounds?.minScale ?? DEFAULT_PINCH_MIN_SCALE;
  const maxScale = bounds?.maxScale ?? DEFAULT_PINCH_MAX_SCALE;
  if (!Number.isFinite(startDistance) || startDistance <= 0 || !Number.isFinite(currentDistance) || currentDistance <= 0) {
    return clampScale(initialScale, minScale, maxScale);
  }
  return clampScale(initialScale * (currentDistance / startDistance), minScale, maxScale);
}

/**
 * Compute focal-point-preserving transform so the point under `focalPoint` stays stationary
 * as `scale` changes from `prev.scale` to `nextScale`.
 */
export function computeZoomOriginPan(
  prev: ZoomTransform,
  nextScale: number,
  focalPoint: PinchPoint,
  bounds?: PinchZoomBounds,
): ZoomTransform {
  const safePrevScale = Number.isFinite(prev.scale) && prev.scale > 0 ? prev.scale : 1;
  const clampedNext = clampScale(nextScale, bounds?.minScale, bounds?.maxScale);
  const ratio = clampedNext / safePrevScale;
  return {
    scale: clampedNext,
    x: focalPoint.x - (focalPoint.x - prev.x) * ratio,
    y: focalPoint.y - (focalPoint.y - prev.y) * ratio,
  };
}

/**
 * Attach smooth two-finger pinch-zoom (PointerEvent + TouchEvent fallback) and trackpad
 * `ctrl+wheel` zoom to `element`. Returns a cleanup function that removes all listeners.
 */
export function attachPinchZoom(element: HTMLElement, options: PinchZoomOptions): () => void {
  const minScale = options.minScale ?? DEFAULT_PINCH_MIN_SCALE;
  const maxScale = options.maxScale ?? DEFAULT_PINCH_MAX_SCALE;
  const wheelZoom = options.wheelZoom ?? true;

  const pointers = new Map<number, PinchPoint>();
  let pinchStartDist = 0;
  let pinchStartScale = 1;
  let pinchStartPan: PinchPoint = { x: 0, y: 0 };
  let pointerPinchActive = false;

  // Touch fallback state (used only when PointerEvents are not actively tracking a pinch).
  let touchStartDist = 0;
  let touchStartScale = 1;
  let touchStartPan: PinchPoint = { x: 0, y: 0 };

  const localPoint = (clientX: number, clientY: number): PinchPoint => {
    const rect = element.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const applyZoom = (nextScale: number, midpoint: PinchPoint, originScale?: number, originPan?: PinchPoint) => {
    const clamped = clampScale(nextScale, minScale, maxScale);
    if (options.onPanChange) {
      const baseScale = originScale ?? options.getScale();
      const basePan = originPan ?? options.getPan?.() ?? { x: 0, y: 0 };
      const nextTransform = computeZoomOriginPan(
        { scale: baseScale, x: basePan.x, y: basePan.y },
        clamped,
        midpoint,
        { minScale, maxScale },
      );
      options.onPanChange({ x: nextTransform.x, y: nextTransform.y });
    }
    options.onScaleChange(clamped, midpoint);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse") return;
    pointers.set(event.pointerId, localPoint(event.clientX, event.clientY));
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchStartDist = pinchDistance(a, b);
      pinchStartScale = options.getScale();
      pinchStartPan = options.getPan?.() ?? { x: 0, y: 0 };
      pointerPinchActive = pinchStartDist > 0;
    }
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, localPoint(event.clientX, event.clientY));
    if (pointers.size === 2 && pinchStartDist > 0) {
      event.preventDefault();
      const [a, b] = [...pointers.values()];
      const currentDist = pinchDistance(a, b);
      const mid = pinchMidpoint(a, b);
      const next = computePinchScale(pinchStartScale, pinchStartDist, currentDist, { minScale, maxScale });
      applyZoom(next, mid, pinchStartScale, pinchStartPan);
    }
  };

  const onPointerEnd = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) {
      pinchStartDist = 0;
      pointerPinchActive = false;
    }
  };

  const onTouchStart = (event: TouchEvent) => {
    if (pointerPinchActive || event.touches.length !== 2) return;
    const t0 = event.touches[0];
    const t1 = event.touches[1];
    const a = localPoint(t0.clientX, t0.clientY);
    const b = localPoint(t1.clientX, t1.clientY);
    touchStartDist = pinchDistance(a, b);
    touchStartScale = options.getScale();
    touchStartPan = options.getPan?.() ?? { x: 0, y: 0 };
  };

  const onTouchMove = (event: TouchEvent) => {
    if (pointerPinchActive || event.touches.length !== 2 || touchStartDist <= 0) return;
    event.preventDefault();
    const t0 = event.touches[0];
    const t1 = event.touches[1];
    const a = localPoint(t0.clientX, t0.clientY);
    const b = localPoint(t1.clientX, t1.clientY);
    const currentDist = pinchDistance(a, b);
    const mid = pinchMidpoint(a, b);
    const next = computePinchScale(touchStartScale, touchStartDist, currentDist, { minScale, maxScale });
    applyZoom(next, mid, touchStartScale, touchStartPan);
  };

  const onTouchEnd = (event: TouchEvent) => {
    if (event.touches.length < 2) {
      touchStartDist = 0;
    }
  };

  const onWheel = (event: WheelEvent) => {
    if (!wheelZoom || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    const currentScale = options.getScale();
    const factor = Math.exp(-event.deltaY * 0.006);
    const next = clampScale(currentScale * factor, minScale, maxScale);
    const mid = localPoint(event.clientX, event.clientY);
    applyZoom(next, mid, currentScale, options.getPan?.() ?? { x: 0, y: 0 });
  };

  element.addEventListener("pointerdown", onPointerDown);
  element.addEventListener("pointermove", onPointerMove, { passive: false });
  element.addEventListener("pointerup", onPointerEnd);
  element.addEventListener("pointercancel", onPointerEnd);
  element.addEventListener("touchstart", onTouchStart, { passive: true });
  element.addEventListener("touchmove", onTouchMove, { passive: false });
  element.addEventListener("touchend", onTouchEnd);
  element.addEventListener("touchcancel", onTouchEnd);
  if (wheelZoom) {
    element.addEventListener("wheel", onWheel, { passive: false });
  }

  return () => {
    element.removeEventListener("pointerdown", onPointerDown);
    element.removeEventListener("pointermove", onPointerMove);
    element.removeEventListener("pointerup", onPointerEnd);
    element.removeEventListener("pointercancel", onPointerEnd);
    element.removeEventListener("touchstart", onTouchStart);
    element.removeEventListener("touchmove", onTouchMove);
    element.removeEventListener("touchend", onTouchEnd);
    element.removeEventListener("touchcancel", onTouchEnd);
    if (wheelZoom) {
      element.removeEventListener("wheel", onWheel);
    }
  };
}

/** React hook binding smooth touch pinch-zoom & ctrl+wheel zoom onto a stage container ref. */
export function usePinchZoom(ref: RefObject<HTMLElement | null>, options: PinchZoomOptions): void {
  const latestRef = useRef(options);
  latestRef.current = options;
  const enabled = options.enabled ?? true;
  const minScale = options.minScale ?? DEFAULT_PINCH_MIN_SCALE;
  const maxScale = options.maxScale ?? DEFAULT_PINCH_MAX_SCALE;
  const wheelZoom = options.wheelZoom ?? true;

  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    return attachPinchZoom(el, {
      minScale,
      maxScale,
      wheelZoom,
      getScale: () => latestRef.current.getScale(),
      onScaleChange: (nextScale, midpoint) => latestRef.current.onScaleChange(nextScale, midpoint),
      getPan: () => latestRef.current.getPan?.() ?? { x: 0, y: 0 },
      onPanChange: latestRef.current.onPanChange
        ? (pan) => latestRef.current.onPanChange?.(pan)
        : undefined,
    });
  }, [ref, enabled, minScale, maxScale, wheelZoom]);
}
