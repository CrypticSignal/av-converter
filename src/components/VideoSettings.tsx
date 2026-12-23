/**
 * The converter's settings for the Video output type, which re-encodes (or stream-copies)
 * the video with one of VIDEO_ENCODERS (see src/videoEncoders.tsx). Homepage.tsx shows these
 * when Video is picked.
 */
import React, { useEffect, useRef } from 'react';
import type { FormatSettings, SetSetting } from '../formats';
import { videoHasAudio } from '../utils/createFFmpegArgs';
import {
  CONTAINERS, VIDEO_AUDIO_FORMATS, VIDEO_ENCODERS, type Container, containerHoldsAudio, defaultVideoAudioOf,
  usesOriginalContainer, videoAudioEncodingOf, videoContainerOf, videoEncoderOf,
} from '../videoEncoders';
import ChoiceGroup from './ChoiceGroup';
import DownmixControl from './DownmixControl';
import SelectField from './SelectField';
import SettingNote from './SettingNote';
import TextField from './TextField';

interface Props {
  settings: FormatSettings;
  set: SetSetting;
  /** The selected video file's container, when a video file is chosen and its container is known. */
  originalContainer?: Container;
}

/** A titled group of related settings within a step, e.g. a video's audio settings. */
const Subsection = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="mt-5 rounded-2xl bg-white/[0.03] ring-1 ring-white/[0.06] px-4 pt-3 pb-2">
    <h3 className="text-left text-xs font-semibold uppercase tracking-wider text-slate-400">{title}</h3>
    {children}
  </section>
);

/** Frame rate and size presets: original, percentage scales, common values, and custom input. */
const withPresets = (values: string[], unit: string) => [
  ['original', 'Original'] as const,
  ['50%', '50% (half)'] as const,
  ['25%', '25% (quarter)'] as const,
  ...values.map(value => [value, `${value} ${unit}`] as const),
  ['custom', 'Custom…'] as const,
];
const FPS_OPTIONS = withPresets(['60', '50', '30', '25', '24', '15', '12', '10', '5'], 'fps');
const WIDTH_OPTIONS = withPresets(['3840', '2560', '1920', '1280', '1024', '854', '640', '480', '320'], 'px');
const HEIGHT_OPTIONS = withPresets(['2160', '1440', '1080', '720', '576', '480', '360', '240'], 'px');

/** The "Video encoder" dropdown's options, grouped as in videoEncoders.tsx. */
const VIDEO_ENCODER_OPTIONS = Object.entries(VIDEO_ENCODERS).map(([value, { label, group }]) => [value, label, group] as const);

/**
 * Picking a container sets the audio to its default: not re-encoded when keeping the input's
 * original container (unless it forbids audio copy) or for MKV and NUT, which hold almost any
 * audio format, else re-encoded. A choice to remove the audio is kept. Switching the output type
 * to Video counts as picking its container. It isn't called on the first render, so settings
 * restored from the last visit aren't overwritten by defaults.
 */
export const useVideoAudioDefault = (settings: FormatSettings, set: SetSetting, originalContainer?: Container) => {
  const isVideo = settings.outputType === 'video';
  const container = videoContainerOf(settings, originalContainer);
  const isOriginal = usesOriginalContainer(settings, originalContainer);
  const defaultAudio = defaultVideoAudioOf(settings, originalContainer);
  const value = isVideo ? (isOriginal ? `original:${container}` : container) : '';
  const previous = useRef(value);
  useEffect(() => {
    if (previous.current === value) return;
    previous.current = value;
    if (isVideo && settings.videoAudio !== 'none') set('videoAudio', defaultAudio);
  }, [value, isVideo, defaultAudio, settings.videoAudio, set]);
};

/** The "Video encoder" and "Container" dropdowns, in the "Pick a format" step. */
export const VideoFormatPicker = ({ settings, set, originalContainer }: Props) => {
  const encoderName = videoEncoderOf(settings);
  const containers = VIDEO_ENCODERS[encoderName].containers;
  const canUseOriginal = Boolean(originalContainer && containers.includes(originalContainer));
  const containerValue = usesOriginalContainer(settings, originalContainer)
    ? 'original'
    : videoContainerOf(settings, originalContainer);
  return <>
    {/* Every video encoder in FFmpeg's WebAssembly build, in groups. */}
    <SelectField id="video_encoder" label="Video encoder" value={encoderName}
      onChange={value => set('videoEncoder', value)} options={VIDEO_ENCODER_OPTIONS} />
    {/* Only the containers this encoder can be written to, plus "Original" when a video file is selected. */}
    <SelectField id="video_container" label="Container" value={containerValue}
      onChange={value => set('videoContainer', value)}
      options={[
        ...(canUseOriginal ? [['original', `Original (.${originalContainer})`] as const] : []),
        ...containers.map(name => [name, CONTAINERS[name].label] as const),
      ]} />
  </>;
};

/** The "Encoder settings" step for video: quality/target size, frame rate and size, and audio. */
export const VideoEncoderSettings = ({ settings, set, originalContainer, audioTrackPicker, hasDuration = true }: Props & {
  /** The audio track picker, when the file has several audio tracks. */
  audioTrackPicker: React.ReactNode;
  /** Whether the video's duration is known (needed for target-size bitrate calculation). */
  hasDuration?: boolean;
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

  return <>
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
      <>
        <TextField
          id="video_target_mb"
          label="Target file size (MB)"
          type="number"
          min="0.5"
          step="0.5"
          value={settings.videoTargetMb}
          onChange={e => set('videoTargetMb', e.target.value)}
          className="mx-auto my-3 max-w-80"
          helperText="Sets the video bitrate from the clip's duration minus audio, keeping a small margin for container overhead (useful for Discord/email limits)."
        />
        {!hasDuration && (
          <SettingNote>
            Waiting for the video&apos;s duration so the bitrate can be calculated.
          </SettingNote>
        )}
      </>
    ) : (
      encoder.Panel && <encoder.Panel settings={settings} set={set} />
    )}

    {encoder.note && <SettingNote>{encoder.note}</SettingNote>}
    {!encoder.Panel && !encoder.note && <SettingNote>This encoder has no settings.</SettingNote>}

    {/* Frame rate and size, for re-encoded video (not stream copy). */}
    {!isCopy && (
      <Subsection title="Frame rate and size">
        <SelectField id="video_fps" label="Frame rate" value={settings.videoFps}
          onChange={value => set('videoFps', value)} options={FPS_OPTIONS} />
        {settings.videoFps === 'custom' && (
          <TextField
            id="video_fps_custom"
            label="Custom frame rate (fps)"
            type="number"
            min="1"
            max="240"
            step="0.1"
            placeholder="e.g. 23.976"
            value={settings.videoFpsCustom}
            onChange={e => set('videoFpsCustom', e.target.value)}
            className="mx-auto my-3 max-w-80"
          />
        )}
        <SelectField id="video_width" label="Width" value={settings.videoWidth}
          onChange={value => set('videoWidth', value)} options={WIDTH_OPTIONS} />
        {settings.videoWidth === 'custom' && (
          <TextField
            id="video_width_custom"
            label="Custom width (px)"
            type="number"
            min="2"
            step="2"
            placeholder="e.g. 720"
            value={settings.videoWidthCustom}
            onChange={e => set('videoWidthCustom', e.target.value)}
            className="mx-auto my-3 max-w-80"
          />
        )}
        <SelectField id="video_height" label="Height" value={settings.videoHeight}
          onChange={value => set('videoHeight', value)} options={HEIGHT_OPTIONS} />
        {settings.videoHeight === 'custom' && (
          <TextField
            id="video_height_custom"
            label="Custom height (px)"
            type="number"
            min="2"
            step="2"
            placeholder="e.g. 540"
            value={settings.videoHeightCustom}
            onChange={e => set('videoHeightCustom', e.target.value)}
            className="mx-auto my-3 max-w-80"
          />
        )}
        <SettingNote>
          Set only the width or the height (or 50% / 25%) to keep the video&apos;s aspect ratio; setting both can stretch it.
          A lower frame rate makes a smaller file (10 to 15 fps is typical for GIFs); a higher
          one than the video&apos;s own repeats frames rather than making it smoother.
        </SettingNote>
      </Subsection>
    )}

    {/* The audio settings, unless the container can't hold audio (e.g. GIF). */}
    {containerHoldsAudio(containerName) && (
      <Subsection title="Audio">
        {/* Re-encode, keep as it is (where the container allows it), or remove the audio. */}
        <ChoiceGroup ariaLabel="Audio" name="video_audio"
          // Containers that can't keep the audio as it is always re-encode it.
          value={settings.videoAudio === 'copy' && container.noAudioCopy ? 'encode' : settings.videoAudio}
          onChange={value => set('videoAudio', value)}
          options={[
            // A container with only one audio format names it here; others offer a choice below.
            ['encode', container.fixedAudio ? `Re-encode (${container.fixedAudio.label})` : 'Re-encode'],
            ...(!container.noAudioCopy ? [['copy', 'Do not re-encode'] as const] : []),
            ['none', 'Remove the audio'],
          ]} />
        {settings.videoAudio === 'copy' && !container.noAudioCopy && (
          <SettingNote>This fails if the container can&apos;t hold the audio&apos;s format; re-encoding always works.</SettingNote>
        )}
        {/* The audio format, from those the container can hold (AAC where it can), and its settings. */}
        {audioEncoder?.format && <>
          <SelectField id="video_audio_format" label="Audio format" value={audioEncoder.format}
            onChange={value => set('videoAudioFormat', value)}
            options={container.audioFormats!.map(name => [name, VIDEO_AUDIO_FORMATS[name].label] as const)} />
          {AudioPanel && <AudioPanel settings={settings} set={set} />}
        </>}
        {videoHasAudio(settings, originalContainer) && audioTrackPicker}
        {offersDownmix && <DownmixControl stereoOnly={Boolean(audioEncoder?.stereoOnly)}
          value={settings.downmixToStereo} onChange={value => set('downmixToStereo', value)} />}
      </Subsection>
    )}
  </>;
};
