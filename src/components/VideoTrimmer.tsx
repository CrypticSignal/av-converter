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

/** The shortest part that can be chosen, in seconds. */
const MIN_LENGTH = 0.1;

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
  frameCaptureMode = false,
  frameTime = 0,
  onFrameTimeChange,
  allowTransform = false,
  crop = null,
  onCropChange,
  rotate = 0,
  onRotateChange,
}: VideoTrimmerProps) => {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  // The file is played straight from disk through an object URL; nothing is copied.
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);

  // What the preview found out: its duration, natural dimensions, or that it can't play.
  const [preview, setPreview] = useState<{
    url: string;
    duration?: number;
    width?: number;
    height?: number;
    failed?: boolean;
  }>({ url });
  const {
    duration: previewDuration,
    width: previewWidth,
    height: previewHeight,
    failed: previewFailed = false,
  } = preview.url === url ? preview : {};
  const updatePreview = (found: { duration?: number; width?: number; height?: number; failed?: boolean }) =>
    setPreview(previous => ({ ...(previous.url === url ? previous : {}), url, ...found }));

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

  /** Save a new part; the whole file counts as no trim. */
  const set = (newStart: number, newEnd: number) => {
    if (!duration) return;
    newStart = Math.max(0, Math.min(newStart, duration - MIN_LENGTH));
    newEnd = Math.min(duration, Math.max(newEnd, newStart + MIN_LENGTH));
    onChange(newStart <= 0 && newEnd >= duration ? null : { start: newStart, end: newEnd });
  };

  /** Show a point in the preview. */
  const seek = (time: number) => {
    const element = mediaRef.current;
    if (!element || previewFailed) return;
    element.pause();
    element.currentTime = time;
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
    if (side === 'start') {
      set(parsed, end);
      seek(Math.max(0, Math.min(parsed, duration - MIN_LENGTH)));
    } else {
      set(start, parsed);
      seek(Math.min(duration, Math.max(parsed, start + MIN_LENGTH)));
    }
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
          <div className="relative flex justify-center rounded-xl bg-black overflow-hidden">
            <video
              ref={el => { mediaRef.current = el; }}
              src={url}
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
              onError={() => updatePreview({ failed: true })}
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
        )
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
            {previewFailed && probeFailed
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
            formatValue={value => effectiveUnit === 'frame' && fps ? `f ${Math.round(value * fps)}` : formatTime(value)}
            onChange={([newStart, newEnd], activeThumb) => {
              setEditingStart(null);
              setEditingEnd(null);
              set(newStart, newEnd);
              seek(activeThumb === 0 ? newStart : newEnd);
            }}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-400">
              <span>{effectiveUnit === 'frame' ? 'Start frame' : 'Start'}</span>
              <input
                type="text"
                aria-label={effectiveUnit === 'frame' ? 'Start frame' : 'Start time'}
                value={editingStart ?? formatEndpoint(start)}
                onFocus={() => setEditingStart(formatEndpoint(start))}
                onChange={e => setEditingStart(e.target.value)}
                onBlur={e => commitInput('start', e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                className="w-24 rounded-lg border border-white/12 bg-white/[0.04] px-2 py-1 text-center font-mono text-xs text-slate-100 tabular-nums outline-none focus:border-violet-400"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-400">
              <span>{effectiveUnit === 'frame' ? 'End frame' : 'End'}</span>
              <input
                type="text"
                aria-label={effectiveUnit === 'frame' ? 'End frame' : 'End time'}
                value={editingEnd ?? formatEndpoint(end)}
                onFocus={() => setEditingEnd(formatEndpoint(end))}
                onChange={e => setEditingEnd(e.target.value)}
                onBlur={e => commitInput('end', e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                className="w-24 rounded-lg border border-white/12 bg-white/[0.04] px-2 py-1 text-center font-mono text-xs text-slate-100 tabular-nums outline-none focus:border-violet-400"
              />
            </label>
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
              <Button variant="text" onClick={() => set(mediaRef.current?.currentTime ?? 0, end)}>Set start here</Button>
              <Button variant="text" onClick={() => set(start, mediaRef.current?.currentTime ?? end)}>Set end here</Button>
            </>}
            <Button variant="text" disabled={!trim} onClick={() => onChange(null)}>Reset</Button>
          </div>
        </div>
      </> : (
        <SettingNote>
          {previewFailed && probeFailed
            ? 'The file\'s length couldn\'t be read, so it can\'t be trimmed. The whole file will be converted.'
            : 'Reading the file\'s length...'}
        </SettingNote>
      ))}
    </div>
  );
};

export default VideoTrimmer;
