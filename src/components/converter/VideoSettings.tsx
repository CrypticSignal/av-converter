/**
 * The converter's settings for the Video output type, which re-encodes (or stream-copies)
 * the video with one of VIDEO_ENCODERS (see src/config/videoEncoders.tsx). ConverterPage.tsx shows these
 * when Video is picked.
 */
import React, { lazy, Suspense } from 'react';
import { DEFAULT_SETTINGS, type FormatSettings, type SetSetting } from '../../config/formats';
import { videoHasAudio } from '../../ffmpeg/createFFmpegArgs';
import {
  CONTAINERS, VIDEO_AUDIO_FORMATS, VIDEO_ENCODERS, type OriginalContainer, containerHoldsAudio,
  usesOriginalContainer, videoAudioEncodingOf, videoContainerOf, videoEncoderOf,
} from '../../config/videoEncoders';
import ChoiceGroup from '../ui/ChoiceGroup';
import { DimensionFields, FPS_OPTIONS, PresetSelectWithCustom } from './DimensionFields';
import DownmixControl from './DownmixControl';
import SelectField from '../ui/SelectField';
import SettingNote from '../ui/SettingNote';
import Subsection from '../ui/Subsection';

const TargetSizeSettings = lazy(() => import('./TargetSizeSettings'));

interface Props {
  settings: FormatSettings;
  set: SetSetting;
  /** The selected video file's container ('unknown' if unmapped, undefined when no video is selected). */
  originalContainer?: OriginalContainer;
}

/** The "Video encoder" dropdown's options, grouped as in videoEncoders.tsx. */
const VIDEO_ENCODER_OPTIONS = Object.entries(VIDEO_ENCODERS).map(([value, { label, group }]) => [value, label, group] as const);

/** The "Video encoder" and "Container" dropdowns, in the "Pick a format" step. */
export const VideoFormatPicker = ({
  settings,
  set,
  originalContainer,
  originalExtension,
}: Props & { /** The selected video file's lowercase extension (without dot), e.g. 'm4v' or 'mp4'. */ originalExtension?: string }) => {
  const encoderName = videoEncoderOf(settings);
  const encoder = VIDEO_ENCODERS[encoderName];
  const containers = encoder.containers;
  const knownOriginal = originalContainer && originalContainer !== 'unknown' ? originalContainer : undefined;
  const canUseOriginal = Boolean(knownOriginal && containers.includes(knownOriginal));
  const originalLabelExt = originalExtension || knownOriginal;
  const containerValue = usesOriginalContainer(settings, originalContainer)
    ? 'original'
    : videoContainerOf(settings, originalContainer);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {/* Every video encoder in FFmpeg's WebAssembly build, in groups. */}
        <SelectField
          id="video_encoder"
          label="Video encoder"
          value={encoderName}
          onChange={value => set('videoEncoder', value)}
          options={VIDEO_ENCODER_OPTIONS}
        />
        {/* Only the containers this encoder can be written to, plus "Original" when a video file is selected. */}
        <SelectField
          id="video_container"
          label="Container"
          value={containerValue}
          onChange={value => set('videoContainer', value)}
          options={[
            ...(canUseOriginal ? [['original', `Original (.${originalLabelExt})`] as const] : []),
            ...containers.map(name => [name, CONTAINERS[name].label] as const),
          ]}
        />
      </div>

      {/* Contextual encoder info/compatibility callout positioned close to the relevant dropdowns. */}
      {encoder.note && (
        <SettingNote variant="callout" tone={encoderName === 'copy' ? 'warning' : 'info'}>
          {encoder.note}
        </SettingNote>
      )}
    </div>
  );
};

/** The "Encoder settings" step for video: quality/target size, frame rate and size, and audio. */
export const VideoEncoderSettings = ({
  settings,
  set,
  originalContainer,
  audioTrackPicker,
  clipDuration,
  probedFps,
  probedHeight,
  hasAudioStream,
  audioBitrate,
  outputAudioTracks,
  estimatedOutputBytes,
  unconstrainedCrfBytes,
  isFrameRateAndSizeEnabled,
  onToggleFrameRateAndSize,
}: Props & {
  /** The audio track picker, when the file has several audio tracks. */
  audioTrackPicker: React.ReactNode;
  /** Active clip duration in seconds (trimmed range if set, otherwise probed full duration). */
  clipDuration?: number;
  probedFps?: number;
  probedHeight?: number;
  hasAudioStream?: boolean;
  audioBitrate?: number;
  outputAudioTracks?: number;
  estimatedOutputBytes?: number | null;
  unconstrainedCrfBytes?: number | null;
  /** Whether the optional "Frame rate and size" section is enabled. */
  isFrameRateAndSizeEnabled: boolean;
  onToggleFrameRateAndSize: (enabled: boolean) => void;
}) => {
  const encoderName = videoEncoderOf(settings);
  const encoder = VIDEO_ENCODERS[encoderName];
  const isCopy = encoderName === 'copy';
  const containerName = videoContainerOf(settings, originalContainer);
  const container = CONTAINERS[containerName];
  const usesTargetSize = Boolean(encoder.supportsTargetSize && settings.videoQualityMode === 'size');
  // Whether the audio is re-encoded, rather than kept as it is or left out.
  const reencodesAudio = videoHasAudio(settings, originalContainer) && (settings.videoAudio === 'encode' || Boolean(container.noAudioCopy));
  // How the audio is encoded then: the container's fixed audio, or the chosen audio format.
  const audioEncoder = reencodesAudio ? videoAudioEncodingOf(settings, originalContainer) : undefined;
  // The chosen audio format's settings, when it's one the user picks.
  const AudioPanel = audioEncoder?.format && VIDEO_AUDIO_FORMATS[audioEncoder.format].Panel;
  // Downmixing is offered when the audio is encoded, unless the container sets the channels
  // itself (DV is always stereo, AMV always mono).
  const offersDownmix = Boolean(audioEncoder && !audioEncoder.args.includes('-ac'));

  return (
    <div className="space-y-3.5">
      {/* Quality mode toggle (CRF vs Target file size) for CRF-based encoders. */}
      {encoder.supportsTargetSize && (
        <ChoiceGroup
          ariaLabel="Video quality mode"
          name="video_quality_mode"
          value={settings.videoQualityMode}
          onChange={value => set('videoQualityMode', value)}
          options={[['crf', 'Quality (CRF)'], ['size', 'Target size (MB)']]}
        />
      )}

      {usesTargetSize ? (
        <Suspense
          fallback={
            <div className="rounded-xl border border-edge bg-surface-recessed px-3.5 py-4 text-xs text-fg-secondary">
              Loading target size settings…
            </div>
          }
        >
          <TargetSizeSettings
            settings={settings}
            set={set}
            originalContainer={originalContainer}
            clipDuration={clipDuration}
            probedFps={probedFps}
            probedHeight={probedHeight}
            hasAudioStream={hasAudioStream}
            audioBitrate={audioBitrate}
            outputAudioTracks={outputAudioTracks}
            estimatedOutputBytes={estimatedOutputBytes}
            unconstrainedCrfBytes={unconstrainedCrfBytes}
          />
        </Suspense>
      ) : (
        encoder.Panel && <div className="space-y-3"><encoder.Panel settings={settings} set={set} /></div>
      )}

      {!encoder.Panel && !encoder.note && <SettingNote>This encoder has no settings.</SettingNote>}

      {/* Frame rate and size, for re-encoded video (not stream copy). */}
      {!isCopy && (
        <Subsection
          title="Frame rate and size"
          enabled={isFrameRateAndSizeEnabled}
          onToggle={onToggleFrameRateAndSize}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <PresetSelectWithCustom
              id="video_fps"
              label="Frame rate"
              value={settings.videoFps}
              onChange={value => set('videoFps', value)}
              options={FPS_OPTIONS}
              customLabel="Custom frame rate (fps)"
              customValue={settings.videoFpsCustom}
              onCustomChange={value => set('videoFpsCustom', value)}
              min="1"
              max="240"
              step="0.1"
              placeholder="e.g. 23.976"
            />
            <DimensionFields idPrefix="video" settings={settings} set={set} />
          </div>
          <SettingNote>
            Set only the width or the height (or 50% / 25%) to keep the video&apos;s aspect ratio; setting both can stretch it.
            A lower frame rate makes a smaller file (10 to 15 fps is typical for GIFs); a higher
            one than the video&apos;s own repeats frames rather than making it smoother.
          </SettingNote>
        </Subsection>
      )}

      {/* The audio settings, unless the container can't hold audio (e.g. GIF). */}
      {containerHoldsAudio(containerName) && (
        <Subsection title="Audio" className={isCopy ? 'mt-0' : undefined}>
          {/* Re-encode, keep as it is (where the container allows it), or remove the audio. */}
          <ChoiceGroup
            ariaLabel="Audio"
            name="video_audio"
            // Containers that can't keep the audio as it is always re-encode it.
            value={settings.videoAudio === 'copy' && container.noAudioCopy ? 'encode' : settings.videoAudio}
            onChange={value => {
              set('videoAudio', value);
              if (value === 'encode') set('videoAudioFormat', DEFAULT_SETTINGS.videoAudioFormat);
            }}
            options={[
              // A container with only one audio format names it here; others offer a choice below.
              ['encode', container.fixedAudio ? `Re-encode (${container.fixedAudio.label})` : 'Re-encode'],
              ...(!container.noAudioCopy ? [['copy', 'Do not re-encode'] as const] : []),
              ['none', 'Remove the audio'],
            ]}
          />
          {settings.videoAudio === 'copy' && !container.noAudioCopy && !usesOriginalContainer(settings, originalContainer) && (
            <SettingNote variant="callout" tone="warning">
              This fails if the container can&apos;t hold the audio&apos;s format; re-encoding always works.
            </SettingNote>
          )}
          {/* The audio format, from those the container can hold (AAC where it can), and its settings. */}
          {audioEncoder?.format && (
            <div className="space-y-3">
              <SelectField
                id="video_audio_format"
                label="Audio format"
                value={audioEncoder.format}
                onChange={value => set('videoAudioFormat', value)}
                options={container.audioFormats!.map(name => [name, VIDEO_AUDIO_FORMATS[name].label] as const)}
              />
              {AudioPanel && <div className="space-y-2.5"><AudioPanel settings={settings} set={set} /></div>}
            </div>
          )}
          {videoHasAudio(settings, originalContainer) && audioTrackPicker}
          {offersDownmix && (
            <div className="border-t border-edge-subtle pt-2.5">
              <DownmixControl
                stereoOnly={Boolean(audioEncoder?.stereoOnly)}
                value={settings.downmixToStereo}
                onChange={value => set('downmixToStereo', value)}
              />
            </div>
          )}
        </Subsection>
      )}
    </div>
  );
};
