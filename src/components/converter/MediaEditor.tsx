/**
 * A preview of the selected video, audio, or image file with trimming controls (two-handle
 * slider, editable Start/End timestamp inputs, and optional frame stepping when video FPS is
 * known), plus optional interactive crop and rotate tools for re-encoded video or image outputs.
 *
 * The preview uses the browser's own player, so it can't play every format FFmpeg reads
 * (e.g. HEVC in some browsers); the trim slider and inputs still work using ffprobe's duration.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from '../ui/Button';
import ChoiceGroup from '../ui/ChoiceGroup';
import CropOverlay from './CropOverlay';
import Slider from '../ui/Slider';
import ProgressBar from '../ui/ProgressBar';
import SettingNote from '../ui/SettingNote';
import VideoPreviewFallback, { type FallbackVideoPreviewState } from './VideoPreviewFallback';
import {
  resolveCropFilter,
  rotatedDimensions,
  type CropRect,
  type Trim,
} from '../../ffmpeg/createFFmpegArgs';
import type { KeyframeProbeProgress, KeyframeProbeResult } from '../../ffmpeg/probeFile';
import {
  ASPECT_PRESETS,
  buildCutPoints,
  captureRotatedFrame,
  formatTime,
  nearestCutPointIndex,
  parseTime,
  selectVisibleCutPointMarks,
  snapTrimToCutPoints,
  stepCutPoint,
} from '../../ffmpeg/trimUtils';

export type { FallbackVideoPreviewState };

/** The shortest part that can be chosen in free-form mode, in seconds. */
const MIN_LENGTH = 0.1;
/** Don't render thousands of DOM tick marks for all-intra videos (e.g. ProRes, MJPEG). */
const MAX_VISIBLE_MARKS = 150;
/** Minimum center-to-center pixel gap between rendered tick marks so dense keyframes stay legible. */
const MIN_MARK_SPACING_PX = 5;

export type IdrProbeState =
  | { status: 'loading'; waitingForPreview?: boolean; progress?: KeyframeProbeProgress }
  | { status: 'failed' }
  | { status: 'ready'; result: KeyframeProbeResult };

const TIMESTAMP_INPUT_CLASS =
  'h-8 w-24 rounded-lg border border-edge bg-terminal px-2 text-center font-mono text-xs text-fg tabular-nums outline-none transition hover:border-edge-hover focus:border-accent-bright focus:ring-2 focus:ring-accent-bright/20';

const IDR_STEP_BUTTON_CLASS =
  'h-8 w-6 grid place-items-center rounded-md border border-edge bg-surface-elevated font-mono text-xs text-fg transition hover:bg-[#1B241E] hover:border-edge-hover disabled:cursor-not-allowed disabled:bg-disabled-bg disabled:text-fg-disabled disabled:border-edge-subtle cursor-pointer';

interface TrimEndpointInputProps {
  side: 'start' | 'end';
  unit: 'time' | 'frame';
  formattedValue: string;
  draft: string | null;
  onDraftChange: (value: string | null) => void;
  onCommit: (raw: string) => void;
  isIdrActive: boolean;
  canStepPrev: boolean;
  canStepNext: boolean;
  onStepIdr: (delta: -1 | 1) => void;
}

/** Editable Start or End trim timestamp/frame box with optional IDR-frame step buttons. */
const TrimEndpointInput = ({
  side,
  unit,
  formattedValue,
  draft,
  onDraftChange,
  onCommit,
  isIdrActive,
  canStepPrev,
  canStepNext,
  onStepIdr,
}: TrimEndpointInputProps) => {
  const title = side === 'start' ? 'Start' : 'End';
  return (
    <div className="inline-flex items-center gap-1 text-xs text-fg-secondary">
      <label className="inline-flex items-center gap-1.5">
        <span>{unit === 'frame' ? `${title} frame` : title}</span>
        <input
          type="text"
          aria-label={unit === 'frame' ? `${title} frame` : `${title} time`}
          value={draft ?? formattedValue}
          onFocus={() => onDraftChange(formattedValue)}
          onChange={e => onDraftChange(e.target.value)}
          onBlur={e => onCommit(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (isIdrActive && e.key === 'ArrowUp') { e.preventDefault(); onStepIdr(1); }
            else if (isIdrActive && e.key === 'ArrowDown') { e.preventDefault(); onStepIdr(-1); }
          }}
          className={TIMESTAMP_INPUT_CLASS}
        />
      </label>
      {isIdrActive && (
        <span className="inline-flex items-center gap-0.5">
          <button
            type="button"
            aria-label={`Previous ${side} IDR frame`}
            disabled={!canStepPrev}
            onClick={() => onStepIdr(-1)}
            className={IDR_STEP_BUTTON_CLASS}
          >
            ‹
          </button>
          <button
            type="button"
            aria-label={`Next ${side} IDR frame`}
            disabled={!canStepNext}
            onClick={() => onStepIdr(1)}
            className={IDR_STEP_BUTTON_CLASS}
          >
            ›
          </button>
        </span>
      )}
    </div>
  );
};

interface IdrControlsProps {
  useIdrFrames: boolean;
  onUseIdrFramesChange?: (enabled: boolean) => void;
  idrProbeState: IdrProbeState | null;
  areMarksThinned?: boolean;
}

/** Strict IDR-frame trimming toggle and probe status readout. */
const IdrControls = ({ useIdrFrames, onUseIdrFramesChange, idrProbeState, areMarksThinned = false }: IdrControlsProps) => {
  const probeResult = useIdrFrames && idrProbeState?.status === 'ready' ? idrProbeState.result : null;
  const unit = probeResult?.strictIdrChecked ? 'IDR frame' : 'keyframe';
  const loading = useIdrFrames && idrProbeState?.status === 'loading' ? idrProbeState : null;
  return (
    <div className="mt-3 border-t border-edge-subtle pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-fg-secondary hover:text-fg">
          <input
            type="checkbox"
            className="checkbox"
            checked={useIdrFrames}
            onChange={event => onUseIdrFramesChange?.(event.target.checked)}
          />
          Use IDR frames / keyframes
        </label>

        {loading && (
          <span className="text-xs text-fg-secondary tabular-nums">
            {loading.waitingForPreview
              ? 'Waiting for video preview to finish…'
              : loading.progress?.phase === 'idr' && loading.progress.total
                ? `Checking IDR frames (${loading.progress.checked ?? 0}/${loading.progress.total})… ${loading.progress.percent ?? 0}%`
                : 'Scanning video packets…'}
          </span>
        )}

        {probeResult && probeResult.keyframes.length > 0 && (
          <span className="text-xs text-fg-secondary tabular-nums">
            {probeResult.keyframes.length} {probeResult.keyframes.length === 1 ? unit : `${unit}s`}
            {probeResult.excludedNonIdrCount > 0 && (
              <> · {probeResult.excludedNonIdrCount} non-IDR skipped</>
            )}
          </span>
        )}
      </div>

      {loading && !loading.waitingForPreview && (
        <ProgressBar
          percent={loading.progress?.phase === 'idr' ? loading.progress.percent : undefined}
          label="Finding IDR frames / keyframes"
          className="mt-2 h-2"
        />
      )}

      {useIdrFrames && idrProbeState?.status === 'failed' && (
        <p className="mt-2 text-xs text-amber-300">
          Couldn&apos;t read IDR frames / keyframes for this file. Uncheck &ldquo;Use IDR frames / keyframes&rdquo; to trim freely.
        </p>
      )}

      {probeResult && probeResult.keyframes.length === 0 && (
        <p className="mt-2 text-xs text-amber-300">
          No {unit}s were found in this video.
        </p>
      )}

      {probeResult && probeResult.keyframes.length === 1 && (
        <p className="mt-2 text-xs text-amber-300">
          {probeResult.excludedNonIdrCount > 0
            ? `Only 1 IDR frame was found (at the start); ${probeResult.excludedNonIdrCount} non-IDR open-GOP keyframes were skipped, so this video can't be trimmed losslessly.`
            : `Only 1 ${unit} was found (at the start), so this video can't be trimmed without re-encoding.`}
        </p>
      )}

      {probeResult && probeResult.keyframes.length >= 2 && (
        <p className="mt-2 text-xs leading-relaxed text-fg-muted">
          Start and end snap to exact {unit}s (or the end of the video) for frame-exact trimming without re-encoding.
          {areMarksThinned && (
            <> Showing a subset of markers on the slider — use ‹ and › to step one {unit} at a time.</>
          )}
        </p>
      )}
    </div>
  );
};

export interface ElementMediaMeta {
  duration?: number;
  width?: number;
  height?: number;
}

interface MediaEditorProps {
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
  /** Called when the browser's preview element reads duration or natural dimensions (fallback if ffprobe fails). */
  onMediaMeta?: (meta: ElementMediaMeta) => void;
  /** The chosen part, or null for the whole file. */
  trim: Trim | null;
  onChange: (trim: Trim | null) => void;
  /** Whether to offer the "Use IDR frames / keyframes" lossless-cutting option (video outputs). */
  allowIdrMode?: boolean;
  useIdrFrames?: boolean;
  onUseIdrFramesChange?: (enabled: boolean) => void;
  idrProbeState?: IdrProbeState | null;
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

const MediaEditor = ({
  file,
  mediaKind = 'video',
  duration: probedDuration,
  probeFailed,
  width,
  height,
  fps,
  onMediaMeta,
  trim,
  onChange,
  allowIdrMode = false,
  useIdrFrames = false,
  onUseIdrFramesChange,
  idrProbeState = null,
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
}: MediaEditorProps) => {
  const mediaElementRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const imageElementRef = useRef<HTMLImageElement | null>(null);
  // The file is played straight from disk through an object URL; nothing is copied.
  const sourceObjectUrl = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(sourceObjectUrl), [sourceObjectUrl]);

  // Track native <video> decode failure separately from any generated fallback preview URL,
  // so transitioning between fallback states (e.g. remux -> transcode) never retries the dead native URL.
  const [nativeFailedUrl, setNativeFailedUrl] = useState<string | null>(null);
  const hasNativeDecodeFailed = nativeFailedUrl === sourceObjectUrl;
  const isFallbackReady = mediaKind === 'video' && fallbackPreview?.status === 'ready';
  const activePreviewUrl = isFallbackReady ? fallbackPreview.url : sourceObjectUrl;

  // Metadata learned from the active media element (duration, natural dimensions, or decode failure).
  const [loadedMediaMeta, setLoadedMediaMeta] = useState<{
    url: string;
    duration?: number;
    width?: number;
    height?: number;
    failed?: boolean;
  }>({ url: activePreviewUrl });
  const {
    duration: elementDuration,
    width: elementWidth,
    height: elementHeight,
    failed: isActivePreviewFailed = false,
  } = loadedMediaMeta.url === activePreviewUrl ? loadedMediaMeta : {};
  const isPreviewUnavailable = mediaKind === 'video'
    ? (isFallbackReady ? isActivePreviewFailed : hasNativeDecodeFailed || fallbackPreview !== null)
    : isActivePreviewFailed;
  const isFallbackLoading = mediaKind === 'video'
    && (fallbackPreview?.status === 'preparing' || fallbackPreview?.status === 'generating');
  const updateLoadedMediaMeta = (found: { duration?: number; width?: number; height?: number; failed?: boolean }) => {
    setLoadedMediaMeta(previous => ({
      ...(previous.url === activePreviewUrl ? previous : {}),
      url: activePreviewUrl,
      ...found,
    }));
    if (found.duration !== undefined || found.width !== undefined || found.height !== undefined) {
      onMediaMeta?.({
        ...(found.duration !== undefined ? { duration: found.duration } : {}),
        ...(found.width !== undefined ? { width: found.width } : {}),
        ...(found.height !== undefined ? { height: found.height } : {}),
      });
    }
  };

  const [trimUnit, setTrimUnit] = useState<'time' | 'frame'>('time');
  const [isCropMode, setIsCropMode] = useState(false);
  const [isRotateMode, setIsRotateMode] = useState(false);
  const [cropAspectPresetId, setCropAspectPresetId] = useState('free');
  const [frozenFrameUrl, setFrozenFrameUrl] = useState<string | null>(null);
  // Draft strings while editing the Start/End or Frame timestamp text boxes directly.
  const [startInputDraft, setStartInputDraft] = useState<string | null>(null);
  const [endInputDraft, setEndInputDraft] = useState<string | null>(null);
  const [frameInputDraft, setFrameInputDraft] = useState<string | null>(null);
  const [trimSliderEl, setTrimSliderEl] = useState<HTMLDivElement | null>(null);
  const [trimSliderWidth, setTrimSliderWidth] = useState(320);

  useEffect(() => {
    if (!trimSliderEl) return;
    const measure = () => {
      // Subtract horizontal padding (px-2 = 16px) so spacing matches the actual track width.
      const nextWidth = trimSliderEl.clientWidth - 16;
      if (nextWidth > 0) setTrimSliderWidth(nextWidth);
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(trimSliderEl);
    return () => observer.disconnect();
  }, [trimSliderEl]);

  const duration = probedDuration ?? elementDuration;
  const naturalWidth = width ?? elementWidth;
  const naturalHeight = height ?? elementHeight;
  const trimStart = trim?.start ?? 0;
  const trimEnd = trim?.end ?? duration ?? 0;

  const isVisualMedia = mediaKind === 'video' || mediaKind === 'image';
  const canStepByFrame = Boolean(fps && fps > 0 && mediaKind === 'video' && !frameCaptureMode);
  const effectiveTrimUnit = canStepByFrame ? trimUnit : 'time';
  const showCropOverlay = allowTransform && isVisualMedia && !isPreviewUnavailable && isCropMode;
  const showRotatePanel = allowTransform && isVisualMedia && !isPreviewUnavailable && isRotateMode;

  const cutPoints = useMemo(
    () => (useIdrFrames && idrProbeState?.status === 'ready' && duration
      ? buildCutPoints(idrProbeState.result.keyframes, duration)
      : []),
    [useIdrFrames, idrProbeState, duration],
  );
  const isIdrLoading = useIdrFrames && idrProbeState?.status === 'loading';
  const isIdrActive = useIdrFrames && cutPoints.length >= 2;
  const maxVisibleMarks = Math.max(2, Math.min(MAX_VISIBLE_MARKS, Math.floor(trimSliderWidth / MIN_MARK_SPACING_PX)));
  const visibleIdrMarks = useMemo(
    () => (isIdrActive && duration ? selectVisibleCutPointMarks(cutPoints, duration, maxVisibleMarks) : null),
    [isIdrActive, cutPoints, duration, maxVisibleMarks],
  );
  const idrSliderMarks = visibleIdrMarks?.marks.length ? visibleIdrMarks.marks : undefined;
  const areIdrMarksThinned = Boolean(visibleIdrMarks?.isThinned);
  const currentStartIndex = isIdrActive ? nearestCutPointIndex(cutPoints, trimStart, 0, cutPoints.length - 2) : 0;
  const currentEndIndex = isIdrActive ? nearestCutPointIndex(cutPoints, trimEnd, currentStartIndex + 1, cutPoints.length - 1) : 0;

  const rotatedSize = rotatedDimensions(naturalWidth, naturalHeight, rotate);
  const activeAspectRatio = ASPECT_PRESETS.find(preset => preset.id === cropAspectPresetId)?.ratio ?? null;
  const hasCrop = Boolean(resolveCropFilter(crop, naturalWidth, naturalHeight, rotate));

  /** Capture the current video frame or original still image rotated by `angle` so CropOverlay aligns with it. */
  const captureFrame = useCallback((angle: number) => {
    if (mediaKind === 'image' && ((angle % 360) + 360) % 360 === 0) {
      setFrozenFrameUrl(null);
      return;
    }
    const source = mediaKind === 'image' ? imageElementRef.current : mediaElementRef.current;
    const visual = source instanceof HTMLImageElement || source instanceof HTMLVideoElement ? source : null;
    setFrozenFrameUrl(captureRotatedFrame(visual, angle));
  }, [mediaKind]);

  /** Save a new trim range; the whole file counts as no trim. Returns the resolved timestamp of the moved side. */
  const updateTrimRange = (newStart: number, newEnd: number, moved?: 'start' | 'end'): number | null => {
    if (!duration || isIdrLoading) return null;
    if (isIdrActive) {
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

  /** Seek the preview player to a specific timestamp and pause playback. */
  const seekPreview = (time: number) => {
    const element = mediaElementRef.current;
    if (!element || isPreviewUnavailable) return;
    element.pause();
    element.currentTime = time;
  };

  const stepIdrBoundary = (side: 'start' | 'end', delta: -1 | 1) => {
    if (!isIdrActive) return;
    const stepped = stepCutPoint(cutPoints, trimStart, trimEnd, side, delta);
    if (!stepped) return;
    setStartInputDraft(null);
    setEndInputDraft(null);
    onChange(stepped.trim);
    seekPreview(stepped.targetTime);
  };

  const formatEndpoint = (value: number) =>
    effectiveTrimUnit === 'frame' && fps ? String(Math.round(value * fps)) : formatTime(value);

  const commitTrimInput = (side: 'start' | 'end', raw: string) => {
    if (side === 'start') setStartInputDraft(null);
    else setEndInputDraft(null);
    if (!duration) return;
    let parsedSeconds: number | null;
    if (effectiveTrimUnit === 'frame' && fps) {
      const frame = Number(raw.trim());
      parsedSeconds = Number.isFinite(frame) && frame >= 0 ? frame / fps : null;
    } else {
      parsedSeconds = parseTime(raw);
    }
    if (parsedSeconds === null) return;
    const targetTime = side === 'start'
      ? updateTrimRange(parsedSeconds, trimEnd, 'start')
      : updateTrimRange(trimStart, parsedSeconds, 'end');
    if (targetTime !== null) seekPreview(targetTime);
  };

  const toggleCropMode = () => {
    if (!isCropMode) {
      if (!crop && onCropChange) onCropChange({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
      setIsCropMode(true);
      captureFrame(rotate);
    } else {
      setIsCropMode(false);
      if (!isRotateMode) setFrozenFrameUrl(null);
    }
  };

  const resetCrop = () => {
    onCropChange?.(null);
    setCropAspectPresetId('free');
    setIsCropMode(false);
    if (!isRotateMode) setFrozenFrameUrl(null);
  };

  const applyAspectPreset = (presetId: string) => {
    setCropAspectPresetId(presetId);
    const preset = ASPECT_PRESETS.find(item => item.id === presetId);
    if (!preset?.ratio || !rotatedSize || !onCropChange) return;
    const frameRatio = rotatedSize.width / rotatedSize.height;
    const targetNormRatio = preset.ratio / frameRatio;
    let w = 0.85;
    let h = w / targetNormRatio;
    if (h > 0.85) {
      h = 0.85;
      w = h * targetNormRatio;
    }
    onCropChange({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
  };

  const toggleRotateMode = () => {
    const next = !isRotateMode;
    setIsRotateMode(next);
    if (next) captureFrame(rotate);
    else if (!isCropMode) setFrozenFrameUrl(null);
  };

  const updateRotationAngle = (nextAngle: number) => {
    const clamped = Math.max(-180, Math.min(180, Math.round(nextAngle)));
    onRotateChange?.(clamped);
    if (showCropOverlay || showRotatePanel) captureFrame(clamped);
  };

  const sliderStep = effectiveTrimUnit === 'frame' && fps ? 1 / fps : 0.01;
  const isEditingFrozenFrame = (showCropOverlay || showRotatePanel) && Boolean(frozenFrameUrl);
  const cropOverlay = showCropOverlay && crop && onCropChange && (
    <CropOverlay
      crop={crop}
      onChange={onCropChange}
      naturalWidth={rotatedSize?.width}
      naturalHeight={rotatedSize?.height}
      aspectRatio={activeAspectRatio}
    />
  );

  return (
    <div className="text-left">
      {/* Crop & Rotate toolbar for re-encoded video or image outputs */}
      {allowTransform && isVisualMedia && !isPreviewUnavailable && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={showCropOverlay || hasCrop ? 'primary' : 'outline'}
              onClick={toggleCropMode}
              className="h-8 px-3 text-xs"
            >
              {showCropOverlay ? 'Done cropping' : hasCrop ? 'Edit crop' : 'Crop'}
            </Button>
            <Button
              variant={showRotatePanel || rotate !== 0 ? 'primary' : 'outline'}
              onClick={toggleRotateMode}
              className="h-8 px-3 text-xs"
            >
              {rotate !== 0 ? `Rotate (${rotate}°)` : 'Rotate'}
            </Button>
          </div>
          {(hasCrop || rotate !== 0) && (
            <div className="flex items-center gap-2 text-xs text-fg-secondary">
              {hasCrop && <Button variant="text" onClick={resetCrop} className="text-xs px-2 py-0.5">Reset crop</Button>}
              {rotate !== 0 && <Button variant="text" onClick={() => updateRotationAngle(0)} className="text-xs px-2 py-0.5">Reset rotate</Button>}
            </div>
          )}
        </div>
      )}

      {/* Preview player */}
      {!isPreviewUnavailable ? (
        mediaKind === 'audio' ? (
          <audio
            ref={el => { mediaElementRef.current = el; }}
            src={sourceObjectUrl}
            controls
            preload="metadata"
            className="w-full"
            onLoadedMetadata={event => {
              const value = event.currentTarget.duration;
              if (Number.isFinite(value) && value > 0) updateLoadedMediaMeta({ duration: value });
            }}
            onError={() => updateLoadedMediaMeta({ failed: true })}
            onPlay={event => {
              const element = event.currentTarget;
              if (element.currentTime < trimStart || element.currentTime >= trimEnd - 0.05) element.currentTime = trimStart;
            }}
            onTimeUpdate={event => {
              const element = event.currentTarget;
              if (!element.paused && element.currentTime >= trimEnd) {
                element.pause();
                element.currentTime = trimEnd;
              }
            }}
          />
        ) : mediaKind === 'image' ? (
          <div className="relative flex justify-center rounded-xl bg-terminal overflow-hidden p-1">
            <div className="relative inline-block max-h-80 max-w-full">
              {/* Keep the unrotated source image mounted for rotation snapshots so angles never compound. */}
              <img
                ref={imageElementRef}
                src={sourceObjectUrl}
                alt=""
                aria-hidden="true"
                className="hidden"
                onLoad={event => {
                  const el = event.currentTarget;
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    updateLoadedMediaMeta({ width: el.naturalWidth, height: el.naturalHeight });
                  }
                }}
                onError={() => updateLoadedMediaMeta({ failed: true })}
              />
              <img
                src={isEditingFrozenFrame && frozenFrameUrl ? frozenFrameUrl : sourceObjectUrl}
                alt={file.name}
                className="block max-h-80 max-w-full rounded-lg object-contain select-none"
                draggable={false}
              />
              {cropOverlay}
            </div>
          </div>
        ) : (
          <div>
            <div className="relative flex justify-center rounded-xl bg-black overflow-hidden">
              <video
                key={activePreviewUrl}
                ref={el => { mediaElementRef.current = el; }}
                src={activePreviewUrl}
                controls={!(showCropOverlay || showRotatePanel)}
                playsInline
                preload="metadata"
                className={`w-full max-h-80 rounded-xl bg-black ${isEditingFrozenFrame ? 'invisible' : ''}`}
                onLoadedMetadata={event => {
                  const el = event.currentTarget;
                  const value = el.duration;
                  // Transcoded fallback previews are capped at 640px, so only report original-size dimensions.
                  const isOriginalSize = !isFallbackReady || fallbackPreview.mode === 'remux';
                  updateLoadedMediaMeta({
                    ...(Number.isFinite(value) && value > 0 ? { duration: value } : {}),
                    ...(isOriginalSize && el.videoWidth > 0 && el.videoHeight > 0
                      ? { width: el.videoWidth, height: el.videoHeight }
                      : {}),
                  });
                }}
                onSeeked={event => {
                  if (frameCaptureMode && onFrameTimeChange) {
                    onFrameTimeChange(event.currentTarget.currentTime);
                  }
                  if (showCropOverlay || showRotatePanel) captureFrame(rotate);
                }}
                onError={() => {
                  if (isFallbackReady) {
                    updateLoadedMediaMeta({ failed: true });
                    onFallbackPreviewError?.();
                  } else {
                    setNativeFailedUrl(sourceObjectUrl);
                    updateLoadedMediaMeta({ failed: true });
                    onNativePreviewError?.();
                  }
                }}
                onPlay={event => {
                  if (frameCaptureMode) return;
                  const element = event.currentTarget;
                  if (element.currentTime < trimStart || element.currentTime >= trimEnd - 0.05) element.currentTime = trimStart;
                }}
                onTimeUpdate={event => {
                  const element = event.currentTarget;
                  if (frameCaptureMode) {
                    onFrameTimeChange?.(element.currentTime);
                    return;
                  }
                  if (!element.paused && element.currentTime >= trimEnd) {
                    element.pause();
                    element.currentTime = trimEnd;
                  }
                }}
              />

              {isEditingFrozenFrame && frozenFrameUrl && (
                <div className="absolute inset-0 flex items-center justify-center bg-black">
                  <div className="relative inline-block max-h-80 max-w-full">
                    <img
                      src={frozenFrameUrl}
                      alt="Current video frame"
                      className="block max-h-80 max-w-full object-contain select-none"
                      draggable={false}
                    />
                    {cropOverlay}
                  </div>
                </div>
              )}
            </div>
            {isFallbackReady && (
              <p className="mt-2 text-xs text-fg-muted">
                {fallbackPreview.mode === 'remux'
                  ? 'Remuxed for browser preview — your original file will be used for conversion.'
                  : 'Transcoded for browser preview — your original file will be used for conversion.'}
              </p>
            )}
          </div>
        )
      ) : (
        <VideoPreviewFallback
          mediaKind={mediaKind}
          fallbackPreview={fallbackPreview}
          onGeneratePreview={onGeneratePreview}
          onCancelPreview={onCancelPreview}
        />
      )}

      {/* Crop aspect ratio bar */}
      {showCropOverlay && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-xl border border-edge bg-surface-recessed p-2.5 text-xs">
          <span className="mr-1 text-fg-secondary">Aspect</span>
          {ASPECT_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              aria-pressed={cropAspectPresetId === preset.id}
              onClick={() => applyAspectPreset(preset.id)}
              className={`cursor-pointer rounded-md border px-2.5 py-1 font-medium transition-colors ${
                cropAspectPresetId === preset.id
                  ? 'border-accent-bright/40 bg-accent/12 text-fg'
                  : 'border-edge bg-surface-elevated text-fg-secondary hover:border-edge-hover hover:text-fg'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}

      {/* Rotate controls */}
      {showRotatePanel && (
        <div className="mt-3 space-y-2 rounded-xl border border-edge bg-surface-recessed p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-fg-secondary">Rotation angle</span>
            <div className="flex items-center gap-1.5">
              <Button variant="outline" onClick={() => updateRotationAngle(rotate - 90)} className="h-7 px-2.5 text-xs">
                −90°
              </Button>
              <Button variant="outline" onClick={() => updateRotationAngle(rotate + 90)} className="h-7 px-2.5 text-xs">
                +90°
              </Button>
              <span className="w-12 text-right font-mono text-xs text-fg tabular-nums">{rotate}°</span>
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
            onChange={value => updateRotationAngle(value)}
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
                  setFrameInputDraft(null);
                  onFrameTimeChange?.(value);
                  seekPreview(value);
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-secondary">
              <label className="inline-flex items-center gap-2">
                <span>Capture frame at</span>
                <input
                  type="text"
                  aria-label="Capture frame timestamp"
                  value={frameInputDraft ?? formatTime(frameTime)}
                  onFocus={() => setFrameInputDraft(formatTime(frameTime))}
                  onChange={e => setFrameInputDraft(e.target.value)}
                  onBlur={e => {
                    const parsed = parseTime(e.target.value);
                    setFrameInputDraft(null);
                    if (parsed !== null) {
                      const clamped = Math.max(0, Math.min(duration, parsed));
                      onFrameTimeChange?.(clamped);
                      seekPreview(clamped);
                    }
                  }}
                  onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  className={TIMESTAMP_INPUT_CLASS}
                />
              </label>
              <span className="text-fg-muted">Scrub the video or drag the slider to pick the frame to save.</span>
            </div>
          </div>
        ) : (
          <SettingNote>
            {isPreviewUnavailable && !isFallbackLoading && probeFailed
              ? 'The video\'s length couldn\'t be read. The first frame will be captured.'
              : 'Reading the video\'s length...'}
          </SettingNote>
        )
      )}

      {/* Trim slider & exact timestamp inputs (for audio & video outputs, not still images or frame capture) */}
      {mediaKind !== 'image' && !frameCaptureMode && (duration ? <>
        <div ref={setTrimSliderEl} role="group" aria-label="Part to convert" className="mt-7 mb-2 px-2">
          <Slider
            getAriaLabel={index => (index === 0 ? 'Start' : 'End')}
            value={[trimStart, trimEnd] as const}
            min={0}
            max={duration}
            step={sliderStep}
            largeStep={effectiveTrimUnit === 'frame' && fps ? 10 / fps : duration / 10}
            marks={idrSliderMarks}
            formatValue={value => effectiveTrimUnit === 'frame' && fps ? `f ${Math.round(value * fps)}` : formatTime(value)}
            onChange={([newStart, newEnd], activeThumb, reason) => {
              setStartInputDraft(null);
              setEndInputDraft(null);
              const side = activeThumb === 0 ? 'start' : 'end';
              if (isIdrActive && reason === 'keyboard') {
                const delta = side === 'start' ? newStart - trimStart : newEnd - trimEnd;
                if (delta !== 0 && Math.abs(delta) <= sliderStep * 2) {
                  stepIdrBoundary(side, delta > 0 ? 1 : -1);
                  return;
                }
              }
              const targetTime = updateTrimRange(newStart, newEnd, side);
              if (targetTime !== null) seekPreview(targetTime);
            }}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-fg-secondary">
          <div className="flex flex-wrap items-center gap-2">
            <TrimEndpointInput
              side="start"
              unit={effectiveTrimUnit}
              formattedValue={formatEndpoint(trimStart)}
              draft={startInputDraft}
              onDraftChange={setStartInputDraft}
              onCommit={raw => commitTrimInput('start', raw)}
              isIdrActive={isIdrActive}
              canStepPrev={currentStartIndex > 0}
              canStepNext={currentStartIndex < currentEndIndex - 1}
              onStepIdr={delta => stepIdrBoundary('start', delta)}
            />
            <TrimEndpointInput
              side="end"
              unit={effectiveTrimUnit}
              formattedValue={formatEndpoint(trimEnd)}
              draft={endInputDraft}
              onDraftChange={setEndInputDraft}
              onCommit={raw => commitTrimInput('end', raw)}
              isIdrActive={isIdrActive}
              canStepPrev={currentEndIndex > currentStartIndex + 1}
              canStepNext={currentEndIndex < cutPoints.length - 1}
              onStepIdr={delta => stepIdrBoundary('end', delta)}
            />

            <span className="text-xs text-fg-secondary">
              Length <strong className="font-mono text-fg tabular-nums">{formatTime(trimEnd - trimStart)}</strong>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canStepByFrame && (
              <ChoiceGroup
                ariaLabel="Trim unit"
                name="trim_unit"
                value={trimUnit}
                onChange={setTrimUnit}
                options={[['time', 'Time'], ['frame', 'Frames']]}
                compact
              />
            )}
            {!isPreviewUnavailable && <>
              <Button
                variant="text"
                disabled={isIdrLoading}
                onClick={() => {
                  const targetTime = updateTrimRange(mediaElementRef.current?.currentTime ?? 0, trimEnd, 'start');
                  if (isIdrActive && targetTime !== null) seekPreview(targetTime);
                }}
              >
                Set start here
              </Button>
              <Button
                variant="text"
                disabled={isIdrLoading}
                onClick={() => {
                  const targetTime = updateTrimRange(trimStart, mediaElementRef.current?.currentTime ?? trimEnd, 'end');
                  if (isIdrActive && targetTime !== null) seekPreview(targetTime);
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
          <IdrControls
            useIdrFrames={useIdrFrames}
            onUseIdrFramesChange={onUseIdrFramesChange}
            idrProbeState={idrProbeState}
            areMarksThinned={areIdrMarksThinned}
          />
        )}
      </> : (
        <SettingNote>
          {isPreviewUnavailable && !isFallbackLoading && probeFailed
            ? 'The file\'s length couldn\'t be read, so it can\'t be trimmed. The whole file will be converted.'
            : 'Reading the file\'s length...'}
        </SettingNote>
      ))}
    </div>
  );
};

export default MediaEditor;
