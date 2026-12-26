/**
 * Target-size encoder controls: File Size Constraining Method picker, target size & unit (decimal MB vs binary MiB),
 * encoder CRF & preset/speed controls, and editable rate-control / VBV parameters with smart auto-calculated defaults.
 */
import React, { useState } from 'react';
import type { FormatSettings, SetSetting } from '../../config/formats';
import { videoContainerOf, videoEncoderOf, type OriginalContainer } from '../../config/videoEncoders';
import { resolveVideoFps, videoHasAudio } from '../../ffmpeg/createFFmpegArgs';
import {
  encoderRateControlCaps,
  resolveAudioBudgetKbps,
  resolveSizeMethod,
  resolveTargetSizeParams,
  SIZE_CONSTRAINING_METHODS,
  SIZE_METHOD_MAP,
  tightBitrateAdvice,
  type SizeConstrainingMethod,
  type TargetSizeUnit,
} from '../../ffmpeg/targetSize';
import { formatBytes, formatDecimalBytes } from '../../utils/progress';
import LabeledSlider from '../ui/LabeledSlider';
import SelectField from '../ui/SelectField';
import SettingNote from '../ui/SettingNote';
import Subsection from '../ui/Subsection';
import TextField from '../ui/TextField';

const X26X_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']
  .map(preset => [preset, preset] as const);

interface AutoNumberFieldProps {
  id: string;
  label: string;
  /** Empty string means auto (use computedDefault). */
  override: string;
  computedDefault: number;
  onChange: (value: string) => void;
  min?: string;
  max?: string;
  step?: string;
  helperText?: React.ReactNode;
  /** When provided, renders an enable/disable checkbox in the header and omits the input while disabled. */
  enabled?: boolean;
  onToggleEnabled?: (enabled: boolean) => void;
  disabledText?: string;
}

/**
 * A numeric field pre-populated with its live auto-calculated default.
 * Users can edit freely (including clearing to empty to restore auto) and reset with one click.
 */
const AutoNumberField = ({
  id,
  label,
  override,
  computedDefault,
  onChange,
  min,
  max,
  step,
  helperText,
  enabled,
  onToggleEnabled,
  disabledText,
}: AutoNumberFieldProps) => {
  const [isFocused, setIsFocused] = useState(false);
  const [draft, setDraft] = useState('');
  const isToggleable = onToggleEnabled !== undefined;
  const isEnabled = !isToggleable || Boolean(enabled);
  const isCustom = override.trim() !== '';
  const displayValue = isFocused ? draft : (isCustom ? override : String(computedDefault));

  return (
    <div className="text-left">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        {isToggleable ? (
          <label htmlFor={`${id}_enabled`} className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-fg-secondary hover:text-fg">
            <input
              id={`${id}_enabled`}
              type="checkbox"
              className="checkbox"
              checked={isEnabled}
              onChange={e => onToggleEnabled(e.target.checked)}
            />
            {label}
          </label>
        ) : (
          <label htmlFor={id} className="block text-xs font-medium text-fg-secondary">
            {label}
          </label>
        )}
        {isEnabled ? (
          isCustom ? (
            <button
              type="button"
              onClick={() => {
                setDraft('');
                onChange('');
              }}
              className="text-[11px] font-medium text-accent-bright hover:text-accent-soft cursor-pointer"
            >
              Reset
            </button>
          ) : (
            <span className="font-mono text-[10px] uppercase tracking-wide text-fg-muted">Auto</span>
          )
        ) : (
          <span className="font-mono text-[10px] uppercase tracking-wide text-fg-muted">Off</span>
        )}
      </div>
      {isEnabled ? (
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          step={step}
          value={displayValue}
          aria-label={isToggleable ? label : undefined}
          aria-describedby={helperText ? `${id}-helper` : undefined}
          className="field font-mono tabular-nums"
          onFocus={() => {
            setIsFocused(true);
            setDraft(isCustom ? override : String(computedDefault));
          }}
          onChange={e => {
            const next = e.target.value;
            setDraft(next);
            onChange(next);
          }}
          onBlur={() => {
            setIsFocused(false);
            if (!draft.trim()) onChange('');
          }}
        />
      ) : (
        <div className="field flex items-center bg-disabled-bg border-edge-subtle text-fg-disabled select-none">
          {disabledText ?? 'FFmpeg default'}
        </div>
      )}
      {helperText && (
        <p id={`${id}-helper`} className="mt-1.5 text-xs leading-relaxed text-fg-muted">
          {helperText}
        </p>
      )}
    </div>
  );
};

/** CRF slider + Preset/Speed controls tailored for target-size mode (hides CRF when the method is pure bitrate). */
const TargetSizeEncoderQualityControls = ({
  encoderName,
  settings,
  set,
  showCrf,
}: {
  encoderName: string;
  settings: FormatSettings;
  set: SetSetting;
  showCrf: boolean;
}) => {
  if (encoderName === 'libx264') {
    return <>
      {showCrf && (
        <>
          <LabeledSlider id="target_x264_crf" label="CRF" value={settings.x264Crf}
            onChange={v => set('x264Crf', v)} min={0} max={51} step={1} />
          <SettingNote>Target quality before the bitrate cap kicks in (20–23 is a good baseline).</SettingNote>
        </>
      )}
      <SelectField id="target_x264_preset" label="Preset" value={settings.x264Preset}
        onChange={v => set('x264Preset', v)} options={X26X_PRESETS}
        helperText="Slower presets squeeze noticeably better quality into the same file size cap, at the cost of encoding time." />
    </>;
  }
  if (encoderName === 'libx265') {
    return <>
      {showCrf && (
        <>
          <LabeledSlider id="target_x265_crf" label="CRF" value={settings.x265Crf}
            onChange={v => set('x265Crf', v)} min={0} max={51} step={1} />
          <SettingNote>Target quality before the VBV cap kicks in (24–28 is typical for HEVC).</SettingNote>
        </>
      )}
      <SelectField id="target_x265_preset" label="Preset" value={settings.x265Preset}
        onChange={v => set('x265Preset', v)} options={X26X_PRESETS}
        helperText="Slower presets improve compression efficiency inside tight file size caps." />
    </>;
  }
  if (encoderName === 'libvpx-vp9') {
    return <>
      {showCrf && (
        <>
          <LabeledSlider id="target_vpx_crf" label="CRF" value={settings.vpxCrf}
            onChange={v => set('vpxCrf', v)} min={0} max={63} step={1} />
          <SettingNote>Target quality before the bitrate cap kicks in (28–31 is typical for VP9).</SettingNote>
        </>
      )}
      <LabeledSlider id="target_vpx_speed" label="Speed" value={settings.vpxSpeed}
        onChange={v => set('vpxSpeed', v)} min={0} max={5} step={1} />
    </>;
  }
  if (encoderName === 'libaom-av1') {
    return <>
      {showCrf && (
        <>
          <LabeledSlider id="target_aom_crf" label="CRF" value={settings.aomCrf}
            onChange={v => set('aomCrf', v)} min={0} max={63} step={1} />
          <SettingNote>Target quality before the bitrate cap kicks in (28–34 is typical for AV1).</SettingNote>
        </>
      )}
      <LabeledSlider id="target_aom_speed" label="Speed" value={settings.aomSpeed}
        onChange={v => set('aomSpeed', v)} min={5} max={8} step={1} />
    </>;
  }
  if (encoderName === 'libsvtav1') {
    return <>
      {showCrf && (
        <>
          <LabeledSlider id="target_av1_crf" label="CRF" value={settings.av1Crf}
            onChange={v => set('av1Crf', v)} min={0} max={63} step={1} />
          <SettingNote>Target quality before the max bitrate (-maxrate) cap kicks in (28–35 is typical).</SettingNote>
        </>
      )}
      <LabeledSlider id="target_av1_preset" label="Speed" value={settings.av1Preset}
        onChange={v => set('av1Preset', v)} min={4} max={12} step={1} />
    </>;
  }
  if (encoderName === 'libvpx') {
    return <>
      {showCrf && (
        <>
          <LabeledSlider id="target_vp8_crf" label="CRF" value={settings.vp8Crf}
            onChange={v => set('vp8Crf', v)} min={4} max={63} step={1} />
          <SettingNote>Target quality before the bitrate cap kicks in (10 is a good starting point).</SettingNote>
        </>
      )}
      <LabeledSlider id="target_vp8_speed" label="Speed" value={settings.vpxSpeed}
        onChange={v => set('vpxSpeed', v)} min={0} max={5} step={1} />
    </>;
  }
  return null;
};

export interface TargetSizeSettingsProps {
  settings: FormatSettings;
  set: SetSetting;
  originalContainer?: OriginalContainer;
  clipDuration?: number;
  probedFps?: number;
  probedHeight?: number;
  hasAudioStream?: boolean;
  audioBitrate?: number;
  outputAudioTracks?: number;
  estimatedOutputBytes?: number | null;
  unconstrainedCrfBytes?: number | null;
}

const TargetSizeSettings = ({
  settings,
  set,
  originalContainer,
  clipDuration,
  probedFps,
  probedHeight,
  hasAudioStream,
  audioBitrate,
  outputAudioTracks,
  estimatedOutputBytes,
  unconstrainedCrfBytes,
}: TargetSizeSettingsProps) => {
  const encoderName = videoEncoderOf(settings);
  const containerName = videoContainerOf(settings, originalContainer);
  const caps = encoderRateControlCaps(encoderName);
  const activeMethod = resolveSizeMethod(settings.videoSizeMethod, encoderName);
  const methodInfo = SIZE_METHOD_MAP[activeMethod];
  const availableMethods = SIZE_CONSTRAINING_METHODS.filter(m => caps.supportsTwoPass || !m.usesMultiPass);

  let effectiveFps = probedFps;
  try {
    effectiveFps = resolveVideoFps(settings, probedFps) ?? probedFps;
  } catch {
    // Keep probed fps while custom fps is partially typed.
  }

  const audioKbps = resolveAudioBudgetKbps(settings, containerName, {
    originalContainer,
    hasAudioStream,
    audioBitrateBps: audioBitrate,
    outputAudioTracks,
    hasVideoAudio: videoHasAudio(settings, originalContainer),
  });

  const params = clipDuration && clipDuration > 0
    ? resolveTargetSizeParams({
        settings,
        encoderName,
        container: containerName,
        clipDurationSec: clipDuration,
        audioKbps,
        fps: effectiveFps,
      })
    : null;

  /**
   * Reset budget-derived overrides so editing Target Size or Size Unit immediately
   * recalculates the optimal rate-control & VBV parameters that fit within the new cap.
   */
  const clearBudgetOverrides = () => {
    set('videoTargetHeadroom', '');
    set('videoTargetBitrate', '');
    set('videoTargetMaxrate', '');
    set('videoTargetBufsize', '');
    set('videoTargetFsMb', '');
  };

  const resetRateControlDefaults = () => {
    clearBudgetOverrides();
    set('videoTargetVbvInitEnabled', false);
    set('videoTargetVbvInit', '');
    set('videoTargetRcLookaheadEnabled', false);
    set('videoTargetRcLookahead', '');
    set('videoTargetQcompEnabled', false);
    set('videoTargetQcomp', '');
    set('videoTargetGopEnabled', false);
    set('videoTargetGop', '');
  };

  const primaryVideoKbps = params
    ? (methodInfo.usesVbv ? params.maxrateKbps : params.videoBitrateKbps)
    : undefined;
  const advice = primaryVideoKbps !== undefined && activeMethod !== 'hard-cutoff'
    ? tightBitrateAdvice(primaryVideoKbps, probedHeight)
    : null;

  const exceedsCap = Boolean(
    params && estimatedOutputBytes !== null && estimatedOutputBytes !== undefined && estimatedOutputBytes > params.maxBytes,
  );
  const hitsFsCutoff = Boolean(
    params && activeMethod === 'hard-cutoff'
    && unconstrainedCrfBytes !== null && unconstrainedCrfBytes !== undefined
    && unconstrainedCrfBytes > params.fsBytes,
  );
  const formatPrimary = (bytes: number) =>
    params?.unit === 'decimal' ? formatDecimalBytes(bytes) : formatBytes(bytes, 2);
  const formatSecondary = (bytes: number) =>
    params?.unit === 'decimal' ? formatBytes(bytes, 2) : formatDecimalBytes(bytes);

  const estimateLabel = activeMethod === 'capped-crf'
    ? 'Estimated max size (VBV cap):'
    : activeMethod === 'strict-cbr'
      ? (caps.strictCbrPadsFiller ? 'Estimated size (CBR):' : 'Estimated max size (CBR cap):')
      : activeMethod === 'crf-then-2pass'
        ? 'Fallback size (2-Pass ABR):'
        : activeMethod === 'hard-cutoff'
          ? 'Estimated max size (-fs + trailer):'
          : 'Estimated size:';

  const vbvReserveLabel = params
    ? `${Number((Math.max(params.defaultVbvInit, params.effectiveVbvInit) * params.bufferWindowSec).toFixed(2))}s`
    : '';

  return (
    <div className="space-y-3">
      <SelectField
        id="video_size_method"
        label="File size constraining method"
        value={activeMethod}
        onChange={value => set('videoSizeMethod', value as SizeConstrainingMethod)}
        options={availableMethods.map(m => [m.id, m.label] as const)}
        helperText={`${methodInfo.passes} — ${methodInfo.description}`}
      />
      {caps.twoPassUnavailableReason && (
        <SettingNote variant="callout" tone="info">{caps.twoPassUnavailableReason}</SettingNote>
      )}
      {activeMethod === 'capped-crf' && caps.cappedCrfMayOvershoot && (
        <SettingNote variant="callout" tone="warning">{caps.cappedCrfMayOvershoot}</SettingNote>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TextField
          id="video_target_mb"
          label={`Target file size (${settings.videoTargetUnit === 'binary' ? 'MiB' : 'MB'})`}
          type="number"
          min="0.5"
          step="0.5"
          value={settings.videoTargetMb}
          onChange={e => {
            set('videoTargetMb', e.target.value);
            clearBudgetOverrides();
          }}
          className="[&_input]:font-mono [&_input]:tabular-nums"
        />
        <SelectField
          id="video_target_unit"
          label="Size unit (multiplier M)"
          value={settings.videoTargetUnit}
          onChange={value => {
            set('videoTargetUnit', value as TargetSizeUnit);
            clearBudgetOverrides();
          }}
          fullWidth
          options={[
            ['decimal', 'Decimal MB (M = 8000 — Discord / web)'],
            ['binary', 'Binary MiB (M = 8388.6 — Windows)'],
          ]}
        />
      </div>

      <div className="space-y-3">
        <TargetSizeEncoderQualityControls
          encoderName={encoderName}
          settings={settings}
          set={set}
          showCrf={methodInfo.usesCrf}
        />
      </div>

      {!clipDuration || clipDuration <= 0 ? (
        <SettingNote>
          Waiting for the video&apos;s duration so bitrate, -maxrate, -bufsize, and VBV defaults can be calculated.
        </SettingNote>
      ) : params ? (
        <Subsection title="Rate control & VBV parameters">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-edge bg-terminal px-3 py-2.5 text-left text-xs">
            <div className="space-y-1 font-mono tabular-nums">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-sans text-fg-secondary">{estimateLabel}</span>
                {estimatedOutputBytes !== null && estimatedOutputBytes !== undefined ? (
                  <span className={exceedsCap ? 'font-semibold text-amber-300' : 'font-semibold text-accent-bright'}>
                    ~{formatPrimary(estimatedOutputBytes)}
                    {' '}
                    <span className="font-normal text-fg-muted">
                      ({formatSecondary(estimatedOutputBytes)})
                    </span>
                  </span>
                ) : (
                  <span className="text-fg-muted">—</span>
                )}
              </div>
              <div className="text-[11px] text-fg-secondary">
                {activeMethod === 'hard-cutoff' ? (
                  <>Cap: {params.fsBytes.toLocaleString()} bytes (-fs) · Audio: {params.audioKbps} kbps</>
                ) : (
                  <>
                    Video: {primaryVideoKbps} kbps · Audio: {params.audioKbps} kbps
                    {params.usesBufsize && <> · Buffer: {(params.bufsizeKb / Math.max(1, params.maxrateKbps)).toFixed(1)}s</>}
                    {' '}· Headroom: {params.headroom}%
                  </>
                )}
              </div>
              {methodInfo.usesCrf && unconstrainedCrfBytes !== null && unconstrainedCrfBytes !== undefined && (
                <div className="text-[11px] text-fg-muted">
                  Unconstrained CRF est.: ~{formatPrimary(unconstrainedCrfBytes)}
                  {activeMethod === 'capped-crf' && estimatedOutputBytes !== null && estimatedOutputBytes !== undefined && unconstrainedCrfBytes < estimatedOutputBytes
                    ? ' (may finish smaller on simple clips)'
                    : activeMethod === 'crf-then-2pass'
                      ? (unconstrainedCrfBytes <= params.maxBytes ? ' (likely fits without 2-pass fallback)' : ' (likely triggers 2-pass fallback)')
                      : ''}
                </div>
              )}
            </div>
            {params.hasCustomOverrides && (
              <button
                type="button"
                onClick={resetRateControlDefaults}
                className="rounded-lg border border-edge bg-surface-elevated px-2.5 py-1 text-[11px] font-medium text-accent-bright hover:border-edge-hover hover:text-accent-soft cursor-pointer"
              >
                Reset defaults
              </button>
            )}
          </div>

          {params.audioExceedsBudget && activeMethod !== 'hard-cutoff' && (
            <SettingNote variant="callout" tone="warning">
              Audio alone ({params.audioKbps} kbps) exceeds the {params.targetMb} {params.unitLabel} target budget.
              Lower audio bitrate, remove audio, or increase target size.
            </SettingNote>
          )}
          {exceedsCap && (
            <SettingNote variant="callout" tone="warning">
              Current parameter edits push the estimated output over the {params.targetMb} {params.unitLabel} cap.
            </SettingNote>
          )}
          {hitsFsCutoff && (
            <SettingNote variant="callout" tone="warning">
              Estimated CRF output reaches the -fs cutoff, so the ending of the video may be truncated.
            </SettingNote>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {activeMethod !== 'hard-cutoff' && (
              <AutoNumberField
                id="target_headroom"
                label="Safety headroom (%)"
                override={settings.videoTargetHeadroom}
                computedDefault={params.defaultHeadroom}
                onChange={v => set('videoTargetHeadroom', v)}
                min="0"
                max="50"
                step="0.5"
                helperText={`Container overhead & drift buffer (default ${params.defaultHeadroom}% for .${containerName}).`}
              />
            )}

            {(activeMethod === 'crf-then-2pass' || activeMethod === '2pass-abr' || activeMethod === '1pass-abr') && (
              <AutoNumberField
                id="target_bitrate"
                label="Video bitrate -b:v (kbps)"
                override={settings.videoTargetBitrate}
                computedDefault={params.defaultVideoBitrateKbps}
                onChange={v => set('videoTargetBitrate', v)}
                min="10"
                step="50"
                helperText={activeMethod === 'crf-then-2pass'
                  ? 'Bitrate used if Pass 1 CRF exceeds the target cap.'
                  : 'Target average video bitrate (no VBV cap).'}
              />
            )}

            {(activeMethod === 'capped-crf' || activeMethod === 'strict-cbr') && (
              <AutoNumberField
                id="target_maxrate"
                label={
                  activeMethod === 'strict-cbr'
                    ? (encoderName === 'libsvtav1' ? 'CBR bitrate -b:v (kbps)' : 'CBR bitrate -b:v = -maxrate (kbps)')
                    : (encoderName === 'libvpx-vp9' || encoderName === 'libvpx' || encoderName === 'libaom-av1')
                      ? 'Target cap bitrate -b:v (kbps)'
                      : 'Max bitrate -maxrate (kbps)'
                }
                override={settings.videoTargetMaxrate}
                computedDefault={params.defaultMaxrateKbps}
                onChange={v => set('videoTargetMaxrate', v)}
                min="10"
                step="50"
                helperText={
                  activeMethod === 'strict-cbr'
                    ? (caps.strictCbrPadsFiller
                        ? 'Constant bitrate with filler padding.'
                        : `Constant-rate cap: Budget / (Duration + ${vbvReserveLabel} VBV reserve); does not pad quiet scenes.`)
                    : `VBV refill rate: Budget / (Duration + ${vbvReserveLabel} VBV reserve).`
                }
              />
            )}

            {params.usesBufsize && (
              <>
                <AutoNumberField
                  id="target_bufsize"
                  label={encoderName === 'libsvtav1' ? 'VBV buffer (buf-sz, kb)' : 'VBV buffer -bufsize (kb)'}
                  override={settings.videoTargetBufsize}
                  computedDefault={params.defaultBufsizeKb}
                  onChange={v => set('videoTargetBufsize', v)}
                  min="10"
                  step="100"
                  helperText={`Bucket capacity (default ${params.bufferWindowSec}× maxrate).`}
                />
                <AutoNumberField
                  id="target_vbv_init"
                  label="Initial VBV fill (vbv-init)"
                  override={settings.videoTargetVbvInit}
                  computedDefault={params.defaultVbvInit}
                  onChange={v => set('videoTargetVbvInit', v)}
                  min="0.05"
                  max="1"
                  step="0.05"
                  enabled={settings.videoTargetVbvInitEnabled}
                  onToggleEnabled={enabled => set('videoTargetVbvInitEnabled', enabled)}
                  disabledText="FFmpeg default (omitted)"
                  helperText={settings.videoTargetVbvInitEnabled
                    ? `Initial bucket fill before Frame 0 (FFmpeg default for ${encoderName} is ${params.defaultVbvInit}).`
                    : `Omitted by default so FFmpeg uses its ${params.defaultVbvInit} default for ${encoderName}.`}
                />
              </>
            )}

            {activeMethod === 'hard-cutoff' && (
              <AutoNumberField
                id="target_fs_mb"
                label={`Hard cutoff -fs (${params.unitLabel})`}
                override={settings.videoTargetFsMb}
                computedDefault={params.defaultFsMb}
                onChange={v => set('videoTargetFsMb', v)}
                min="0.05"
                step="0.5"
                helperText={`Passes -fs ${params.fsBytes} bytes (reserves margin for .${containerName} trailer).`}
              />
            )}

            {caps.supportsRcLookahead && (
              <AutoNumberField
                id="target_rc_lookahead"
                label="Lookahead (rc-lookahead)"
                override={settings.videoTargetRcLookahead}
                computedDefault={params.defaultRcLookahead}
                onChange={v => set('videoTargetRcLookahead', v)}
                min="0"
                max="250"
                step="5"
                enabled={settings.videoTargetRcLookaheadEnabled}
                onToggleEnabled={enabled => set('videoTargetRcLookaheadEnabled', enabled)}
                disabledText="FFmpeg default (omitted)"
                helperText={settings.videoTargetRcLookaheadEnabled
                  ? `Preset default is ${params.defaultRcLookahead} frames; 40–50 frames helps smooth VBV spikes.`
                  : `Omitted by default so FFmpeg uses the preset's lookahead (${params.defaultRcLookahead} frames).`}
              />
            )}

            {caps.supportsQcomp && activeMethod !== 'strict-cbr' && (
              <AutoNumberField
                id="target_qcomp"
                label="Quantizer curve (qcomp)"
                override={settings.videoTargetQcomp}
                computedDefault={params.defaultQcomp}
                onChange={v => set('videoTargetQcomp', v)}
                min="0"
                max="1"
                step="0.05"
                enabled={settings.videoTargetQcompEnabled}
                onToggleEnabled={enabled => set('videoTargetQcompEnabled', enabled)}
                disabledText="FFmpeg default (omitted)"
                helperText={settings.videoTargetQcompEnabled
                  ? `${encoderName} default is ${params.defaultQcomp}; higher favors complex scenes.`
                  : `Omitted by default so FFmpeg uses ${encoderName}'s native qcomp (${params.defaultQcomp}).`}
              />
            )}

            {caps.supportsGop && (
              <AutoNumberField
                id="target_gop"
                label="Keyframe interval -g (frames)"
                override={settings.videoTargetGop}
                computedDefault={params.defaultGop}
                onChange={v => set('videoTargetGop', v)}
                min="1"
                step="10"
                enabled={settings.videoTargetGopEnabled}
                onToggleEnabled={enabled => set('videoTargetGopEnabled', enabled)}
                disabledText="FFmpeg default (-g omitted)"
                helperText={settings.videoTargetGopEnabled
                  ? `Defaults to ${encoderName}'s native ${params.defaultGop} frames; 240–300 frames is typical for VOD.`
                  : `Omitted by default so FFmpeg uses ${encoderName}'s native GOP (${params.defaultGop} frames).`}
              />
            )}
          </div>

          {advice && <SettingNote>{advice}</SettingNote>}
        </Subsection>
      ) : (
        <SettingNote>Enter a target file size greater than 0.</SettingNote>
      )}
    </div>
  );
};

export default TargetSizeSettings;
