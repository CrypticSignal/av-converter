import React, { useRef } from 'react';
import { evenFloor, type CropRect } from '../../ffmpeg/createFFmpegArgs';

export type CropHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se';
type CornerHandle = Exclude<CropHandle, 'move'>;

export const MIN_CROP_SIZE = 0.08;
const KEYBOARD_STEP = 0.01;
const KEYBOARD_LARGE_STEP = 0.05;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

const CORNER_HANDLES: readonly {
  handle: CornerHandle;
  label: string;
  position: string;
  border: string;
}[] = [
  { handle: 'nw', label: 'Resize top-left crop corner', position: '-top-3.5 -left-3.5 cursor-nwse-resize items-start justify-start', border: 'border-t-2 border-l-2' },
  { handle: 'ne', label: 'Resize top-right crop corner', position: '-top-3.5 -right-3.5 cursor-nesw-resize items-start justify-end', border: 'border-t-2 border-r-2' },
  { handle: 'sw', label: 'Resize bottom-left crop corner', position: '-bottom-3.5 -left-3.5 cursor-nesw-resize items-end justify-start', border: 'border-b-2 border-l-2' },
  { handle: 'se', label: 'Resize bottom-right crop corner', position: '-right-3.5 -bottom-3.5 cursor-nwse-resize items-end justify-end', border: 'border-r-2 border-b-2' },
];

/**
 * Compute the next normalized crop rectangle after moving or dragging a corner handle by `(dx, dy)`.
 * Anchors the opposite corner so boundary clamping and aspect-ratio locking never cause opposite
 * edges to drift or overflow `[0, 1]`.
 */
export const applyCropDrag = (
  origin: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  aspectRatio: number | null,
  containerRatio: number,
): CropRect => {
  if (handle === 'move') {
    return {
      ...origin,
      x: clamp(origin.x + dx, 0, 1 - origin.w),
      y: clamp(origin.y + dy, 0, 1 - origin.h),
    };
  }

  const isWest = handle.includes('w');
  const isNorth = handle.includes('n');
  const anchorX = isWest ? origin.x + origin.w : origin.x;
  const anchorY = isNorth ? origin.y + origin.h : origin.y;
  const maxW = isWest ? anchorX : 1 - anchorX;
  const maxH = isNorth ? anchorY : 1 - anchorY;

  const rawW = clamp(isWest ? origin.w - dx : origin.w + dx, 0, maxW);
  const rawH = clamp(isNorth ? origin.h - dy : origin.h + dy, 0, maxH);

  let w: number;
  let h: number;

  if (aspectRatio && containerRatio > 0) {
    const targetNormRatio = aspectRatio / containerRatio;
    const maxFitW = Math.min(maxW, maxH * targetNormRatio);
    const minW = Math.min(maxFitW, Math.max(MIN_CROP_SIZE, MIN_CROP_SIZE * targetNormRatio));
    const fittedW = rawW / Math.max(rawH, 1e-6) > targetNormRatio
      ? rawH * targetNormRatio
      : rawW;
    w = clamp(fittedW, minW, maxFitW);
    h = w / targetNormRatio;
  } else {
    w = clamp(rawW, Math.min(MIN_CROP_SIZE, maxW), maxW);
    h = clamp(rawH, Math.min(MIN_CROP_SIZE, maxH), maxH);
  }

  return {
    x: isWest ? anchorX - w : anchorX,
    y: isNorth ? anchorY - h : anchorY,
    w,
    h,
  };
};

interface CropOverlayProps {
  crop: CropRect;
  onChange: (crop: CropRect) => void;
  naturalWidth?: number;
  naturalHeight?: number;
  /** Optional locked pixel aspect ratio (width / height). */
  aspectRatio?: number | null;
}

/**
 * Interactive drag-and-resize crop box laid over a preview frame, with rule-of-thirds guides,
 * 44x44px corner touch handles, keyboard nudging, aspect-ratio locking, and a pixel dimension badge.
 */
const CropOverlay = ({ crop, onChange, naturalWidth, naturalHeight, aspectRatio = null }: CropOverlayProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ handle: CropHandle; startX: number; startY: number; origin: CropRect } | null>(null);

  const pixelLabel = naturalWidth && naturalHeight
    ? `${evenFloor(crop.w * naturalWidth)}×${evenFloor(crop.h * naturalHeight)} px`
    : `${Math.round(crop.w * 100)}% × ${Math.round(crop.h * 100)}%`;

  const resolveContainerRatio = () => {
    if (naturalWidth && naturalHeight) return naturalWidth / naturalHeight;
    const rect = containerRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1;
  };

  const onPointerDown = (event: React.PointerEvent, handle: CropHandle) => {
    event.stopPropagation();
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    dragRef.current = { handle, startX: event.clientX, startY: event.clientY, origin: { ...crop } };
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    const container = containerRef.current;
    if (!drag || !container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dx = (event.clientX - drag.startX) / rect.width;
    const dy = (event.clientY - drag.startY) / rect.height;
    const containerRatio = naturalWidth && naturalHeight ? naturalWidth / naturalHeight : rect.width / rect.height;
    onChange(applyCropDrag(drag.origin, drag.handle, dx, dy, aspectRatio, containerRatio));
  };

  const onPointerUp = () => {
    dragRef.current = null;
  };

  const onHandleKeyDown = (event: React.KeyboardEvent, handle: CropHandle) => {
    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowDown') dy = step;
    else return;

    event.preventDefault();
    event.stopPropagation();
    onChange(applyCropDrag(crop, handle, dx, dy, aspectRatio, resolveContainerRatio()));
  };

  const boxStyle = {
    left: `${crop.x * 100}%`,
    top: `${crop.y * 100}%`,
    width: `${crop.w * 100}%`,
    height: `${crop.h * 100}%`,
  };

  return (
    <div
      ref={containerRef}
      className="absolute inset-0 z-10 select-none touch-none"
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {/* Dimmed outside mask + rule-of-thirds overlay */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
        <div
          className="absolute border border-white/90 shadow-[0_0_0_9999px_rgba(0,0,0,0.62)]"
          style={boxStyle}
        >
          <div className="absolute inset-y-0 left-1/3 w-px bg-white/25" />
          <div className="absolute inset-y-0 left-2/3 w-px bg-white/25" />
          <div className="absolute inset-x-0 top-1/3 h-px bg-white/25" />
          <div className="absolute inset-x-0 top-2/3 h-px bg-white/25" />
          <div className="absolute top-1.5 left-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-fg">
            {pixelLabel}
          </div>
        </div>
      </div>

      {/* Interactive drag region + 44x44px corner touch/keyboard handles */}
      <div
        role="group"
        tabIndex={0}
        aria-label={`Crop region (${pixelLabel}). Use arrow keys to move, hold Shift for larger steps.`}
        className="absolute cursor-move outline-none focus-visible:ring-2 focus-visible:ring-accent-bright"
        style={boxStyle}
        onPointerDown={e => onPointerDown(e, 'move')}
        onKeyDown={e => onHandleKeyDown(e, 'move')}
      >
        {CORNER_HANDLES.map(({ handle, label, position, border }) => (
          <button
            key={handle}
            type="button"
            aria-label={label}
            className={`absolute z-20 flex h-11 w-11 bg-transparent border-0 p-3 touch-none outline-none focus-visible:ring-2 focus-visible:ring-accent-bright rounded-md ${position}`}
            onPointerDown={e => onPointerDown(e, handle)}
            onKeyDown={e => onHandleKeyDown(e, handle)}
          >
            <span className={`pointer-events-none h-3.5 w-3.5 border-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] ${border}`} />
          </button>
        ))}
      </div>
    </div>
  );
};

export default CropOverlay;
