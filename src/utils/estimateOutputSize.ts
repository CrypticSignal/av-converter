import { FORMATS, type Codec, type FormatSettings } from '../formats';
import {
  CONTAINERS,
  VIDEO_ENCODERS,
  type Container,
  videoAudioEncodingOf,
  videoContainerOf,
  videoEncoderOf,
} from '../videoEncoders';
import {
  resolveVideoFps,
  rotatedDimensions,
  videoHasAudio,
  type CropRect,
  type Trim,
} from './createFFmpegArgs';

export interface EstimateInput {
  fileSize: number;
  codec: Codec;
  settings: FormatSettings;
  hasVideoStream: boolean;
  isImageInput: boolean;
  originalContainer?: Container;
  /** False when ffprobe confirmed the input has no audio streams. */
  hasAudioStream?: boolean;
  /** Probed bitrate (in bits/sec) of the selected audio track(s), used when copying audio. */
  audioBitrate?: number;
  /** Combined probed bitrate (in bits/sec) of all audio tracks in the input file. */
  inputAudioBitrate?: number;
  /** Number of audio tracks included in the output (defaults to 1). */
  outputAudioTracks?: number;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  trim?: Trim | null;
  crop?: CropRect | null;
  rotate?: number;
}

const MP3_VBR_KBPS = [245, 225, 190, 175, 165, 130, 115, 100, 85, 65];
const FALLBACK_AUDIO_BPS = 160_000;

/** Approximate output bitrate in kbps for an Audio-mode format. */
const estimateAudioFormatBytes = (codec: Codec, settings: FormatSettings, clipDuration: number): number => {
  const dur = Math.max(clipDuration, 0.5);
  switch (codec) {
    case 'WAV': {
      const bitDepth = Number(settings.wavBitDepth) || 16;
      // Stereo 44.1 kHz PCM baseline.
      return Math.round(dur * 44_100 * 2 * (bitDepth / 8));
    }
    case 'FLAC':
    case 'ALAC':
    case 'CAF':
      // Typical lossless compression ratio (~760 kbps).
      return Math.round(dur * 95_000);
    case 'MKA':
      return Math.round(dur * 24_000);
    case 'AAC':
      return Math.round(((Number(settings.aacBitrate) || 192) * 1000 * dur) / 8);
    case 'AC3':
      return Math.round(((Number(settings.ac3Bitrate) || 640) * 1000 * dur) / 8);
    case 'DTS':
      return Math.round(((Number(settings.dtsBitrate) || 768) * 1000 * dur) / 8);
    case 'MP3': {
      const kbps = settings.mp3EncodingType === 'vbr'
        ? (MP3_VBR_KBPS[Number(settings.mp3VbrSetting)] ?? 190)
        : (Number(settings.mp3Bitrate) || 192);
      return Math.round((kbps * 1000 * dur) / 8);
    }
    case 'Opus':
      return Math.round(((Number(settings.opusBitrate) || 192) * 1000 * dur) / 8);
    case 'Vorbis': {
      const kbps = settings.vorbisEncodingType === 'vbr'
        ? 64 + (Number(settings.vorbisQuality) || 6) * 24
        : (Number(settings.vorbisBitrate) || 192);
      return Math.round((kbps * 1000 * dur) / 8);
    }
  }
};

/** Resolve output pixel dimensions after rotate, crop, and width/height scaling. */
const resolveOutputDimensions = (
  settings: FormatSettings,
  width: number | undefined,
  height: number | undefined,
  crop: CropRect | null | undefined,
  rotate: number | undefined,
): { width: number; height: number } | null => {
  const rotated = rotatedDimensions(width, height, rotate ?? 0);
  if (!rotated) return null;
  let curW = rotated.width;
  let curH = rotated.height;
  if (crop && !(crop.x <= 0.005 && crop.y <= 0.005 && crop.w >= 0.99 && crop.h >= 0.99)) {
    curW = Math.max(2, Math.round(curW * crop.w));
    curH = Math.max(2, Math.round(curH * crop.h));
  }
  const parseAxis = (value: string, custom: string, base: number): number | undefined => {
    if (value === 'original') return undefined;
    const pct = value.match(/^(\d+)%$/);
    if (pct) return Math.max(2, Math.round((base * Number(pct[1])) / 100));
    const n = Number(value === 'custom' ? custom.trim() : value);
    return Number.isFinite(n) && n >= 2 ? n : undefined;
  };
  const targetW = parseAxis(settings.videoWidth, settings.videoWidthCustom, curW);
  const targetH = parseAxis(settings.videoHeight, settings.videoHeightCustom, curH);
  if (targetW && targetH) return { width: targetW, height: targetH };
  if (targetW) return { width: targetW, height: Math.max(2, Math.round((targetW * curH) / curW)) };
  if (targetH) return { width: Math.max(2, Math.round((targetH * curW) / curH)), height: targetH };
  return { width: curW, height: curH };
};

interface VideoAudioEstimateOptions {
  originalContainer?: Container;
  hasAudioStream?: boolean;
  audioBitrate?: number;
  outputAudioTracks?: number;
}

/** Estimate audio track bytes inside a Video output. */
const estimateVideoAudioBytes = (
  settings: FormatSettings,
  clipDuration: number,
  options: VideoAudioEstimateOptions = {},
): number => {
  const { originalContainer, hasAudioStream, audioBitrate, outputAudioTracks = 1 } = options;
  if (hasAudioStream === false || !videoHasAudio(settings, originalContainer)) return 0;
  const dur = Math.max(clipDuration, 0.5);
  const tracks = Math.max(1, outputAudioTracks);
  const container = CONTAINERS[videoContainerOf(settings, originalContainer)];
  if (settings.videoAudio === 'copy' && !container.noAudioCopy) {
    const bps = audioBitrate && audioBitrate > 0 ? audioBitrate : FALLBACK_AUDIO_BPS * tracks;
    return Math.round((bps * dur) / 8);
  }
  const encoding = videoAudioEncodingOf(settings, originalContainer);
  if (!encoding) return 0;
  if (encoding.format === 'PCM') {
    const bitDepth = Number(settings.wavBitDepth) || 16;
    return Math.round(dur * 44_100 * 2 * (bitDepth / 8) * tracks);
  }
  if (encoding.format === 'FLAC' || encoding.format === 'ALAC') {
    return Math.round(dur * 95_000 * tracks);
  }
  if (encoding.format === 'MP3' && settings.mp3EncodingType === 'vbr') {
    const kbps = MP3_VBR_KBPS[Number(settings.mp3VbrSetting)] ?? 190;
    return Math.round(((kbps * 1000 * dur) / 8) * tracks);
  }
  if (encoding.format === 'Vorbis' && settings.vorbisEncodingType === 'vbr') {
    const kbps = 64 + (Number(settings.vorbisQuality) || 6) * 24;
    return Math.round(((kbps * 1000 * dur) / 8) * tracks);
  }
  const bitrateIdx = encoding.args.indexOf('-b:a');
  const match = bitrateIdx !== -1 ? encoding.args[bitrateIdx + 1]?.match(/^(\d+)k$/i) : null;
  if (match) {
    return Math.round(((Number(match[1]) * 1000 * dur) / 8) * tracks);
  }
  // Fixed-audio containers (e.g. DV/MXF 16-bit 48 kHz PCM, AMV IMA ADPCM, RoQ DPCM).
  const codecIdx = encoding.args.indexOf('-c:a');
  const audioCodec = codecIdx !== -1 ? encoding.args[codecIdx + 1] : '';
  if (audioCodec === 'pcm_s16le') {
    const arIdx = encoding.args.indexOf('-ar');
    const rate = arIdx !== -1 ? (Number(encoding.args[arIdx + 1]) || 48_000) : 48_000;
    return Math.round(dur * rate * 2 * 2 * tracks);
  }
  if (audioCodec === 'adpcm_ima_amv') return Math.round(((88 * 1000 * dur) / 8) * tracks);
  if (audioCodec === 'roq_dpcm') return Math.round(((352 * 1000 * dur) / 8) * tracks);
  return Math.round(((FALLBACK_AUDIO_BPS * dur) / 8) * tracks);
};

const CODEC_CRF: Record<string, { value: (s: FormatSettings) => number; ref: number; factor: number }> = {
  libx264: { value: s => Number(s.x264Crf) || 23, ref: 23, factor: 1.0 },
  libx265: { value: s => Number(s.x265Crf) || 28, ref: 28, factor: 0.68 },
  'libvpx-vp9': { value: s => Number(s.vpxCrf) || 31, ref: 31, factor: 0.72 },
  'libaom-av1': { value: s => Number(s.aomCrf) || 32, ref: 32, factor: 0.55 },
  libsvtav1: { value: s => Number(s.av1Crf) || 35, ref: 35, factor: 0.58 },
  libvpx: { value: s => Number(s.vp8Crf) || 10, ref: 10, factor: 1.18 },
};

/**
 * Rough estimate of the converted file's size in bytes, so the user gets immediate feedback
 * as they adjust quality, bitrate, resolution, FPS, or trim before running FFmpeg.
 */
export const estimateOutputBytes = (input: EstimateInput): number | null => {
  const { fileSize, codec, settings, hasVideoStream, isImageInput, duration = 0, width, height, fps, trim, crop, rotate } = input;
  if (fileSize <= 0 && duration <= 0) return null;

  const fullDur = Math.max(duration, 0);
  const clipDur = trim && trim.end > trim.start ? Math.max(0.1, trim.end - trim.start) : fullDur;
  const durRatio = fullDur > 0 ? Math.min(1, clipDur / fullDur) : 1;

  // Image output (still conversion or single-frame capture).
  if (settings.outputType === 'image') {
    const outDims = resolveOutputDimensions(settings, width, height, crop, rotate);
    const pixels = outDims ? outDims.width * outDims.height : (isImageInput ? fileSize * 10 : 1280 * 720);
    if (settings.imageFormat === 'png') return Math.max(2048, Math.round(pixels * 0.45));
    if (settings.imageFormat === 'gif') return Math.max(2048, Math.round(pixels * 0.25));
    const quality = Math.max(1, Math.min(100, Number(settings.imageQuality) || 82));
    const qFactor = 0.25 + (quality / 100) ** 1.6 * 1.1;
    const bpp = settings.imageFormat === 'webp' ? 0.11 : 0.16;
    return Math.max(2048, Math.round(pixels * bpp * qFactor));
  }

  // Audio output (optionally keeping the input's video stream).
  if (settings.outputType === 'audio') {
    const format = FORMATS[codec];
    const keepsVideo = Boolean(format.keepVideo && settings.isKeepVideo && hasVideoStream);
    if (codec === 'MKA' && !hasVideoStream && fileSize > 0) {
      return Math.max(1024, Math.round(fileSize * durRatio));
    }
    if (clipDur <= 0) {
      return keepsVideo && fileSize > 0 ? Math.round(fileSize * durRatio) : null;
    }
    const audioBytes = estimateAudioFormatBytes(codec, settings, clipDur);
    if (keepsVideo && fileSize > 0) {
      const totalInputAudioBps = input.hasAudioStream === false
        ? 0
        : (input.inputAudioBitrate ?? input.audioBitrate);
      const videoBytes = totalInputAudioBps !== undefined
        ? Math.max(0, fileSize * durRatio - Math.min(fileSize * durRatio * 0.9, (totalInputAudioBps * clipDur) / 8))
        : fileSize * 0.85 * durRatio;
      return Math.max(audioBytes, Math.round(videoBytes) + audioBytes);
    }
    return Math.max(1024, audioBytes);
  }

  // Video output.
  const encoderName = videoEncoderOf(settings);
  const encoder = VIDEO_ENCODERS[encoderName];
  const audioOptions: VideoAudioEstimateOptions = {
    originalContainer: input.originalContainer,
    hasAudioStream: input.hasAudioStream,
    audioBitrate: input.audioBitrate,
    outputAudioTracks: input.outputAudioTracks,
  };
  const totalInputAudioBps = input.hasAudioStream === false
    ? 0
    : (input.inputAudioBitrate ?? input.audioBitrate);
  const inputAudioBytes = clipDur > 0 && totalInputAudioBps !== undefined
    ? Math.min(fileSize * durRatio * 0.9, (totalInputAudioBps * clipDur) / 8)
    : undefined;

  if (encoderName === 'copy') {
    if (fileSize <= 0) return null;
    const clipInputBytes = fileSize * durRatio;
    if (clipDur <= 0) return Math.max(1024, Math.round(clipInputBytes));
    const audioBytes = estimateVideoAudioBytes(settings, clipDur, audioOptions);
    if (inputAudioBytes !== undefined) {
      const videoBytes = Math.max(0, clipInputBytes - inputAudioBytes);
      return Math.max(1024, Math.round(videoBytes + audioBytes));
    }
    const container = CONTAINERS[videoContainerOf(settings, input.originalContainer)];
    if (settings.videoAudio === 'copy' && !container.noAudioCopy && videoHasAudio(settings, input.originalContainer)) {
      return Math.max(1024, Math.round(clipInputBytes));
    }
    const fallbackInputAudio = input.hasAudioStream === false
      ? 0
      : Math.min(clipInputBytes * 0.5, (FALLBACK_AUDIO_BPS * clipDur) / 8);
    return Math.max(1024, Math.round(clipInputBytes - fallbackInputAudio + audioBytes));
  }

  if (encoder.supportsTargetSize && settings.videoQualityMode === 'size') {
    const targetMb = Number(settings.videoTargetMb);
    return Number.isFinite(targetMb) && targetMb > 0
      ? Math.round(targetMb * 1024 * 1024)
      : null;
  }

  const outDims = resolveOutputDimensions(settings, width, height, crop, rotate);
  const areaRatio = outDims && width && height
    ? Math.min(4, (outDims.width * outDims.height) / (width * height))
    : 1;

  let targetFps: number | undefined;
  try {
    targetFps = resolveVideoFps(settings, fps);
  } catch {
    targetFps = undefined;
  }
  const fpsRatio = targetFps && fps && fps > 0 ? Math.min(2, targetFps / fps) : 1;

  if (encoderName === 'gif') {
    const w = outDims?.width ?? 480;
    const h = outDims?.height ?? Math.round(w * 0.6);
    const gifFps = targetFps ?? Math.min(fps ?? 15, 15);
    return Math.max(2048, Math.round(w * h * gifFps * Math.max(clipDur, 0.5) * 0.14));
  }

  const audioBytes = clipDur > 0 ? estimateVideoAudioBytes(settings, clipDur, audioOptions) : 0;

  // Fixed-bitrate video encoders (e.g. wmv2, h263, etc.) expose -b:v directly.
  const encoderArgs = encoder.args?.(settings, videoContainerOf(settings, input.originalContainer)) ?? [];
  const bvIdx = encoderArgs.indexOf('-b:v');
  const bvMatch = bvIdx !== -1 ? encoderArgs[bvIdx + 1]?.match(/^(\d+)k$/i) : null;
  if (bvMatch && clipDur > 0) {
    const videoBytes = Math.round((Number(bvMatch[1]) * 1000 * clipDur) / 8);
    return Math.max(2048, videoBytes + audioBytes);
  }

  if (fileSize <= 0) return null;
  const baseVideoBytes = inputAudioBytes !== undefined
    ? Math.max(fileSize * durRatio - inputAudioBytes, 1024)
    : Math.max(fileSize * durRatio * 0.88, 1024);

  const crfSpec = CODEC_CRF[encoderName];
  if (crfSpec) {
    const crfFactor = 2 ** ((crfSpec.ref - crfSpec.value(settings)) / 6);
    return Math.max(2048, Math.round(baseVideoBytes * areaRatio * fpsRatio * crfFactor * crfSpec.factor + audioBytes));
  }

  if (encoderName === 'libtheora') {
    const q = Number(settings.theoraQuality) || 7;
    const qFactor = 0.5 + (q / 10) * 1.4;
    return Math.max(2048, Math.round(baseVideoBytes * areaRatio * fpsRatio * qFactor * 1.3 + audioBytes));
  }

  if (encoder.group === 'Lossless and editing' || encoder.group === 'Uncompressed' || encoder.group === 'Image codecs') {
    const mult = encoder.group === 'Uncompressed' ? 12 : encoder.group === 'Image codecs' ? 6 : 3.5;
    return Math.max(4096, Math.round(baseVideoBytes * areaRatio * fpsRatio * mult + audioBytes));
  }

  // Qscale MPEG-style encoders (mpeg4, mpeg2video, etc.).
  const qscale = Number(settings.videoQscale) || 3;
  const qFactor = Math.max(0.2, (5 / Math.max(1, qscale)) ** 0.8);
  return Math.max(2048, Math.round(baseVideoBytes * areaRatio * fpsRatio * qFactor * 1.3 + audioBytes));
};
