/**
 * A preview of the selected video or audio file with trimming controls (two-handle slider,
 * editable Start/End timestamp inputs, and optional frame stepping when video FPS is known),
 * plus optional interactive crop and rotate tools for re-encoded video outputs.
 *
 * The preview uses the browser's own player, so it can't play every format FFmpeg reads
 * (e.g. HEVC in some browsers); the trim slider and inputs still work using ffprobe's duration.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from './Button';
import ChoiceGroup from './ChoiceGroup';
import CropOverlay from './CropOverlay';
import Slider from './Slider';
import SettingNote from './SettingNote';
import {
  resolveCropFilter,
  rotatedDimensions,
  type CropRect,
  type Trim,
} from '../utils/createFFmpegArgs';
import type { Keyframe, KeyframeProbeResult } from '../utils/probeFile';
import type { PreviewMode } from '../utils/videoPreview';

/** The shortest part that can be chosen in free-form mode, in seconds. */
const MIN_LENGTH = 0.1;
/** Don't render thousands of DOM tick marks for all-intra videos (e.g. ProRes, MJPEG). */
const MAX_VISIBLE_MARKS = 150;

export type IdrProbeState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; result: KeyframeProbeResult };

export type FallbackVideoPreviewState =
  | { status: 'preparing' }
  | { status: 'prompt' }
  | { status: 'generating'; mode: PreviewMode; percent?: number }
  | { status: 'ready'; url: string; mode: PreviewMode }
  | { status: 'cancelled' }
  | { status: 'failed' };

/** A valid lossless cut boundary: either an exact IDR frame or the end of the file (EOF). */
export interface CutPoint {
  time: number;
  /** 0-based video packet index for IDR frames; undefined for the synthetic end-of-file point. */
  packetIndex?: number;
  /** True when this point is the end of the file (so -t is omitted and no final frames are clipped). */
  isEnd?: true;
}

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
    points.push({ time: clamped, packetIndex: kf.packetIndex });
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
  if (startIndex === 0 && endIndex === points.length - 1 && startPoint.time <= 0.001) return null;
  const frameCount = !endPoint.isEnd
    && startPoint.packetIndex !== undefined
    && endPoint.packetIndex !== undefined
    && endPoint.packetIndex > startPoint.packetIndex
    ? endPoint.packetIndex - startPoint.packetIndex
    : undefined;
  return {
    start: startPoint.time,
    end: endPoint.time,
    exact: true,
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
  } else if (moved === 'end') {
    startIndex = nearestCutPointIndex(points, newStart, 0, maxStart);
    endIndex = nearestCutPointIndex(points, newEnd, startIndex + 1, maxEnd);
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

const ASPECT_PRESETS: readonly { id: string; label: string; ratio: number | null }[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
];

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

interface VideoTrimmerProps {
  file: File;
  /** Whether to show a video, audio, or still image preview element. */
  mediaKind?: 'video' | 'audio' | 'image';
  /** From ffprobe, if it has read the file. Otherwise the preview's own duration is used. */
  duration?: number;
  /** Set when ffprobe couldn't read the file, so the length is only known if the preview loads. */
  probeFailed?: boolean;
  /** Probed media dimensions (used for crop pixel readouts). */
  width?: number;
  height?: number;
  /** Probed video frame rate (enables frame-level stepping). */
  fps?: number;
  /** The chosen part, or null for the whole file. */
  trim: Trim | null;
  onChange: (trim: Trim | null) => void;
  /** Whether to offer the "Use IDR frames" lossless-cutting option (video outputs). */
  allowIdrMode?: boolean;
  useIdrFrames?: boolean;
  onUseIdrFramesChange?: (enabled: boolean) => void;
  idrState?: IdrProbeState | null;
  /** True when capturing a single frame from a video instead of trimming a range. */
  frameCaptureMode?: boolean;
  frameTime?: number;
  onFrameTimeChange?: (seconds: number) => void;
  /** Whether to offer interactive crop and rotate tools (re-encoded video or image). */
  allowTransform?: boolean;
  crop?: CropRect | null;
  onCropChange?: (crop: CropRect | null) => void;
  rotate?: number;
  onRotateChange?: (rotate: number) => void;
  /** Fallback browser-playable preview generated by FFmpeg when the native <video> element fails. */
  fallbackPreview?: FallbackVideoPreviewState | null;
  /** Called when the browser's native <video> element cannot decode the original file. */
  onNativePreviewError?: () => void;
  /** Called if a generated fallback preview URL also fails to play in <video>. */
  onFallbackPreviewError?: () => void;
  /** Request generating (or retrying) a browser-playable fallback preview. */
  onGeneratePreview?: () => void;
  /** Cancel an in-progress fallback preview generation. */
  onCancelPreview?: () => void;
}

const VideoTrimmer = ({
  file,
  mediaKind = 'video',
  duration: probedDuration,
  probeFailed,
  width,
  height,
  fps,
  trim,
  onChange,
  allowIdrMode = false,
  useIdrFrames = false,
  onUseIdrFramesChange,
  idrState = null,
  frameCaptureMode = false,
  frameTime = 0,
  onFrameTimeChange,
  allowTransform = false,
  crop = null,
  onCropChange,
  rotate = 0,
  onRotateChange,
  fallbackPreview = null,
  onNativePreviewError,
  onFallbackPreviewError,
  onGeneratePreview,
  onCancelPreview,
}: VideoTrimmerProps) => {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  // The file is played straight from disk through an object URL; nothing is copied.
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);

  // Track native <video> decode failure separately from any generated fallback preview URL,
  // so transitioning between fallback states (e.g. remux -> transcode) never retries the dead native URL.
  const [nativeFailedUrl, setNativeFailedUrl] = useState<string | null>(null);
  const nativeFailed = nativeFailedUrl === url;
  const fallbackReady = mediaKind === 'video' && fallbackPreview?.status === 'ready';
  const activeUrl = fallbackReady ? fallbackPreview.url : url;

  // What the active preview found out: its duration, natural dimensions, or that it can't play.
  const [preview, setPreview] = useState<{
    url: string;
    duration?: number;
    width?: number;
    height?: number;
    failed?: boolean;
  }>({ url: activeUrl });
  const {
    duration: previewDuration,
    width: previewWidth,
    height: previewHeight,
    failed: activePreviewFailed = false,
  } = preview.url === activeUrl ? preview : {};
  const previewFailed = mediaKind === 'video'
    ? (fallbackReady ? activePreviewFailed : nativeFailed || fallbackPreview !== null)
    : activePreviewFailed;
  const previewPending = mediaKind === 'video'
    && (fallbackPreview?.status === 'preparing' || fallbackPreview?.status === 'generating');
  const updatePreview = (found: { duration?: number; width?: number; height?: number; failed?: boolean }) =>
    setPreview(previous => ({ ...(previous.url === activeUrl ? previous : {}), url: activeUrl, ...found }));

  const [trimUnit, setTrimUnit] = useState<'time' | 'frame'>('time');
  const [cropMode, setCropMode] = useState(false);
  const [rotateMode, setRotateMode] = useState(false);
  const [cropAspect, setCropAspect] = useState('free');
  const [frozenFrameUrl, setFrozenFrameUrl] = useState<string | null>(null);
  // Draft strings while editing the Start/End or Frame timestamp text boxes directly.
  const [editingStart, setEditingStart] = useState<string | null>(null);
  const [editingEnd, setEditingEnd] = useState<string | null>(null);
  const [editingFrame, setEditingFrame] = useState<string | null>(null);

  const duration = probedDuration ?? previewDuration;
  const naturalWidth = width ?? previewWidth;
  const naturalHeight = height ?? previewHeight;
  const start = trim?.start ?? 0;
  const end = trim?.end ?? duration ?? 0;

  const isVisual = mediaKind === 'video' || mediaKind === 'image';
  const canFrameStep = Boolean(fps && fps > 0 && mediaKind === 'video' && !frameCaptureMode);
  const effectiveUnit = canFrameStep ? trimUnit : 'time';
  const showCropMode = allowTransform && isVisual && !previewFailed && cropMode;
  const showRotateMode = allowTransform && isVisual && !previewFailed && rotateMode;

  const cutPoints = useMemo(
    () => (useIdrFrames && idrState?.status === 'ready' && duration
      ? buildCutPoints(idrState.result.keyframes, duration)
      : []),
    [useIdrFrames, idrState, duration],
  );
  const idrLoading = useIdrFrames && idrState?.status === 'loading';
  const idrActive = useIdrFrames && cutPoints.length >= 2;
  const idrMarks = useMemo(
    () => (idrActive && cutPoints.length <= MAX_VISIBLE_MARKS ? cutPoints.map(point => point.time) : undefined),
    [idrActive, cutPoints],
  );
  const currentStartIndex = idrActive ? nearestCutPointIndex(cutPoints, start, 0, cutPoints.length - 2) : 0;
  const currentEndIndex = idrActive ? nearestCutPointIndex(cutPoints, end, currentStartIndex + 1, cutPoints.length - 1) : 0;

  const rotatedDims = rotatedDimensions(naturalWidth, naturalHeight, rotate);
  const activeAspectRatio = ASPECT_PRESETS.find(preset => preset.id === cropAspect)?.ratio ?? null;
  const activeCropFilter = resolveCropFilter(crop, naturalWidth, naturalHeight, rotate);
  const hasCrop = Boolean(activeCropFilter);

  /** Capture the current video frame or image rotated by `angle` so CropOverlay aligns with it. */
  const captureFrame = useCallback((angle: number) => {
    const source = mediaKind === 'image' ? imageRef.current : mediaRef.current;
    const isImg = source instanceof HTMLImageElement;
    const isVid = source instanceof HTMLVideoElement;
    const w = isImg ? source.naturalWidth : isVid ? source.videoWidth : 0;
    const h = isImg ? source.naturalHeight : isVid ? source.videoHeight : 0;
    if (!source || (!isImg && !isVid) || w <= 0 || h <= 0) {
      setFrozenFrameUrl(null);
      return;
    }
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
    if (!ctx) return;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(rad);
    ctx.drawImage(source, (-w * scale) / 2, (-h * scale) / 2, w * scale, h * scale);
    try {
      setFrozenFrameUrl(canvas.toDataURL('image/jpeg', 0.85));
    } catch {
      setFrozenFrameUrl(null);
    }
  }, [mediaKind]);

  /** Save a new part; the whole file counts as no trim. Returns the resolved timestamp of the moved side. */
  const set = (newStart: number, newEnd: number, moved?: 'start' | 'end'): number | null => {
    if (!duration || idrLoading) return null;
    if (idrActive) {
      const snapped = snapTrimToCutPoints(cutPoints, newStart, newEnd, moved);
      onChange(snapped);
      const effectiveStart = snapped?.start ?? 0;
      const effectiveEnd = snapped?.end ?? duration;
      return moved === 'end' ? effectiveEnd : effectiveStart;
    }
    newStart = Math.max(0, Math.min(newStart, duration - MIN_LENGTH));
    newEnd = Math.min(duration, Math.max(newEnd, newStart + MIN_LENGTH));
    onChange(newStart <= 0 && newEnd >= duration ? null : { start: newStart, end: newEnd });
    return moved === 'end' ? newEnd : newStart;
  };

  /** Show a point in the preview. */
  const seek = (time: number) => {
    const element = mediaRef.current;
    if (!element || previewFailed) return;
    element.pause();
    element.currentTime = time;
  };

  const stepIdr = (side: 'start' | 'end', delta: -1 | 1) => {
    if (!idrActive) return;
    const stepped = stepCutPoint(cutPoints, start, end, side, delta);
    if (!stepped) return;
    setEditingStart(null);
    setEditingEnd(null);
    onChange(stepped.trim);
    seek(stepped.targetTime);
  };

  const formatEndpoint = (value: number) =>
    effectiveUnit === 'frame' && fps ? String(Math.round(value * fps)) : formatTime(value);

  const commitInput = (side: 'start' | 'end', raw: string) => {
    if (side === 'start') setEditingStart(null);
    else setEditingEnd(null);
    if (!duration) return;
    let parsed: number | null;
    if (effectiveUnit === 'frame' && fps) {
      const frame = Number(raw.trim());
      parsed = Number.isFinite(frame) && frame >= 0 ? frame / fps : null;
    } else {
      parsed = parseTime(raw);
    }
    if (parsed === null) return;
    const target = side === 'start' ? set(parsed, end, 'start') : set(start, parsed, 'end');
    if (target !== null) seek(target);
  };

  const toggleCrop = () => {
    if (!cropMode) {
      if (!crop && onCropChange) onCropChange({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
      setCropMode(true);
      captureFrame(rotate);
    } else {
      setCropMode(false);
      if (!rotateMode) setFrozenFrameUrl(null);
    }
  };

  const resetCrop = () => {
    onCropChange?.(null);
    setCropAspect('free');
    setCropMode(false);
    if (!rotateMode) setFrozenFrameUrl(null);
  };

  const applyAspect = (id: string) => {
    setCropAspect(id);
    const preset = ASPECT_PRESETS.find(item => item.id === id);
    if (!preset?.ratio || !rotatedDims || !onCropChange) return;
    const frameRatio = rotatedDims.width / rotatedDims.height;
    const targetNormRatio = preset.ratio / frameRatio;
    let w = 0.85;
    let h = w / targetNormRatio;
    if (h > 0.85) {
      h = 0.85;
      w = h * targetNormRatio;
    }
    onCropChange({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
  };

  const toggleRotate = () => {
    const next = !rotateMode;
    setRotateMode(next);
    if (next) captureFrame(rotate);
    else if (!cropMode) setFrozenFrameUrl(null);
  };

  const updateRotate = (nextAngle: number) => {
    const clamped = Math.max(-180, Math.min(180, Math.round(nextAngle)));
    onRotateChange?.(clamped);
    if (showCropMode || showRotateMode) captureFrame(clamped);
  };

  const stepSize = effectiveUnit === 'frame' && fps ? 1 / fps : 0.01;
  const isEditingFrame = (showCropMode || showRotateMode) && Boolean(frozenFrameUrl);

  return (
    <div className="text-left">
      {/* Crop & Rotate toolbar for re-encoded video or image outputs */}
      {allowTransform && isVisual && !previewFailed && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={showCropMode || hasCrop ? 'primary' : 'outline'}
              onClick={toggleCrop}
              className="py-1.5 px-3.5 text-xs"
            >
              {showCropMode ? 'Done cropping' : hasCrop ? 'Edit crop' : 'Crop'}
            </Button>
            <Button
              variant={showRotateMode || rotate !== 0 ? 'primary' : 'outline'}
              onClick={toggleRotate}
              className="py-1.5 px-3.5 text-xs"
            >
              {rotate !== 0 ? `Rotate (${rotate}°)` : 'Rotate'}
            </Button>
          </div>
          {(hasCrop || rotate !== 0) && (
            <div className="flex items-center gap-2 text-xs text-slate-400">
              {hasCrop && <Button variant="text" onClick={resetCrop} className="text-xs px-2 py-0.5">Reset crop</Button>}
              {rotate !== 0 && <Button variant="text" onClick={() => updateRotate(0)} className="text-xs px-2 py-0.5">Reset rotate</Button>}
            </div>
          )}
        </div>
      )}

      {/* Preview player */}
      {!previewFailed ? (
        mediaKind === 'audio' ? (
          <audio
            ref={el => { mediaRef.current = el; }}
            src={url}
            controls
            preload="metadata"
            className="w-full"
            onLoadedMetadata={event => {
              const value = event.currentTarget.duration;
              if (Number.isFinite(value) && value > 0) updatePreview({ duration: value });
            }}
            onError={() => updatePreview({ failed: true })}
            onPlay={event => {
              const element = event.currentTarget;
              if (element.currentTime < start || element.currentTime >= end - 0.05) element.currentTime = start;
            }}
            onTimeUpdate={event => {
              const element = event.currentTarget;
              if (!element.paused && element.currentTime >= end) {
                element.pause();
                element.currentTime = end;
              }
            }}
          />
        ) : mediaKind === 'image' ? (
          <div className="relative flex justify-center rounded-xl bg-black/50 overflow-hidden p-1">
            <div className="relative inline-block max-h-80 max-w-full">
              <img
                ref={imageRef}
                src={isEditingFrame && frozenFrameUrl ? frozenFrameUrl : url}
                alt={file.name}
                className="block max-h-80 max-w-full rounded-lg object-contain select-none"
                draggable={false}
                onLoad={event => {
                  const el = event.currentTarget;
                  if (!isEditingFrame && el.naturalWidth > 0 && el.naturalHeight > 0) {
                    updatePreview({ width: el.naturalWidth, height: el.naturalHeight });
                  }
                }}
                onError={() => updatePreview({ failed: true })}
              />
              {showCropMode && crop && onCropChange && (
                <CropOverlay
                  crop={crop}
                  onChange={onCropChange}
                  naturalWidth={rotatedDims?.width}
                  naturalHeight={rotatedDims?.height}
                  aspectRatio={activeAspectRatio}
                />
              )}
            </div>
          </div>
        ) : (
          <div>
            <div className="relative flex justify-center rounded-xl bg-black overflow-hidden">
              <video
                key={activeUrl}
                ref={el => { mediaRef.current = el; }}
                src={activeUrl}
                controls={!(showCropMode || showRotateMode)}
                playsInline
                preload="metadata"
                className={`w-full max-h-80 rounded-xl bg-black ${isEditingFrame ? 'invisible' : ''}`}
                onLoadedMetadata={event => {
                  const el = event.currentTarget;
                  const value = el.duration;
                  updatePreview({
                    ...(Number.isFinite(value) && value > 0 ? { duration: value } : {}),
                    ...(el.videoWidth > 0 && el.videoHeight > 0 ? { width: el.videoWidth, height: el.videoHeight } : {}),
                  });
                }}
                onSeeked={event => {
                  if (frameCaptureMode && onFrameTimeChange) {
                    onFrameTimeChange(event.currentTarget.currentTime);
                  }
                  if (showCropMode || showRotateMode) captureFrame(rotate);
                }}
                onError={() => {
                  if (fallbackReady) {
                    updatePreview({ failed: true });
                    onFallbackPreviewError?.();
                  } else {
                    setNativeFailedUrl(url);
                    updatePreview({ failed: true });
                    onNativePreviewError?.();
                  }
                }}
                onPlay={event => {
                  if (frameCaptureMode) return;
                  const element = event.currentTarget;
                  if (element.currentTime < start || element.currentTime >= end - 0.05) element.currentTime = start;
                }}
                onTimeUpdate={event => {
                  const element = event.currentTarget;
                  if (frameCaptureMode) {
                    onFrameTimeChange?.(element.currentTime);
                    return;
                  }
                  if (!element.paused && element.currentTime >= end) {
                    element.pause();
                    element.currentTime = end;
                  }
                }}
              />

              {isEditingFrame && frozenFrameUrl && (
                <div className="absolute inset-0 flex items-center justify-center bg-black">
                  <div className="relative inline-block max-h-80 max-w-full">
                    <img
                      src={frozenFrameUrl}
                      alt="Current video frame"
                      className="block max-h-80 max-w-full object-contain select-none"
                      draggable={false}
                    />
                    {showCropMode && crop && onCropChange && (
                      <CropOverlay
                        crop={crop}
                        onChange={onCropChange}
                        naturalWidth={rotatedDims?.width}
                        naturalHeight={rotatedDims?.height}
                        aspectRatio={activeAspectRatio}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
            {fallbackReady && (
              <p className="mt-2 text-xs text-slate-400">
                {fallbackPreview.mode === 'remux'
                  ? 'Remuxed for browser preview — your original file will be used for conversion.'
                  : 'Transcoded for browser preview — your original file will be used for conversion.'}
              </p>
            )}
          </div>
        )
      ) : mediaKind === 'video' && fallbackPreview?.status === 'preparing' ? (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-4 flex items-center gap-2.5 text-sm text-slate-300"
        >
          <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" aria-hidden="true" />
          <span>Preparing browser preview…</span>
        </div>
      ) : mediaKind === 'video' && fallbackPreview?.status === 'generating' ? (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 text-sm text-slate-200">
              <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" aria-hidden="true" />
              <span>
                {fallbackPreview.mode === 'remux'
                  ? 'Remuxing video for browser preview…'
                  : 'Generating video preview for browser playback…'}
              </span>
            </div>
            <div className="flex items-center gap-3">
              {fallbackPreview.percent !== undefined && (
                <span className="text-xs font-semibold gradient-text tabular-nums">
                  {Math.round(fallbackPreview.percent)}%
                </span>
              )}
              {onCancelPreview && (
                <Button variant="outline" onClick={onCancelPreview} className="px-2.5 py-1 text-xs">
                  Cancel
                </Button>
              )}
            </div>
          </div>
          <div
            role="progressbar"
            aria-label="Preview generation progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={fallbackPreview.percent === undefined ? undefined : Math.round(fallbackPreview.percent)}
            className="h-1.5 overflow-hidden rounded-full bg-white/[0.08]"
          >
            <div
              className={`h-full rounded-full bg-linear-to-r from-violet-500 to-cyan-400 ${
                fallbackPreview.percent === undefined ? 'progress-indeterminate w-2/5' : 'transition-[width] duration-300 ease-out'
              }`}
              style={fallbackPreview.percent === undefined ? undefined : { width: `${Math.min(100, Math.max(0, fallbackPreview.percent))}%` }}
            />
          </div>
          <p className="text-xs text-slate-400">
            Your original file will still be used for conversion.
          </p>
        </div>
      ) : mediaKind === 'video' && onGeneratePreview && (
        fallbackPreview?.status === 'prompt'
        || fallbackPreview?.status === 'cancelled'
        || fallbackPreview?.status === 'failed'
      ) ? (
        <div className="rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs leading-relaxed text-slate-300 flex-1 min-w-48">
            {fallbackPreview.status === 'failed'
              ? 'Couldn\'t generate a browser preview for this video, but you can still choose the part to convert.'
              : fallbackPreview.status === 'cancelled'
                ? 'Preview generation cancelled. You can still trim with the slider, or generate a preview anytime.'
                : 'This browser can\'t play this video directly. Generate a preview with audio to play and trim it — your original file will still be used for conversion.'}
          </p>
          <Button variant="outline" onClick={onGeneratePreview} className="px-3 py-1.5 text-xs shrink-0">
            {fallbackPreview.status === 'failed' ? 'Try again' : 'Generate video preview'}
          </Button>
        </div>
      ) : (
        <SettingNote>
          {mediaKind === 'image'
            ? 'This browser can\'t preview this image format, but FFmpeg can still convert it.'
            : 'This browser can\'t preview this file, but you can still choose the part to convert.'}
        </SettingNote>
      )}

      {/* Crop aspect ratio bar */}
      {showCropMode && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-2.5 text-xs">
          <span className="text-slate-400 mr-1">Aspect</span>
          {ASPECT_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              onClick={() => applyAspect(preset.id)}
              className={`rounded-full px-2.5 py-1 font-medium transition-colors ${
                cropAspect === preset.id
                  ? 'bg-violet-500 text-white'
                  : 'bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}

      {/* Rotate controls */}
      {showRotateMode && (
        <div className="mt-3 rounded-xl bg-white/[0.03] ring-1 ring-white/10 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-300">Rotation angle</span>
            <div className="flex items-center gap-1.5">
              <Button variant="outline" onClick={() => updateRotate(rotate - 90)} className="px-2.5 py-1 text-xs">
                −90°
              </Button>
              <Button variant="outline" onClick={() => updateRotate(rotate + 90)} className="px-2.5 py-1 text-xs">
                +90°
              </Button>
              <span className="w-12 text-right font-mono text-xs text-slate-200 tabular-nums">{rotate}°</span>
            </div>
          </div>
          <Slider
            value={rotate}
            min={-180}
            max={180}
            step={1}
            largeStep={15}
            formatValue={v => `${v}°`}
            getAriaLabel={() => 'Rotation angle'}
            onChange={value => updateRotate(value)}
          />
        </div>
      )}

      {/* Single-frame picker when converting a video to an image */}
      {mediaKind === 'video' && frameCaptureMode && (
        duration ? (
          <div className="mt-5 space-y-3">
            <div role="group" aria-label="Frame timestamp" className="px-2">
              <Slider
                getAriaLabel={() => 'Frame timestamp'}
                value={Math.min(duration, Math.max(0, frameTime))}
                min={0}
                max={duration}
                step={fps && fps > 0 ? 1 / fps : 0.05}
                largeStep={duration / 20}
                formatValue={formatTime}
                onChange={value => {
                  setEditingFrame(null);
                  onFrameTimeChange?.(value);
                  seek(value);
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
              <label className="inline-flex items-center gap-2">
                <span>Capture frame at</span>
                <input
                  type="text"
                  aria-label="Capture frame timestamp"
                  value={editingFrame ?? formatTime(frameTime)}
                  onFocus={() => setEditingFrame(formatTime(frameTime))}
                  onChange={e => setEditingFrame(e.target.value)}
                  onBlur={e => {
                    const parsed = parseTime(e.target.value);
                    setEditingFrame(null);
                    if (parsed !== null) {
                      const clamped = Math.max(0, Math.min(duration, parsed));
                      onFrameTimeChange?.(clamped);
                      seek(clamped);
                    }
                  }}
                  onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  className="w-24 rounded-lg border border-white/12 bg-white/[0.04] px-2 py-1 text-center font-mono text-xs text-slate-100 tabular-nums outline-none focus:border-violet-400"
                />
              </label>
              <span>Scrub the video or drag the slider to pick the frame to save.</span>
            </div>
          </div>
        ) : (
          <SettingNote>
            {previewFailed && !previewPending && probeFailed
              ? 'The video\'s length couldn\'t be read. The first frame will be captured.'
              : 'Reading the video\'s length...'}
          </SettingNote>
        )
      )}

      {/* Trim slider & exact timestamp inputs (for audio & video outputs, not still images or frame capture) */}
      {mediaKind !== 'image' && !frameCaptureMode && (duration ? <>
        <div role="group" aria-label="Part to convert" className="mt-7 mb-2 px-2">
          <Slider
            getAriaLabel={index => (index === 0 ? 'Start' : 'End')}
            value={[start, end] as const}
            min={0}
            max={duration}
            step={stepSize}
            largeStep={effectiveUnit === 'frame' && fps ? 10 / fps : duration / 10}
            marks={idrMarks}
            formatValue={value => effectiveUnit === 'frame' && fps ? `f ${Math.round(value * fps)}` : formatTime(value)}
            onChange={([newStart, newEnd], activeThumb) => {
              setEditingStart(null);
              setEditingEnd(null);
              const target = set(newStart, newEnd, activeThumb === 0 ? 'start' : 'end');
              if (target !== null) seek(target);
            }}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 text-xs text-slate-400">
              <label className="inline-flex items-center gap-1.5">
                <span>{effectiveUnit === 'frame' ? 'Start frame' : 'Start'}</span>
                <input
                  type="text"
                  aria-label={effectiveUnit === 'frame' ? 'Start frame' : 'Start time'}
                  value={editingStart ?? formatEndpoint(start)}
                  onFocus={() => setEditingStart(formatEndpoint(start))}
                  onChange={e => setEditingStart(e.target.value)}
                  onBlur={e => commitInput('start', e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    else if (idrActive && e.key === 'ArrowUp') { e.preventDefault(); stepIdr('start', 1); }
                    else if (idrActive && e.key === 'ArrowDown') { e.preventDefault(); stepIdr('start', -1); }
                  }}
                  className="w-24 rounded-lg border border-white/12 bg-white/[0.04] px-2 py-1 text-center font-mono text-xs text-slate-100 tabular-nums outline-none focus:border-violet-400"
                />
              </label>
              {idrActive && (
                <span className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-label="Previous start IDR frame"
                    disabled={currentStartIndex <= 0}
                    onClick={() => stepIdr('start', -1)}
                    className="rounded-md border border-white/12 bg-white/[0.04] px-1.5 py-0.5 font-mono text-xs text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    aria-label="Next start IDR frame"
                    disabled={currentStartIndex >= currentEndIndex - 1}
                    onClick={() => stepIdr('start', 1)}
                    className="rounded-md border border-white/12 bg-white/[0.04] px-1.5 py-0.5 font-mono text-xs text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ›
                  </button>
                </span>
              )}
            </div>

            <div className="inline-flex items-center gap-1 text-xs text-slate-400">
              <label className="inline-flex items-center gap-1.5">
                <span>{effectiveUnit === 'frame' ? 'End frame' : 'End'}</span>
                <input
                  type="text"
                  aria-label={effectiveUnit === 'frame' ? 'End frame' : 'End time'}
                  value={editingEnd ?? formatEndpoint(end)}
                  onFocus={() => setEditingEnd(formatEndpoint(end))}
                  onChange={e => setEditingEnd(e.target.value)}
                  onBlur={e => commitInput('end', e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    else if (idrActive && e.key === 'ArrowUp') { e.preventDefault(); stepIdr('end', 1); }
                    else if (idrActive && e.key === 'ArrowDown') { e.preventDefault(); stepIdr('end', -1); }
                  }}
                  className="w-24 rounded-lg border border-white/12 bg-white/[0.04] px-2 py-1 text-center font-mono text-xs text-slate-100 tabular-nums outline-none focus:border-violet-400"
                />
              </label>
              {idrActive && (
                <span className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-label="Previous end IDR frame"
                    disabled={currentEndIndex <= currentStartIndex + 1}
                    onClick={() => stepIdr('end', -1)}
                    className="rounded-md border border-white/12 bg-white/[0.04] px-1.5 py-0.5 font-mono text-xs text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    aria-label="Next end IDR frame"
                    disabled={currentEndIndex >= cutPoints.length - 1}
                    onClick={() => stepIdr('end', 1)}
                    className="rounded-md border border-white/12 bg-white/[0.04] px-1.5 py-0.5 font-mono text-xs text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ›
                  </button>
                </span>
              )}
            </div>

            <span className="text-xs text-slate-400">
              Length <strong className="font-mono text-slate-200">{formatTime(end - start)}</strong>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canFrameStep && (
              <ChoiceGroup
                ariaLabel="Trim unit"
                name="trim_unit"
                value={trimUnit}
                onChange={setTrimUnit}
                options={[['time', 'Time'], ['frame', 'Frames']]}
                className="my-0 [&_label]:px-2.5 [&_label]:py-1 [&_label]:text-xs"
              />
            )}
            {!previewFailed && <>
              <Button
                variant="text"
                disabled={idrLoading}
                onClick={() => {
                  const target = set(mediaRef.current?.currentTime ?? 0, end, 'start');
                  if (idrActive && target !== null) seek(target);
                }}
              >
                Set start here
              </Button>
              <Button
                variant="text"
                disabled={idrLoading}
                onClick={() => {
                  const target = set(start, mediaRef.current?.currentTime ?? end, 'end');
                  if (idrActive && target !== null) seek(target);
                }}
              >
                Set end here
              </Button>
            </>}
            <Button variant="text" disabled={!trim} onClick={() => onChange(null)}>Reset</Button>
          </div>
        </div>

        {/* Strict IDR-frame trimming toggle for video outputs */}
        {allowIdrMode && mediaKind === 'video' && (
          <div className="mt-3 border-t border-white/[0.06] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-slate-300 hover:text-white">
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={useIdrFrames}
                  onChange={event => onUseIdrFramesChange?.(event.target.checked)}
                />
                Use IDR frames
              </label>

              {useIdrFrames && idrState?.status === 'loading' && (
                <span className="inline-flex items-center gap-2 text-xs text-slate-400">
                  <span className="h-3 w-3 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" aria-hidden="true" />
                  Finding IDR frames…
                </span>
              )}

              {useIdrFrames && idrState?.status === 'ready' && idrState.result.keyframes.length > 0 && (
                <span className="text-xs text-slate-400 tabular-nums">
                  {idrState.result.keyframes.length} {idrState.result.keyframes.length === 1 ? 'IDR frame' : 'IDR frames'}
                  {idrState.result.excludedNonIdrCount > 0 && (
                    <> · {idrState.result.excludedNonIdrCount} non-IDR skipped</>
                  )}
                </span>
              )}
            </div>

            {useIdrFrames && idrState?.status === 'failed' && (
              <p className="mt-2 text-xs text-amber-300">
                Couldn&apos;t read IDR frames for this file. Uncheck &ldquo;Use IDR frames&rdquo; to trim freely.
              </p>
            )}

            {useIdrFrames && idrState?.status === 'ready' && idrState.result.keyframes.length === 0 && (
              <p className="mt-2 text-xs text-amber-300">
                No IDR frames were found in this video.
              </p>
            )}

            {useIdrFrames && idrState?.status === 'ready' && idrState.result.keyframes.length === 1 && (
              <p className="mt-2 text-xs text-amber-300">
                {idrState.result.excludedNonIdrCount > 0
                  ? `Only 1 IDR frame was found (at the start); ${idrState.result.excludedNonIdrCount} non-IDR open-GOP keyframes were skipped, so this video can't be trimmed losslessly.`
                  : 'Only 1 IDR frame was found (at the start), so this video can\'t be trimmed without re-encoding.'}
              </p>
            )}

            {useIdrFrames && idrState?.status === 'ready' && idrState.result.keyframes.length >= 2 && (
              <p className="mt-2 text-xs leading-relaxed text-slate-400">
                Start and end snap to exact IDR frames (or the end of the video) for frame-exact trimming without re-encoding.
              </p>
            )}
          </div>
        )}
      </> : (
        <SettingNote>
          {previewFailed && !previewPending && probeFailed
            ? 'The file\'s length couldn\'t be read, so it can\'t be trimmed. The whole file will be converted.'
            : 'Reading the file\'s length...'}
        </SettingNote>
      ))}
    </div>
  );
};

export default VideoTrimmer;
