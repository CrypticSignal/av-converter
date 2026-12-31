/**
 * Pure trimming, IDR cut-point snapping, timestamp formatting/parsing, and rotated frame
 * snapshot helpers used by MediaEditor and ConverterPage.
 */
import type { Trim } from './createFFmpegArgs';
import type { Keyframe } from './probeFile';

/** A valid lossless cut boundary: either an exact IDR frame or the end of the file (EOF). */
export interface CutPoint {
  time: number;
  /** Microsecond ceiling (>= true PTS) for stream-copy `-ss` when `time` was floored from a repeating fraction. */
  copySeekTime?: number;
  /** 0-based video packet index for IDR frames; undefined for the synthetic end-of-file point. */
  packetIndex?: number;
  /** True when this point is the end of the file (so -t is omitted and no final frames are clipped). */
  isEnd?: true;
}

export const ASPECT_PRESETS: readonly { id: string; label: string; ratio: number | null }[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
];

/**
 * Build the ordered list of valid lossless cut boundaries from probed IDR frames and video duration.
 * Start can be any IDR frame before End; End can be any IDR frame after Start, or the end of the video.
 */
export const buildCutPoints = (keyframes: readonly Keyframe[], duration: number): CutPoint[] => {
  if (!Number.isFinite(duration) || duration <= 0 || keyframes.length === 0) return [];
  const points: CutPoint[] = [];
  for (const kf of keyframes) {
    if (kf.time < -0.001 || kf.time > duration + 0.001) continue;
    const clamped = Math.max(0, Math.min(duration, kf.time));
    if (points.length > 0 && clamped - points[points.length - 1].time <= 1e-6) continue;
    const copySeekTime = kf.copySeekTime !== undefined && clamped === kf.time && kf.copySeekTime <= duration
      ? kf.copySeekTime
      : undefined;
    points.push({
      time: clamped,
      ...(copySeekTime !== undefined ? { copySeekTime } : {}),
      packetIndex: kf.packetIndex,
    });
  }
  if (points.length === 0) return [];
  const last = points[points.length - 1];
  if (duration - last.time > 0.001) {
    points.push({ time: duration, isEnd: true });
  } else {
    last.isEnd = true;
  }
  return points;
};

/**
 * Select a visually distinct subset of cut-point timestamps to render as tick marks along a slider
 * track with `maxMarks` spacing slots (e.g. track pixel width / minimum gap between ticks).
 *
 * Keeps every cut point when they fit cleanly, and always returns real cut-point timestamps
 * (preserving the first and last points) so long or dense videos still show clear markers without
 * rendering thousands of overlapping DOM nodes.
 */
export const selectVisibleCutPointMarks = (
  points: readonly CutPoint[],
  duration: number,
  maxMarks: number,
): { marks: number[]; isThinned: boolean } => {
  if (!Number.isFinite(duration) || duration <= 0 || points.length === 0 || maxMarks < 2) {
    return { marks: [], isThinned: points.length > 0 };
  }
  const minGap = duration / maxMarks;
  const first = points[0].time;
  const last = points[points.length - 1].time;
  const marks: number[] = [first];
  let lastKept = first;
  for (let i = 1; i < points.length - 1; i++) {
    const time = points[i].time;
    if (time - lastKept >= minGap && last - time >= minGap) {
      marks.push(time);
      lastKept = time;
    }
  }
  if (points.length > 1 && last - lastKept > 1e-6) {
    marks.push(last);
  }
  return { marks, isThinned: marks.length < points.length };
};

/** Index in [minIndex, maxIndex] whose timestamp is closest to `target` (ties prefer earlier index). */
export const nearestCutPointIndex = (
  points: readonly CutPoint[],
  target: number,
  minIndex = 0,
  maxIndex = points.length - 1,
): number => {
  let best = minIndex;
  let bestDist = Math.abs(points[minIndex].time - target);
  for (let i = minIndex + 1; i <= maxIndex; i++) {
    const dist = Math.abs(points[i].time - target);
    if (dist < bestDist - 1e-9) {
      best = i;
      bestDist = dist;
    }
  }
  return best;
};

/** Build a `Trim` (or `null` for the whole file) from valid `startIndex < endIndex` cut points. */
export const trimFromCutPoints = (
  points: readonly CutPoint[],
  startIndex: number,
  endIndex: number,
): Trim | null => {
  const startPoint = points[startIndex];
  const endPoint = points[endIndex];
  if (!startPoint || !endPoint || startIndex >= endIndex) return null;
  const startsAtFileStart = startIndex === 0 && startPoint.time <= 0.001;
  if (startsAtFileStart && endIndex === points.length - 1) return null;
  const frameCount = !endPoint.isEnd
    && startPoint.packetIndex !== undefined
    && endPoint.packetIndex !== undefined
    && endPoint.packetIndex > startPoint.packetIndex
    ? endPoint.packetIndex - startPoint.packetIndex
    : undefined;
  // Starting at the first keyframe needs no -ss seek (avoids -ss 0.000001 on truncated start_time files).
  const start = startsAtFileStart ? 0 : startPoint.time;
  const copyStart = !startsAtFileStart && startPoint.copySeekTime !== undefined
    ? startPoint.copySeekTime
    : undefined;
  return {
    start,
    end: endPoint.time,
    exact: true,
    ...(copyStart !== undefined ? { copyStart } : {}),
    ...(frameCount !== undefined ? { frameCount } : {}),
    ...(endPoint.isEnd ? { toEnd: true } : {}),
  };
};

/** Snap `(newStart, newEnd)` to valid IDR cut points while preserving `start < end`. */
export const snapTrimToCutPoints = (
  points: readonly CutPoint[],
  newStart: number,
  newEnd: number,
  moved?: 'start' | 'end',
): Trim | null => {
  if (points.length < 2) return null;
  const maxStart = points.length - 2;
  const maxEnd = points.length - 1;
  let startIndex: number;
  let endIndex: number;
  if (moved === 'start') {
    endIndex = nearestCutPointIndex(points, newEnd, 1, maxEnd);
    startIndex = nearestCutPointIndex(points, newStart, 0, endIndex - 1);
  } else {
    startIndex = nearestCutPointIndex(points, newStart, 0, maxStart);
    endIndex = nearestCutPointIndex(points, newEnd, startIndex + 1, maxEnd);
  }
  return trimFromCutPoints(points, startIndex, endIndex);
};

/** Step the Start or End boundary by one IDR cut point (-1 or +1). Returns null if already at the limit. */
export const stepCutPoint = (
  points: readonly CutPoint[],
  currentStart: number,
  currentEnd: number,
  side: 'start' | 'end',
  delta: -1 | 1,
): { trim: Trim | null; targetTime: number } | null => {
  if (points.length < 2) return null;
  const startIndex = nearestCutPointIndex(points, currentStart, 0, points.length - 2);
  const endIndex = nearestCutPointIndex(points, currentEnd, startIndex + 1, points.length - 1);
  const nextStart = side === 'start' ? startIndex + delta : startIndex;
  const nextEnd = side === 'end' ? endIndex + delta : endIndex;
  if (nextStart < 0 || nextEnd >= points.length || nextStart >= nextEnd) return null;
  return {
    trim: trimFromCutPoints(points, nextStart, nextEnd),
    targetTime: points[side === 'start' ? nextStart : nextEnd].time,
  };
};

/** 75.25 -> "1:15.25"; 3725 -> "1:02:05.00". */
export const formatTime = (value: number): string => {
  const safe = Math.max(0, Number.isFinite(value) ? value : 0);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor(safe % 3600 / 60);
  const secs = (safe % 60).toFixed(2).padStart(5, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
};

/** Parse "HH:MM:SS.d", "MM:SS.d", or raw seconds into seconds, or null if invalid. */
export const parseTime = (input: string): number | null => {
  const clean = input.trim();
  if (!clean) return null;
  if (/^\d+(\.\d+)?$/.test(clean)) return Number(clean);
  const parts = clean.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return nums[0] * 60 + nums[1];
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
};

/** Capture an HTMLImageElement or HTMLVideoElement rotated by `angle` degrees as a JPEG data URL. */
export const captureRotatedFrame = (
  source: HTMLImageElement | HTMLVideoElement | null,
  angle: number,
): string | null => {
  const isImg = source instanceof HTMLImageElement;
  const isVid = source instanceof HTMLVideoElement;
  const w = isImg ? source.naturalWidth : isVid ? source.videoWidth : 0;
  const h = isImg ? source.naturalHeight : isVid ? source.videoHeight : 0;
  if (!source || (!isImg && !isVid) || w <= 0 || h <= 0) return null;
  const deg = ((angle % 360) + 360) % 360;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const outW = Math.max(2, Math.round(w * cos + h * sin));
  const outH = Math.max(2, Math.round(w * sin + h * cos));
  // Cap snapshot canvas size for snappy UI updates on 4K sources.
  const scale = Math.min(1, 1280 / Math.max(outW, outH));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(outW * scale));
  canvas.height = Math.max(2, Math.round(outH * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(rad);
  ctx.drawImage(source, (-w * scale) / 2, (-h * scale) / 2, w * scale, h * scale);
  try {
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch {
    return null;
  }
};
