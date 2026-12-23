import React, { useRef } from 'react';
import type { CropRect } from '../utils/createFFmpegArgs';

type Handle = 'move' | 'nw' | 'ne' | 'sw' | 'se';

const MIN_SIZE = 0.08;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const evenFloor = (value: number) => Math.max(2, Math.floor(value / 2) * 2);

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
 * 44x44px corner touch handles, aspect-ratio locking, and an even-aligned pixel dimension badge.
 */
const CropOverlay = ({ crop, onChange, naturalWidth, naturalHeight, aspectRatio = null }: CropOverlayProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ handle: Handle; startX: number; startY: number; origin: CropRect } | null>(null);

  const pixelLabel = naturalWidth && naturalHeight
    ? `${evenFloor(crop.w * naturalWidth)}×${evenFloor(crop.h * naturalHeight)} px`
    : `${Math.round(crop.w * 100)}% × ${Math.round(crop.h * 100)}%`;

  const onPointerDown = (event: React.PointerEvent, handle: Handle) => {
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
    const o = drag.origin;

    if (drag.handle === 'move') {
      onChange({
        ...o,
        x: clamp(o.x + dx, 0, 1 - o.w),
        y: clamp(o.y + dy, 0, 1 - o.h),
      });
      return;
    }

    let x1 = o.x;
    let y1 = o.y;
    let x2 = o.x + o.w;
    let y2 = o.y + o.h;

    if (drag.handle.includes('w')) x1 = clamp(o.x + dx, 0, x2 - MIN_SIZE);
    if (drag.handle.includes('e')) x2 = clamp(o.x + o.w + dx, x1 + MIN_SIZE, 1);
    if (drag.handle.includes('n')) y1 = clamp(o.y + dy, 0, y2 - MIN_SIZE);
    if (drag.handle.includes('s')) y2 = clamp(o.y + o.h + dy, y1 + MIN_SIZE, 1);

    let w = x2 - x1;
    let h = y2 - y1;

    if (aspectRatio) {
      const containerRatio = naturalWidth && naturalHeight ? naturalWidth / naturalHeight : rect.width / rect.height;
      const targetNormRatio = aspectRatio / containerRatio;
      if (w / h > targetNormRatio) w = h * targetNormRatio;
      else h = w / targetNormRatio;

      if (drag.handle.includes('w')) x1 = x2 - w;
      else x2 = x1 + w;
      if (drag.handle.includes('n')) y1 = y2 - h;
      else y2 = y1 + h;

      if (x1 < 0) { x1 = 0; w = Math.min(x2, 1); h = w / targetNormRatio; }
      if (y1 < 0) { y1 = 0; h = Math.min(y2, 1); w = h * targetNormRatio; }
      if (x1 + w > 1) { w = 1 - x1; h = w / targetNormRatio; }
      if (y1 + h > 1) { h = 1 - y1; w = h * targetNormRatio; }
    }

    onChange({ x: x1, y: y1, w: Math.max(MIN_SIZE, w), h: Math.max(MIN_SIZE, h) });
  };

  const onPointerUp = () => {
    dragRef.current = null;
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
          <div className="absolute top-1.5 left-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-slate-100">
            {pixelLabel}
          </div>
        </div>
      </div>

      {/* Interactive drag region + 44x44px corner touch handles */}
      <div
        className="absolute cursor-move"
        style={boxStyle}
        onPointerDown={e => onPointerDown(e, 'move')}
      >
        <div
          role="presentation"
          aria-label="Resize top-left crop corner"
          className="absolute -top-3.5 -left-3.5 z-20 flex h-11 w-11 cursor-nwse-resize items-start justify-start p-3 touch-none"
          onPointerDown={e => onPointerDown(e, 'nw')}
        >
          <div className="pointer-events-none h-3.5 w-3.5 border-t-2 border-l-2 border-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" />
        </div>
        <div
          role="presentation"
          aria-label="Resize top-right crop corner"
          className="absolute -top-3.5 -right-3.5 z-20 flex h-11 w-11 cursor-nesw-resize items-start justify-end p-3 touch-none"
          onPointerDown={e => onPointerDown(e, 'ne')}
        >
          <div className="pointer-events-none h-3.5 w-3.5 border-t-2 border-r-2 border-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" />
        </div>
        <div
          role="presentation"
          aria-label="Resize bottom-left crop corner"
          className="absolute -bottom-3.5 -left-3.5 z-20 flex h-11 w-11 cursor-nesw-resize items-end justify-start p-3 touch-none"
          onPointerDown={e => onPointerDown(e, 'sw')}
        >
          <div className="pointer-events-none h-3.5 w-3.5 border-b-2 border-l-2 border-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" />
        </div>
        <div
          role="presentation"
          aria-label="Resize bottom-right crop corner"
          className="absolute -right-3.5 -bottom-3.5 z-20 flex h-11 w-11 cursor-nwse-resize items-end justify-end p-3 touch-none"
          onPointerDown={e => onPointerDown(e, 'se')}
        >
          <div className="pointer-events-none h-3.5 w-3.5 border-r-2 border-b-2 border-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" />
        </div>
      </div>
    </div>
  );
};

export default CropOverlay;
