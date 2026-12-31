/**
 * Range-trimming controls for audio and video files: two-handle slider, editable Start/End
 * timestamp or frame inputs, and optional strict-IDR keyframe snapping for lossless video cuts.
 */
import { useEffect, useMemo, useState } from 'react';
import Button from '../ui/Button';
import ChoiceGroup from '../ui/ChoiceGroup';
import ProgressBar from '../ui/ProgressBar';
import Slider from '../ui/Slider';
import type { Trim } from '../../ffmpeg/createFFmpegArgs';
import type { KeyframeProbeProgress, KeyframeProbeResult } from '../../ffmpeg/probeFile';
import {
  buildCutPoints,
  formatTime,
  nearestCutPointIndex,
  parseTime,
  selectVisibleCutPointMarks,
  snapTrimToCutPoints,
  stepCutPoint,
} from '../../ffmpeg/trimUtils';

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

export const TIMESTAMP_INPUT_CLASS =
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

interface TrimControlsProps {
  mediaKind: 'video' | 'audio';
  duration: number;
  fps?: number;
  trim: Trim | null;
  onChange: (trim: Trim | null) => void;
  allowIdrMode: boolean;
  useIdrFrames: boolean;
  onUseIdrFramesChange?: (enabled: boolean) => void;
  idrProbeState: IdrProbeState | null;
  isPreviewUnavailable: boolean;
  getCurrentPreviewTime: () => number | undefined;
  onSeekPreview: (time: number) => void;
}

const TrimControls = ({
  mediaKind,
  duration,
  fps,
  trim,
  onChange,
  allowIdrMode,
  useIdrFrames,
  onUseIdrFramesChange,
  idrProbeState,
  isPreviewUnavailable,
  getCurrentPreviewTime,
  onSeekPreview,
}: TrimControlsProps) => {
  const [trimUnit, setTrimUnit] = useState<'time' | 'frame'>('time');
  const [startInputDraft, setStartInputDraft] = useState<string | null>(null);
  const [endInputDraft, setEndInputDraft] = useState<string | null>(null);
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

  const trimStart = trim?.start ?? 0;
  const trimEnd = trim?.end ?? duration;
  const canStepByFrame = Boolean(fps && fps > 0 && mediaKind === 'video');
  const effectiveTrimUnit = canStepByFrame ? trimUnit : 'time';
  const sliderStep = effectiveTrimUnit === 'frame' && fps ? 1 / fps : 0.01;

  const cutPoints = useMemo(
    () => (useIdrFrames && idrProbeState?.status === 'ready'
      ? buildCutPoints(idrProbeState.result.keyframes, duration)
      : []),
    [useIdrFrames, idrProbeState, duration],
  );
  const isIdrLoading = useIdrFrames && idrProbeState?.status === 'loading';
  const isIdrActive = useIdrFrames && cutPoints.length >= 2;
  const maxVisibleMarks = Math.max(2, Math.min(MAX_VISIBLE_MARKS, Math.floor(trimSliderWidth / MIN_MARK_SPACING_PX)));
  const visibleIdrMarks = useMemo(
    () => (isIdrActive ? selectVisibleCutPointMarks(cutPoints, duration, maxVisibleMarks) : null),
    [isIdrActive, cutPoints, duration, maxVisibleMarks],
  );
  const idrSliderMarks = visibleIdrMarks?.marks.length ? visibleIdrMarks.marks : undefined;
  const areIdrMarksThinned = Boolean(visibleIdrMarks?.isThinned);
  const currentStartIndex = isIdrActive ? nearestCutPointIndex(cutPoints, trimStart, 0, cutPoints.length - 2) : 0;
  const currentEndIndex = isIdrActive ? nearestCutPointIndex(cutPoints, trimEnd, currentStartIndex + 1, cutPoints.length - 1) : 0;

  /** Save a new trim range; the whole file counts as no trim. Returns the resolved timestamp of the moved side. */
  const updateTrimRange = (newStart: number, newEnd: number, moved?: 'start' | 'end'): number | null => {
    if (isIdrLoading) return null;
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

  const stepIdrBoundary = (side: 'start' | 'end', delta: -1 | 1) => {
    if (!isIdrActive) return;
    const stepped = stepCutPoint(cutPoints, trimStart, trimEnd, side, delta);
    if (!stepped) return;
    setStartInputDraft(null);
    setEndInputDraft(null);
    onChange(stepped.trim);
    onSeekPreview(stepped.targetTime);
  };

  const formatEndpoint = (value: number) =>
    effectiveTrimUnit === 'frame' && fps ? String(Math.round(value * fps)) : formatTime(value);

  const commitTrimInput = (side: 'start' | 'end', raw: string) => {
    if (side === 'start') setStartInputDraft(null);
    else setEndInputDraft(null);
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
    if (targetTime !== null) onSeekPreview(targetTime);
  };

  return (
    <>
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
            if (targetTime !== null) onSeekPreview(targetTime);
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
          {!isPreviewUnavailable && (
            <>
              <Button
                variant="text"
                disabled={isIdrLoading}
                onClick={() => {
                  const targetTime = updateTrimRange(getCurrentPreviewTime() ?? 0, trimEnd, 'start');
                  if (isIdrActive && targetTime !== null) onSeekPreview(targetTime);
                }}
              >
                Set start here
              </Button>
              <Button
                variant="text"
                disabled={isIdrLoading}
                onClick={() => {
                  const targetTime = updateTrimRange(trimStart, getCurrentPreviewTime() ?? trimEnd, 'end');
                  if (isIdrActive && targetTime !== null) onSeekPreview(targetTime);
                }}
              >
                Set end here
              </Button>
            </>
          )}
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
    </>
  );
};

export default TrimControls;
