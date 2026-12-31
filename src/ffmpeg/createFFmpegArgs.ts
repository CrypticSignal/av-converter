import { FORMATS, type Codec, type FormatSettings } from '../config/formats';
import {
  CONTAINER_ALIASES,
  CONTAINER_MUXERS,
  CONTAINERS,
  VIDEO_ENCODERS,
  type OriginalContainer,
  containerHoldsAudio,
  originalContainerOf,
  videoAudioEncodingOf,
  videoContainerOf,
  videoEncoderOf,
  videoOutputFormatOf,
} from '../config/videoEncoders';
import { extensionOf } from '../utils/filename';
import {
  applyTargetSizeToEncoderArgs,
  resolveAudioBudgetKbps,
  resolveTargetSizeParams,
  TWO_PASS_LOG_FILES,
} from './targetSize';

/** Multi-pass execution plan produced by 2-Pass ABR or CRF-First + 2-Pass Fallback methods. */
export type MultiPassPlan =
  | {
      kind: 'two-pass';
      pass1Args: string[];
      pass2Args: string[];
      passLogFiles: string[];
    }
  | {
      kind: 'crf-then-two-pass';
      crfArgs: string[];
      pass1Args: string[];
      pass2Args: string[];
      maxBytes: number;
      passLogFiles: string[];
    };

/**
 * Output extension and optional FFmpeg `-f <muxer>` arguments when keeping the input's video:
 * preserves the input's container (and aliased extension, e.g. `.m4v` with `-f mp4`) if it can
 * hold the audio format, else falls back to `.mkv`.
 */
export const keepVideoFormat = (codec: Codec, inputFilename: string): { extension: string; formatArgs: string[] } => {
  const container = originalContainerOf(inputFilename);
  if (!container) return { extension: '.mkv', formatArgs: [] };
  const audioFormats: readonly string[] = CONTAINERS[container].audioFormats ?? [];
  if (!audioFormats.includes(codec)) return { extension: '.mkv', formatArgs: [] };
  const inputExt = extensionOf(inputFilename);
  if (inputExt && inputExt !== container && Object.hasOwn(CONTAINER_ALIASES, inputExt)) {
    const muxer = CONTAINER_MUXERS[container];
    return { extension: `.${inputExt}`, formatArgs: muxer ? ['-f', muxer] : [] };
  }
  return { extension: `.${container}`, formatArgs: [] };
};

/**
 * The extension of the file that keeps the input's video: the input's own container, unless
 * it can't hold the audio format (or isn't a container we write), then MKV.
 */
export const keepVideoExtension = (codec: Codec, inputFilename: string): string =>
  keepVideoFormat(codec, inputFilename).extension;

/**
 * Make a user-typed name safe as an output filename: path separators would point into
 * a missing directory, characters Windows forbids would be altered by the browser, and
 * a leading "-" would make FFmpeg read the name as an option.
 */
export const sanitizeFilename = (name: string): string =>
  // eslint-disable-next-line no-control-regex -- Control characters are what it replaces.
  name.trim().replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/^-/, '_');

/**
 * For encoders that can't write more than two channels: downmix audio with more to stereo,
 * and leave mono as it is. (Some of them, such as WMA, fail on 5.1 audio rather than downmix it.)
 */
export const STEREO_AT_MOST = ['-af', 'aformat=channel_layouts=mono|stereo'];

/** The downmix arguments: always for stereo-only encoders, else when the user asks for it. */
const downmixArgs = (stereoOnly: boolean | undefined, downmixToStereo: boolean): string[] =>
  stereoOnly ? STEREO_AT_MOST : downmixToStereo ? ['-ac', '2'] : [];

/** Which audio goes into the output: one track, by its position among the file's audio tracks (0 is the first), or all of them. */
export type AudioTrack = number | 'all';

/** Whether a video output has audio: not when it's left out, or the container (e.g. GIF) can't hold any. */
export const videoHasAudio = (settings: FormatSettings, originalContainer?: OriginalContainer): boolean =>
  settings.videoAudio !== 'none' && containerHoldsAudio(videoContainerOf(settings, originalContainer));

const videoAllowsAllAudioTracks = (settings: FormatSettings, originalContainer?: OriginalContainer): boolean =>
  videoHasAudio(settings, originalContainer) && !CONTAINERS[videoContainerOf(settings, originalContainer)].singleAudioTrack;

const audioAllowsAllAudioTracks = (codec: Codec, settings: FormatSettings, inputFilename?: string): boolean => {
  if (FORMATS[codec].allAudioTracks) return true;
  if (!FORMATS[codec].keepVideo || !settings.isKeepVideo) return false;
  // Some containers (e.g. FLV) hold only one audio track.
  const extension = inputFilename && keepVideoExtension(codec, inputFilename);
  const container = extension ? originalContainerOf(`x${extension}`) : undefined;
  return !(container && CONTAINERS[container].singleAudioTrack);
};

/**
 * Whether the output can hold several audio tracks: MKA, any output that keeps the video
 * (unless its container holds one track only), and a re-encoded video whose container allows it.
 */
export const allowsAllAudioTracks = (codec: Codec, settings: FormatSettings, inputFilename?: string): boolean =>
  settings.outputType === 'video'
    ? videoAllowsAllAudioTracks(settings, inputFilename ? (originalContainerOf(inputFilename) ?? 'unknown') : undefined)
    : audioAllowsAllAudioTracks(codec, settings, inputFilename);

const checkAudioTrack = (audioTrack: AudioTrack, allowsAll: boolean) => {
  if (audioTrack === 'all' ? !allowsAll : !(Number.isSafeInteger(audioTrack) && audioTrack >= 0)) {
    throw new Error('Choose a valid audio track.');
  }
};

/** The part of the input to convert, in seconds. */
export interface Trim {
  start: number;
  end: number;
  /**
   * Optional microsecond-ceiling start timestamp (>= true keyframe PTS) used for stream-copy `-ss`
   * when `start` was floored from a repeating rational timestamp (e.g. 43/30). Re-encoding uses
   * `start` (<= true PTS) so FFmpeg's `accurate_seek` never drops the start keyframe.
   */
  copyStart?: number;
  /** Format -ss and -t to microseconds so stream-copy input seeks land on the exact IDR frame. */
  exact?: boolean;
  /** Exact video packet count between start and end IDR frames (prevents B-frame DTS overshoot on stream copy). */
  frameCount?: number;
  /** True when trimming to the end of the file (EOF), so -t is omitted and no final frames are clipped. */
  toEnd?: boolean;
}

/** Normalized crop rectangle (0..1 relative to the rotated video frame). */
export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Additional per-file context and visual edits for a video conversion. */
export interface VideoEditOptions {
  crop?: CropRect | null;
  /** Clockwise rotation angle in degrees (-180..180). */
  rotate?: number;
  /** Probed input video dimensions in pixels. */
  width?: number;
  height?: number;
  /** Probed input video frame rate in fps. */
  fps?: number;
  /** Probed full input duration in seconds (used for target-size mode when not trimmed). */
  duration?: number;
  /** False when ffprobe confirmed the input has no audio streams. */
  hasAudioStream?: boolean;
  /** Probed bitrate (in bits/sec) of the selected audio track(s), used when copying audio. */
  audioBitrate?: number;
  /** Number of audio tracks included in the output (defaults to 1). */
  outputAudioTracks?: number;
}

/** Seconds as FFmpeg takes them: to the millisecond normally, or microsecond for exact IDR cuts. */
const seconds = (value: number, exact = false) => {
  const scale = exact ? 1_000_000 : 1000;
  return String(Math.round(value * scale) / scale);
};

/** Build pre-input `-ss` and post-input `-t` arguments for a trim range. */
const trimArgs = (
  trim?: Trim,
  options?: { isCopy?: boolean; hasAudio?: boolean },
): { seek: string[]; length: string[] } => {
  const hasExactVideoCount = Boolean(options?.isCopy && trim?.frameCount && trim.frameCount > 0);
  // Omit -t when cutting to EOF, or when stream-copying video-only with an exact -frames:v count
  // so -t can never prematurely clip the final B-frames before frameCount is reached.
  const needsDurationLimit = Boolean(trim && !trim.toEnd && (!hasExactVideoCount || options?.hasAudio));
  const seekTime = options?.isCopy && trim?.copyStart !== undefined ? trim.copyStart : trim?.start;
  return {
    seek: trim && seekTime !== undefined && seekTime > 0 ? ['-ss', seconds(seekTime, trim.exact)] : [],
    length: needsDurationLimit ? ['-t', seconds(trim!.end - trim!.start, trim!.exact)] : [],
  };
};

/** Round down to the nearest even integer >= 2 (required by yuv420p encoders). */
export const evenFloor = (value: number) => Math.max(2, Math.floor(value / 2) * 2);

/** True when a normalized crop covers essentially the entire frame and can be omitted. */
export const isFullFrameCrop = (crop: CropRect): boolean =>
  crop.x <= 0.005 && crop.y <= 0.005 && crop.w >= 0.99 && crop.h >= 0.99;

/** Frame dimensions after applying `rotate` degrees clockwise. */
export const rotatedDimensions = (
  width: number | undefined,
  height: number | undefined,
  rotate = 0,
): { width: number; height: number } | null => {
  if (!width || !height) return null;
  const deg = ((Math.round(rotate * 100) / 100) % 360 + 360) % 360;
  if (deg === 0 || deg === 180) return { width, height };
  if (deg === 90 || deg === 270) return { width: height, height: width };
  const rad = (deg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  return {
    width: evenFloor(width * cos + height * sin),
    height: evenFloor(width * sin + height * cos),
  };
};

/** Build the FFmpeg rotation filter for `rotate` degrees clockwise, or null for 0°. */
export const resolveRotateFilter = (rotate = 0): string | null => {
  const norm = ((Math.round(rotate * 100) / 100) % 360 + 360) % 360;
  if (norm === 0) return null;
  if (norm === 90) return 'transpose=1';
  if (norm === 180) return 'transpose=2,transpose=2';
  if (norm === 270) return 'transpose=2';
  const signed = norm > 180 ? norm - 360 : norm;
  const rad = ((signed * Math.PI) / 180).toFixed(4);
  return `rotate=${rad}:ow=rotw(${rad}):oh=roth(${rad}):fillcolor=black`;
};

/** Build an even-aligned FFmpeg crop filter relative to the rotated input dimensions. */
export const resolveCropFilter = (
  crop: CropRect | null | undefined,
  width: number | undefined,
  height: number | undefined,
  rotate = 0,
): string | null => {
  if (!crop || isFullFrameCrop(crop)) return null;
  const dims = rotatedDimensions(width, height, rotate);
  if (!dims) return null;
  const x = Math.max(0, Math.floor(Math.max(0, Math.min(0.98, crop.x)) * dims.width / 2) * 2);
  const y = Math.max(0, Math.floor(Math.max(0, Math.min(0.98, crop.y)) * dims.height / 2) * 2);
  const w = evenFloor(Math.min(dims.width - x, Math.max(2, crop.w * dims.width)));
  const h = evenFloor(Math.min(dims.height - y, Math.max(2, crop.h * dims.height)));
  return `crop=${w}:${h}:${x}:${y}`;
};

/** Resolve a width or height dropdown + custom value into an FFmpeg scale expression. */
const resolveScaleAxis = (value: string, customValue: string, axis: 'iw' | 'ih'): string | undefined => {
  if (value === 'original') return undefined;
  const pct = value.match(/^(\d+)%$/);
  if (pct) {
    const ratio = Number(pct[1]) / 100;
    return ratio > 0 && ratio <= 4 ? `trunc(${axis}*${ratio}/2)*2` : undefined;
  }
  const raw = value === 'custom' ? customValue.trim() : value;
  const px = Number(raw);
  if (!Number.isFinite(px) || px < 2) {
    if (value === 'custom' && raw !== '') throw new Error(`Enter a valid custom ${axis === 'iw' ? 'width' : 'height'} in pixels (at least 2).`);
    return undefined;
  }
  return String(Math.round(px / 2) * 2);
};

/** Resolve the FPS dropdown + custom value into a positive numeric FPS, or undefined for original. */
export const resolveVideoFps = (settings: FormatSettings, probedFps?: number): number | undefined => {
  if (settings.videoFps === 'original') return undefined;
  const pct = settings.videoFps.match(/^(\d+)%$/);
  if (pct) {
    if (!probedFps || probedFps <= 0) return undefined;
    return Math.round(probedFps * (Number(pct[1]) / 100) * 100) / 100;
  }
  const raw = settings.videoFps === 'custom' ? settings.videoFpsCustom.trim() : settings.videoFps;
  const fps = Number(raw);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
    if (settings.videoFps === 'custom' && raw !== '') throw new Error('Enter a valid custom frame rate between 1 and 240 fps.');
    return undefined;
  }
  return fps;
};

/**
 * Build the video/image filter chain in canonical order: rotation, crop, optional frame rate, and scale.
 * With only a width or a height set, the other follows the aspect ratio (-2 rounds it to even).
 */
export const frameFilters = (
  settings: FormatSettings,
  edits?: VideoEditOptions,
  includeFps = true,
): string[] => {
  const filters: string[] = [];
  const rotate = resolveRotateFilter(edits?.rotate);
  if (rotate) filters.push(rotate);
  const crop = resolveCropFilter(edits?.crop, edits?.width, edits?.height, edits?.rotate);
  if (crop) filters.push(crop);
  if (includeFps) {
    const fps = resolveVideoFps(settings, edits?.fps);
    if (fps !== undefined) filters.push(`fps=${fps}`);
  }
  const width = resolveScaleAxis(settings.videoWidth, settings.videoWidthCustom, 'iw');
  const height = resolveScaleAxis(settings.videoHeight, settings.videoHeightCustom, 'ih');
  if (width || height) filters.push(`scale=${width ?? -2}:${height ?? -2}`);
  return filters;
};

/**
 * Add `filters` to the start of the encoder's own -vf, if it has one (e.g. GIF's palette, or
 * fitting DV's fixed frame size), as FFmpeg only uses the last -vf it's given.
 */
const withFilters = (encoderArgs: string[], filters: string[]): string[] => {
  if (!filters.length) return encoderArgs;
  const vf = encoderArgs.indexOf('-vf');
  if (vf === -1) return ['-vf', filters.join(','), ...encoderArgs];
  return encoderArgs.map((arg, i) => (i === vf + 1 ? `${filters.join(',')},${arg}` : arg));
};

/**
 * Build the FFmpeg arguments that re-encode (or stream-copy) the first video stream of `inputFilename`
 * with the chosen video encoder, saved as `outputName` plus the container's extension. `threadArgs`
 * go right after the input (see videoThreadArgs in manualCommand.ts). With `trim`, only that
 * part of the input is converted.
 */
export const createVideoArgs = (
  inputFilename: string,
  settings: FormatSettings,
  outputName: string,
  audioTrack: AudioTrack,
  threadArgs: string[] = [],
  trim?: Trim,
  edits?: VideoEditOptions,
): { ffmpegArgs: string[]; outputFilename: string; multiPass?: MultiPassPlan } => {
  const originalContainer: OriginalContainer = originalContainerOf(inputFilename) ?? 'unknown';
  const encoderName = videoEncoderOf(settings);
  const encoder = VIDEO_ENCODERS[encoderName];
  const containerName = videoContainerOf(settings, originalContainer);
  const container = CONTAINERS[containerName];
  checkAudioTrack(audioTrack, videoAllowsAllAudioTracks(settings, originalContainer));

  const isCopy = encoderName === 'copy';
  const hasAudio = videoHasAudio(settings, originalContainer);
  // The first video stream. 'V' leaves out cover art, which isn't really video.
  const mapArgs = ['-map', '0:V:0'];
  if (hasAudio) {
    // '?' allows inputs without audio.
    mapArgs.push('-map', audioTrack === 'all' ? '0:a?' : `0:a:${audioTrack}?`);
  }

  const audioArgs: string[] = [];
  if (hasAudio) {
    if (settings.videoAudio === 'copy' && !container.noAudioCopy) {
      audioArgs.push('-c:a', 'copy');
    } else {
      const audio = videoAudioEncodingOf(settings, originalContainer)!;
      audioArgs.push(...audio.args);
      // Some containers set the channels themselves (e.g. AMV is always mono).
      if (!audio.args.includes('-ac')) audioArgs.push(...downmixArgs(audio.stereoOnly, settings.downmixToStereo));
    }
  }

  const outputHasAudio = hasAudio && edits?.hasAudioStream !== false;
  // -ss before -i seeks the input (quickly, and still frame-accurate when re-encoding or on an IDR frame);
  // -t then sets the output's length (omitted when cutting to EOF or video-only stream copy with -frames:v).
  const { seek, length } = trimArgs(trim, { isCopy, hasAudio: outputHasAudio });
  const effectiveThreads = isCopy ? [] : threadArgs;
  const { extension: outputExt, formatArgs } = videoOutputFormatOf(settings, inputFilename, originalContainer);
  const outputFilename = `${sanitizeFilename(outputName)}.${outputExt}`;
  const filters = isCopy ? [] : frameFilters(settings, edits);
  const baseEncoderArgs = encoder.args?.(settings, containerName) ?? [];

  if (!isCopy && encoder.supportsTargetSize && settings.videoQualityMode === 'size') {
    const targetMb = Number(settings.videoTargetMb);
    if (!Number.isFinite(targetMb) || targetMb <= 0) {
      throw new Error('Enter a valid target size in MB.');
    }
    const clipDuration = trim ? Math.max(trim.end - trim.start, 0.1) : edits?.duration;
    if (!clipDuration || clipDuration <= 0) {
      throw new Error('Target size requires knowing the video\'s duration. Wait for file information to load, or switch to Quality (CRF).');
    }

    const audioKbps = resolveAudioBudgetKbps(settings, containerName, {
      originalContainer,
      hasAudioStream: edits?.hasAudioStream,
      audioBitrateBps: edits?.audioBitrate,
      outputAudioTracks: edits?.outputAudioTracks,
      hasVideoAudio: hasAudio,
    });
    let effectiveFps = edits?.fps;
    try {
      effectiveFps = resolveVideoFps(settings, edits?.fps) ?? edits?.fps;
    } catch {
      // Keep probed fps if custom fps is temporarily invalid while typing.
    }

    const params = resolveTargetSizeParams({
      settings,
      encoderName,
      container: containerName,
      clipDurationSec: clipDuration,
      audioKbps,
      fps: effectiveFps,
    });
    if (!params) {
      throw new Error('Enter a valid target size in MB.');
    }

    const faststartArgs = containerName === 'mp4' || containerName === 'mov' ? ['-movflags', '+faststart'] : [];
    const buildFinalArgs = (videoArgs: string[], extraOutputArgs: string[] = []): string[] => [
      ...seek, '-i', inputFilename, ...effectiveThreads, ...length,
      ...mapArgs, '-c:v', encoderName, ...withFilters(videoArgs, filters),
      ...audioArgs, ...faststartArgs, ...extraOutputArgs, ...formatArgs, outputFilename,
    ];
    const buildPass1Args = (videoArgs: string[]): string[] => [
      ...seek, '-i', inputFilename, ...effectiveThreads, ...length,
      '-map', '0:V:0', '-c:v', encoderName, ...withFilters(videoArgs, filters),
      '-an', '-f', 'null', '-',
    ];

    if (params.method === '2pass-abr') {
      const pass1Args = buildPass1Args(applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, '2pass-1'));
      const pass2Args = buildFinalArgs(applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, '2pass-2'));
      return {
        ffmpegArgs: pass2Args,
        outputFilename,
        multiPass: {
          kind: 'two-pass',
          pass1Args,
          pass2Args,
          passLogFiles: TWO_PASS_LOG_FILES,
        },
      };
    }

    if (params.method === 'crf-then-2pass') {
      const crfArgs = buildFinalArgs(applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, 'crf-pure'));
      const pass1Args = buildPass1Args(applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, '2pass-1'));
      const pass2Args = buildFinalArgs(applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, '2pass-2'));
      return {
        ffmpegArgs: crfArgs,
        outputFilename,
        multiPass: {
          kind: 'crf-then-two-pass',
          crfArgs,
          pass1Args,
          pass2Args,
          maxBytes: params.maxBytes,
          passLogFiles: TWO_PASS_LOG_FILES,
        },
      };
    }

    if (params.method === 'hard-cutoff') {
      const videoArgs = applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, 'hard-cutoff');
      return {
        ffmpegArgs: buildFinalArgs(videoArgs, ['-fs', String(params.fsBytes)]),
        outputFilename,
      };
    }

    const variant = params.method === 'strict-cbr'
      ? 'strict-cbr'
      : params.method === '1pass-abr'
        ? '1pass-abr'
        : 'capped-crf';
    const videoArgs = applyTargetSizeToEncoderArgs(encoderName, baseEncoderArgs, params, variant);
    return {
      ffmpegArgs: buildFinalArgs(videoArgs),
      outputFilename,
    };
  }

  const args = [...mapArgs, '-c:v', encoderName, ...withFilters(baseEncoderArgs, filters)];
  if (isCopy && trim?.frameCount && trim.frameCount > 0) {
    args.push('-frames:v', String(trim.frameCount));
  }
  args.push(...audioArgs);
  // Normalize negative initial DTS/PTS (e.g. B-frame reordering or audio lead-in) on stream-copy trims.
  if (isCopy && trim) args.push('-avoid_negative_ts', 'make_zero');

  // MKV refuses video packets without a PTS. Inputs from containers that don't need one (e.g.
  // MPEG-PS/VOB, or AVI with B-frames) can lack them when stream-copying, so make missing ones up.
  const genpts = isCopy && containerName === 'mkv' ? ['-fflags', '+genpts'] : [];
  return {
    ffmpegArgs: [...genpts, ...seek, '-i', inputFilename, ...effectiveThreads, ...length, ...args, ...formatArgs, outputFilename],
    outputFilename,
  };
};

/** Build the FFmpeg arguments that convert `inputFilename` to `codec`, saved as `outputName` plus an extension. */
export const createFFmpegArgs = (
  inputFilename: string,
  codec: Codec,
  settings: FormatSettings,
  outputName: string,
  audioTrack: AudioTrack,
  trim?: Trim,
): { ffmpegArgs: string[]; outputFilename: string } => {
  const format = FORMATS[codec];
  const keepVideo = Boolean(format.keepVideo && settings.isKeepVideo);
  checkAudioTrack(audioTrack, audioAllowsAllAudioTracks(codec, settings, inputFilename));

  // With the video, keep the input's container if it can hold the audio format; otherwise use MKV.
  const inputExtension = extensionOf(inputFilename);
  const keepVideoTarget = keepVideo ? keepVideoFormat(codec, inputFilename) : undefined;
  const extension = keepVideoTarget ? keepVideoTarget.extension : format.extension;
  const formatArgs = keepVideoTarget ? keepVideoTarget.formatArgs : [];

  // Say exactly which streams go into the output. Once there's a -map, FFmpeg adds nothing
  // else by itself, so an audio file never picks up video and a single-track file never
  // gets several audio tracks.
  const args = ['-map', audioTrack === 'all' ? '0:a' : `0:a:${audioTrack}`];
  if (keepVideo) {
    // The video, copied as it is. 'V' leaves out cover art; '?' allows inputs without video.
    args.unshift('-map', '0:V?');
    args.push('-c:V', 'copy');
    if (trim?.frameCount && trim.frameCount > 0) args.push('-frames:v', String(trim.frameCount));
    // MKV to MKV: copy the subtitles and attachments (such as fonts) too. Subtitles from
    // other containers (e.g. MP4's mov_text) can't be copied into MKV, so they're left out.
    if (inputExtension === 'mkv' && extension === '.mkv') args.push('-map', '0:s?', '-map', '0:t?', '-c:s', 'copy');
  }
  args.push(...format.args(settings));
  if (!format.copiesAudio) args.push(...downmixArgs(format.stereoOnly, settings.downmixToStereo));
  if (keepVideo && trim) args.push('-avoid_negative_ts', 'make_zero');

  const { seek, length } = trimArgs(trim, { isCopy: keepVideo, hasAudio: true });
  const outputFilename = sanitizeFilename(outputName) + extension;
  // MKV refuses video packets without a PTS. Inputs from containers that don't need one (e.g.
  // MPEG-PS, or AVI with B-frames) can lack them, so make the missing ones up. Containers that
  // keep the input's own container have no such problem.
  const genpts = keepVideo && extension === '.mkv' ? ['-fflags', '+genpts'] : [];
  return { ffmpegArgs: [...genpts, ...seek, '-i', inputFilename, ...length, ...args, ...formatArgs, outputFilename], outputFilename };
};

export interface ImageConvertOptions {
  /** True when grabbing a single frame from a video input. */
  isVideoInput?: boolean;
  /** Timestamp in seconds to extract when capturing a video frame. */
  frameTime?: number;
  crop?: CropRect | null;
  /** Clockwise rotation angle in degrees (-180..180). */
  rotate?: number;
  width?: number;
  height?: number;
}

/**
 * Build FFmpeg arguments to convert a still image or extract a single frame from a video
 * to PNG, JPEG, WebP, or GIF, applying optional rotation, crop, and resize filters.
 */
export const createImageArgs = (
  inputFilename: string,
  settings: FormatSettings,
  outputName: string,
  options: ImageConvertOptions = {},
): { ffmpegArgs: string[]; outputFilename: string } => {
  const format = settings.imageFormat;
  const seek = options.isVideoInput && options.frameTime && options.frameTime > 0
    ? ['-ss', seconds(options.frameTime)]
    : [];

  const filters = frameFilters(settings, options, false);
  const baseArgs = format === 'gif'
    ? ['-vf', 'split[a][b];[a]palettegen[p];[b][p]paletteuse']
    : [];
  const args = withFilters(baseArgs, filters);

  const quality = Math.max(1, Math.min(100, Math.round(Number(settings.imageQuality) || 82)));
  if (format === 'jpg') {
    // Map 1..100 quality -> FFmpeg MJPEG -q:v 31..2 (lower is better quality).
    const q = Math.max(2, Math.min(31, Math.round(31 - ((quality - 1) / 99) * 29)));
    args.push('-q:v', String(q));
  } else if (format === 'webp') {
    args.push('-quality', String(quality));
  }

  if (options.isVideoInput) args.push('-frames:v', '1');

  const outputFilename = `${sanitizeFilename(outputName)}.${format}`;
  return {
    ffmpegArgs: [...seek, '-i', inputFilename, ...args, outputFilename],
    outputFilename,
  };
};

export interface ConversionArgsRequest {
  inputFilename: string;
  codec: Codec;
  settings: FormatSettings;
  outputName: string;
  audioTrack: AudioTrack;
  isImageInput: boolean;
  frameCaptureMode: boolean;
  frameTime: number;
  threadArgs?: string[];
  trim?: Trim;
  edits?: VideoEditOptions;
}

/**
 * Single dispatcher for building FFmpeg arguments from UI settings (image, video, or audio).
 * Used by both the live command preview and actual conversion so they can never drift apart.
 */
export const buildConversionArgs = ({
  inputFilename,
  codec,
  settings,
  outputName,
  audioTrack,
  isImageInput,
  frameCaptureMode,
  frameTime,
  threadArgs = [],
  trim,
  edits,
}: ConversionArgsRequest): { ffmpegArgs: string[]; outputFilename: string; multiPass?: MultiPassPlan } => {
  if (settings.outputType === 'image') {
    return createImageArgs(inputFilename, settings, outputName, {
      isVideoInput: !isImageInput,
      frameTime: frameCaptureMode ? frameTime : undefined,
      crop: edits?.crop,
      rotate: edits?.rotate,
      width: edits?.width,
      height: edits?.height,
    });
  }
  if (settings.outputType === 'video') {
    return createVideoArgs(inputFilename, settings, outputName, audioTrack, threadArgs, trim, edits);
  }
  return createFFmpegArgs(inputFilename, codec, settings, outputName, audioTrack, trim);
};
