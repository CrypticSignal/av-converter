import type { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';
import { loadFFmpeg } from './convertFile';

// Separate from the conversion's /input, so a probe never touches a conversion's files.
const PROBE_DIR = '/probe';
const PROBE_OUTPUT = '/probe.json';
const PACKETS_OUTPUT = '/probe-packets.csv';
// Separate from /probe and /input so IDR scanning never collides with file probing or conversion.
const KEYFRAMES_DIR = '/probe-keyframes';
const KEYFRAMES_OUTPUT = '/probe-keyframes.csv';
const WORKERFS = 'WORKERFS' as FFFSType;
const PROBE_TIMEOUT_MS = 30_000;
const PACKETS_TIMEOUT_MS = 10_000;
const KEYFRAMES_TIMEOUT_MS = 60_000;
/** Max bytes to inspect at the start of a file for MP3 LAME/Xing headers or x264/x265 SEI strings. */
const HEADER_INSPECT_BYTES = 512 * 1024;

export type BitrateMode = 'CBR' | 'VBR' | 'ABR';

export interface StreamInfo {
  index: number;
  type: string;
  codec?: string;
  /** Video dimensions in pixels, when present. */
  width?: number;
  height?: number;
  /** Video frame rate in frames per second, when present. */
  fps?: number;
  /** Stream bitrate in bits per second, when present. */
  bitrate?: number;
  /** Bitrate control mode (CBR, VBR or ABR) for audio/video streams, when determinable. */
  bitrateMode?: BitrateMode;
  /** Codec-specific details, e.g. "48000 Hz, stereo, 192 kbps (CBR)" or "1920x1080, 29.97 fps, 4000 kbps (VBR)". */
  details: string[];
}

export interface MediaInfo {
  duration?: number;
  format?: string;
  streams: StreamInfo[];
}

/** A random-access IDR / sync keyframe in the first video stream (V:0). */
export interface Keyframe {
  /** Timestamp in seconds relative to format start_time (matching FFmpeg -ss and HTMLVideoElement.currentTime). */
  time: number;
  /** 0-based packet index in V:0 (decode order), used to compute exact -frames:v counts for stream copy. */
  packetIndex: number;
}

export interface KeyframeProbeResult {
  keyframes: Keyframe[];
  /** Total video packets in V:0. */
  totalPackets: number;
  /** True when NAL headers were inspected to filter out non-IDR open-GOP keyframes (H.264 / H.265 / VVC). */
  strictIdrChecked: boolean;
  /** Number of container-flagged keyframes excluded because they were non-IDR open-GOP frames. */
  excludedNonIdrCount: number;
}

/** NAL unit types that flush the reference buffer (strict IDR) for codecs that distinguish IDR from open-GOP I-frames. */
const IDR_NAL_TYPES: Record<string, readonly number[]> = {
  h264: [5],
  hevc: [19, 20],
  vvc: [7, 8],
};

/** Still-image demuxer format names where ffprobe's r_frame_rate is a synthetic placeholder (e.g. 25 fps). */
const STILL_IMAGE_FORMATS = new Set([
  'image2', 'image2pipe', 'mjpeg', 'jpegls', 'ico', 'psd', 'ppm', 'pgm', 'pbm', 'pam', 'pcx', 'sgi', 'sunrast', 'xpm',
]);

const INHERENT_CBR_AUDIO_CODECS = new Set(['ac3', 'g722', 'g726', 'g726le', 'gsm', 'gsm_ms']);
const INHERENT_VBR_AUDIO_CODECS = new Set(['flac', 'alac', 'wavpack', 'ape', 'tta', 'truehd', 'mlp', 'tak', 'shorten']);
const INHERENT_CBR_VIDEO_CODECS = new Set(['dvvideo']);
const INHERENT_VBR_VIDEO_CODECS = new Set(['ffv1', 'huffyuv', 'ffvhuff', 'utvideo', 'magicyuv', 'lagarith', 'qtrle', 'zmbv']);

const isStillImageFormat = (formatName: unknown): boolean => {
  if (typeof formatName !== 'string') return false;
  return formatName.split(',').some(name => STILL_IMAGE_FORMATS.has(name) || name.endsWith('_pipe'));
};

const positive = (value: unknown): number | undefined => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

/** Parse an ffprobe rational frame rate such as "30000/1001" into rounded FPS. */
const parseFrameRate = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined;
  if (!value.includes('/')) return positive(value);
  const [num, den] = value.split('/').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return undefined;
  return Math.round((num / den) * 100) / 100;
};

/** Return a deterministic CBR/VBR mode when the codec itself fixes the rate-control mode. */
export const inferCodecBitrateMode = (type: string, codec: string | undefined): BitrateMode | undefined => {
  if (!codec) return undefined;
  const normalized = codec.toLowerCase();
  if (type === 'audio') {
    if (normalized.startsWith('pcm_') || normalized.startsWith('adpcm_') || INHERENT_CBR_AUDIO_CODECS.has(normalized)) {
      return 'CBR';
    }
    if (INHERENT_VBR_AUDIO_CODECS.has(normalized)) return 'VBR';
  } else if (type === 'video') {
    if (INHERENT_CBR_VIDEO_CODECS.has(normalized)) return 'CBR';
    if (INHERENT_VBR_VIDEO_CODECS.has(normalized)) return 'VBR';
  }
  return undefined;
};

/** Attach a detected bitrate mode to a StreamInfo and its formatted details list. */
export const applyBitrateMode = (stream: StreamInfo, mode: BitrateMode): StreamInfo => {
  if (stream.bitrateMode) return stream;
  const details = [...stream.details];
  const bitrateIdx = details.findIndex(item => /^\d+ kbps$/.test(item));
  if (bitrateIdx !== -1) {
    details[bitrateIdx] = `${details[bitrateIdx]} (${mode})`;
  } else {
    details.push(mode);
  }
  return { ...stream, bitrateMode: mode, details };
};

/** Find an ASCII token in a byte buffer starting at `from` up to `limit` (exclusive). */
const indexOfAscii = (bytes: Uint8Array, token: string, from = 0, limit = bytes.length): number => {
  const end = Math.min(limit, bytes.length) - token.length;
  for (let i = Math.max(0, from); i <= end; i++) {
    let matched = true;
    for (let j = 0; j < token.length; j++) {
      if (bytes[i + j] !== token.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
};

/**
 * Inspect an MP3 file header slice for Xing / Info / LAME / VBRI tags.
 * Returns CBR, ABR, or VBR when explicitly encoded in the header.
 */
export const detectMp3HeaderBitrateMode = (bytes: Uint8Array): BitrateMode | undefined => {
  const xingPos = indexOfAscii(bytes, 'Xing');
  const infoPos = indexOfAscii(bytes, 'Info');
  const tagPos = xingPos !== -1 && (infoPos === -1 || xingPos < infoPos) ? xingPos : infoPos;
  if (tagPos !== -1) {
    const isInfo = tagPos === infoPos;
    // Standard Xing/Info + LAME tag places "LAME" within ~120 bytes of "Xing"/"Info".
    const lamePos = indexOfAscii(bytes, 'LAME', tagPos + 4, tagPos + 140);
    if (lamePos !== -1 && lamePos + 9 < bytes.length) {
      const vbrMethod = bytes[lamePos + 9] & 0x0f;
      if (vbrMethod === 1 || vbrMethod === 8) return 'CBR';
      if (vbrMethod === 2 || vbrMethod === 9) return 'ABR';
      if (vbrMethod === 3 || vbrMethod === 4 || vbrMethod === 5) return 'VBR';
    }
    return isInfo ? 'CBR' : 'VBR';
  }
  if (indexOfAscii(bytes, 'VBRI') !== -1) return 'VBR';
  return undefined;
};

/**
 * Inspect raw container/bitstream bytes for x264 / x265 User Data Unregistered SEI options
 * (e.g. "x264 - core 164 ... rc=crf ..." or "x265 (build 199) ... rc=abr ...").
 */
export const detectX26xBitrateMode = (bytes: Uint8Array): BitrateMode | undefined => {
  const text = new TextDecoder('latin1').decode(bytes);
  const match = text.match(/(?:x264 - core |x265 \(build )[^\0]{0,1500}/);
  if (!match) return undefined;
  const sei = match[0];
  if (/\bnal[_-]hrd=cbr\b/i.test(sei)) return 'CBR';
  const rc = sei.match(/\brc=(cbr|abr|crf|cqp|2pass)\b/i)?.[1]?.toLowerCase();
  if (rc === 'cbr') return 'CBR';
  if (rc === 'abr') return 'ABR';
  if (rc === 'crf' || rc === 'cqp' || rc === '2pass') return 'VBR';
  return undefined;
};

export interface PacketSample {
  size: number;
  durationTime?: number;
  ptsTime?: number;
  dtsTime?: number;
}

/**
 * Parse ffprobe compact output from:
 * `-show_packets -show_entries packet=stream_index,size,duration_time,pts_time,dts_time -print_format compact`
 */
export const parsePacketsCompact = (output: string): Map<number, PacketSample[]> => {
  const byStream = new Map<number, PacketSample[]>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('packet|')) continue;
    let streamIndex: number | undefined;
    let size: number | undefined;
    let durationTime: number | undefined;
    let ptsTime: number | undefined;
    let dtsTime: number | undefined;
    for (const part of line.split('|').slice(1)) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const key = part.slice(0, eq);
      const val = part.slice(eq + 1);
      if (key === 'stream_index') {
        const parsed = Number(val);
        if (Number.isInteger(parsed) && parsed >= 0) streamIndex = parsed;
      } else if (key === 'size') {
        size = positive(val);
      } else if (key === 'duration_time') {
        durationTime = positive(val);
      } else if (key === 'pts_time') {
        const parsed = Number(val);
        if (Number.isFinite(parsed)) ptsTime = parsed;
      } else if (key === 'dts_time') {
        const parsed = Number(val);
        if (Number.isFinite(parsed)) dtsTime = parsed;
      }
    }
    if (streamIndex === undefined || size === undefined) continue;
    let list = byStream.get(streamIndex);
    if (!list) {
      list = [];
      byStream.set(streamIndex, list);
    }
    list.push({ size, durationTime, ptsTime, dtsTime });
  }
  return byStream;
};

const computeStats = (values: readonly number[]) => {
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const mean = sum / values.length;
  let sqDiff = 0;
  for (const v of values) {
    const d = v - mean;
    sqDiff += d * d;
  }
  const stdDev = Math.sqrt(sqDiff / values.length);
  return {
    mean,
    stdDev,
    cv: mean > 0 ? stdDev / mean : 0,
    min,
    max,
    spread: mean > 0 ? (max - min) / mean : 0,
  };
};

/** Group packets into 1-second buckets and return per-window bitrates (bits/sec), excluding an incomplete trailing window. */
const buildWindowBitrates = (packets: readonly PacketSample[], windowSec = 1, fallbackFps?: number): number[] => {
  const timed: { time: number; size: number; duration: number }[] = [];
  let cursor = 0;
  for (const pkt of packets) {
    const dur = pkt.durationTime ?? (fallbackFps && fallbackFps > 0 ? 1 / fallbackFps : 0);
    const t = pkt.dtsTime ?? pkt.ptsTime ?? cursor;
    timed.push({ time: t, size: pkt.size, duration: dur });
    cursor = t + dur;
  }
  if (timed.length === 0) return [];
  let minTime = Infinity;
  for (const item of timed) {
    if (item.time < minTime) minTime = item.time;
  }
  const buckets = new Map<number, { bytes: number; minT: number; maxEnd: number }>();
  let maxBucket = 0;
  for (const item of timed) {
    const rel = Math.max(0, item.time - minTime);
    const idx = Math.floor(rel / windowSec);
    if (idx > maxBucket) maxBucket = idx;
    const end = rel + item.duration;
    const existing = buckets.get(idx);
    if (existing) {
      existing.bytes += item.size;
      if (rel < existing.minT) existing.minT = rel;
      if (end > existing.maxEnd) existing.maxEnd = end;
    } else {
      buckets.set(idx, { bytes: item.size, minT: rel, maxEnd: end });
    }
  }
  const bitrates: number[] = [];
  for (let i = 0; i <= maxBucket; i++) {
    const bucket = buckets.get(i);
    if (!bucket || bucket.bytes <= 0) continue;
    // Drop an incomplete trailing window so it doesn't skew variance.
    if (i === maxBucket && bucket.maxEnd - bucket.minT < windowSec * 0.5) continue;
    bitrates.push((bucket.bytes * 8) / windowSec);
  }
  return bitrates;
};

/**
 * Classify a stream as CBR, ABR, or VBR from its packet sizes and timestamps.
 * Returns undefined when there is insufficient data to classify reliably.
 */
export const classifyStreamBitrateMode = (
  type: string,
  packets: readonly PacketSample[],
  fps?: number,
): BitrateMode | undefined => {
  if (type === 'audio') {
    if (packets.length < 10) return undefined;
    // Exclude first/last frames which often include encoder delay or trailing partial frames.
    const core = packets.slice(1, -1);
    const sizes = core.map(p => p.size);
    const sizeStats = computeStats(sizes);
    const timedRates = core
      .filter(p => p.durationTime !== undefined && p.durationTime > 0)
      .map(p => (p.size * 8) / p.durationTime!);
    const rateStats = timedRates.length >= 8 ? computeStats(timedRates) : sizeStats;

    if (rateStats.cv <= 0.02 && (sizeStats.max - sizeStats.min <= 2 || rateStats.spread <= 0.06)) {
      return 'CBR';
    }

    const windows = buildWindowBitrates(packets, 1);
    if (windows.length >= 3) {
      const winStats = computeStats(windows);
      return winStats.cv <= 0.08 ? 'ABR' : 'VBR';
    }
    return rateStats.cv > 0.05 ? 'VBR' : undefined;
  }

  if (type === 'video') {
    const windows = buildWindowBitrates(packets, 1, fps);
    if (windows.length < 3) {
      // Short clip: still recognize strictly fixed-frame-size intra CBR streams.
      if (packets.length >= 10) {
        const coreSizes = packets.slice(1, -1).map(p => p.size);
        const s = computeStats(coreSizes);
        if (s.cv <= 0.01 && s.spread <= 0.04) return 'CBR';
      }
      return undefined;
    }
    const winStats = computeStats(windows);
    if (winStats.cv <= 0.05 && winStats.spread <= 0.15) return 'CBR';
    if (winStats.cv <= 0.18) return 'ABR';
    return 'VBR';
  }

  return undefined;
};

/** Turn ffprobe's JSON output into the details shown on the page. */
export const parseProbeOutput = (json: string): MediaInfo => {
  const data = JSON.parse(json) as {
    format?: Record<string, unknown>;
    streams?: Record<string, unknown>[];
  };
  const stillImageContainer = isStillImageFormat(data.format?.format_name);
  const streams = (Array.isArray(data.streams) ? data.streams : []).map((stream, position) => {
    const type = typeof stream.codec_type === 'string' ? stream.codec_type : 'unknown';
    const codec = typeof stream.codec_name === 'string' ? stream.codec_name : undefined;
    const disposition = stream.disposition as Record<string, unknown> | undefined;
    const isStillImage = stillImageContainer || disposition?.attached_pic === 1;

    const details: string[] = [];
    // Language and title distinguish otherwise identical tracks in the picker.
    const tags = stream.tags as Record<string, unknown> | undefined;
    if (typeof tags?.language === 'string' && tags.language) details.push(tags.language);
    if (typeof tags?.title === 'string' && tags.title) details.push(tags.title);
    const sampleRate = positive(stream.sample_rate);
    if (sampleRate) details.push(`${sampleRate} Hz`);
    if (typeof stream.channel_layout === 'string' && stream.channel_layout) details.push(stream.channel_layout);
    else if (positive(stream.channels)) details.push(`${stream.channels} channels`);
    const width = positive(stream.width);
    const height = positive(stream.height);
    if (width && height) details.push(`${width}x${height}`);
    const fps = type === 'video' && !isStillImage
      ? parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate)
      : undefined;
    if (fps) details.push(`${fps} fps`);
    const bitrate = positive(stream.bit_rate);
    if (bitrate) details.push(`${Math.round(bitrate / 1000)} kbps`);

    const info: StreamInfo = {
      index: typeof stream.index === 'number' ? stream.index : position,
      type,
      codec,
      ...(width && height ? { width, height } : {}),
      ...(fps ? { fps } : {}),
      ...(bitrate ? { bitrate } : {}),
      details,
    };
    const codecMode = !isStillImage ? inferCodecBitrateMode(type, codec) : undefined;
    return codecMode ? applyBitrateMode(info, codecMode) : info;
  });
  return {
    duration: positive(data.format?.duration),
    format: typeof data.format?.format_long_name === 'string' ? data.format.format_long_name
      : typeof data.format?.format_name === 'string' ? data.format.format_name : undefined,
    streams,
  };
};

/** Estimate average stream bitrate (bits/sec) from scanned packet sizes and durations/timestamps. */
export const estimateBitrateFromPackets = (packets: readonly PacketSample[]): number | undefined => {
  if (packets.length < 2) return undefined;
  let totalBytes = 0;
  let totalDuration = 0;
  let minTime = Infinity;
  let maxEnd = -Infinity;
  for (const pkt of packets) {
    totalBytes += pkt.size;
    const dur = pkt.durationTime ?? 0;
    totalDuration += dur;
    const t = pkt.dtsTime ?? pkt.ptsTime;
    if (t !== undefined) {
      if (t < minTime) minTime = t;
      if (t + dur > maxEnd) maxEnd = t + dur;
    }
  }
  const span = totalDuration > 0 ? totalDuration : (maxEnd > minTime ? maxEnd - minTime : 0);
  if (totalBytes <= 0 || span <= 0) return undefined;
  return Math.round((totalBytes * 8) / span);
};

/**
 * Parse ffprobe CSV output from:
 * `-show_packets -show_format -show_streams -show_entries format=start_time:stream=codec_name:packet=pts_time,dts_time,flags -print_format csv`
 * Returns container-flagged keyframe packets (normalized relative to format start_time), total video packets, and codec name if present.
 */
export const parseKeyframesOutput = (csv: string): { keyframes: Keyframe[]; totalPackets: number; codec?: string } => {
  let formatStartTime = 0;
  let totalPackets = 0;
  let codec: string | undefined;
  const rawKeyframes: { rawTime: number; packetIndex: number }[] = [];

  for (const rawLine of csv.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('format,')) {
      const parsed = Number(line.slice('format,'.length).split(',')[0]);
      if (Number.isFinite(parsed)) formatStartTime = parsed;
      continue;
    }
    if (line.startsWith('stream,')) {
      const name = line.slice('stream,'.length).split(',')[0]?.trim();
      if (name && name !== 'N/A' && !codec) codec = name;
      continue;
    }
    if (!line.startsWith('packet,')) continue;
    const parts = line.split(',');
    const packetIndex = totalPackets++;
    const flags = parts[3] ?? '';
    if (!flags.includes('K')) continue;
    const pts = Number(parts[1]);
    const dts = Number(parts[2]);
    const rawTime = Number.isFinite(pts) ? pts : Number.isFinite(dts) ? dts : NaN;
    if (!Number.isFinite(rawTime)) continue;
    rawKeyframes.push({ rawTime, packetIndex });
  }

  // Normalize timestamps relative to format start_time (matching FFmpeg's -ss input seeking).
  const normalized = rawKeyframes
    .map(({ rawTime, packetIndex }) => ({
      time: Math.max(0, Math.round((rawTime - formatStartTime) * 1_000_000) / 1_000_000),
      packetIndex,
    }))
    .sort((a, b) => a.time - b.time || a.packetIndex - b.packetIndex);

  const keyframes: Keyframe[] = [];
  for (const kf of normalized) {
    if (keyframes.length > 0 && kf.time - keyframes[keyframes.length - 1].time <= 1e-6) continue;
    keyframes.push(kf);
  }
  return { keyframes, totalPackets, ...(codec ? { codec } : {}) };
};

/**
 * Parse FFmpeg `-bsf:v trace_headers` log lines for H.264 / H.265 / VVC to determine which
 * container-flagged keyframe packets actually carry an IDR NAL unit (excluding open-GOP non-IDR I-frames).
 * Returns one boolean per keyframe packet in stream order.
 */
export const parseIdrFlagsFromTrace = (logLines: readonly string[], codec: string): boolean[] => {
  const idrTypes = IDR_NAL_TYPES[codec.toLowerCase()];
  if (!idrTypes) return [];

  const flags: boolean[] = [];
  let inKeyPacket = false;
  let currentIsIdr = false;

  for (const line of logLines) {
    if (!line.includes('trace_headers')) continue;
    if (line.includes('Packet:')) {
      if (inKeyPacket) flags.push(currentIsIdr);
      inKeyPacket = line.includes('key frame');
      currentIsIdr = false;
      continue;
    }
    if (!inKeyPacket || currentIsIdr) continue;
    const match = line.match(/\bnal_unit_type\b[^=]*=\s*(\d+)/);
    if (match && idrTypes.includes(Number(match[1]))) {
      currentIsIdr = true;
    }
  }
  if (inKeyPacket) flags.push(currentIsIdr);
  return flags;
};

const readFileSlice = async (file: File, start: number, length: number): Promise<Uint8Array> =>
  new Uint8Array(await file.slice(start, Math.min(file.size, start + length)).arrayBuffer());

const readMp3HeaderSlice = async (file: File): Promise<Uint8Array> => {
  const head = await readFileSlice(file, 0, 10);
  if (head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    // ID3v2 syncsafe size (4 x 7-bit bytes) + 10-byte header.
    const id3Size = 10
      + ((head[6] & 0x7f) << 21)
      + ((head[7] & 0x7f) << 14)
      + ((head[8] & 0x7f) << 7)
      + (head[9] & 0x7f);
    return readFileSlice(file, id3Size, 4096);
  }
  return readFileSlice(file, 0, 4096);
};

const getStillImageStreamIndices = (json: string): Set<number> => {
  const result = new Set<number>();
  const data = JSON.parse(json) as {
    format?: Record<string, unknown>;
    streams?: Record<string, unknown>[];
  };
  const stillContainer = isStillImageFormat(data.format?.format_name);
  if (!Array.isArray(data.streams)) return result;
  data.streams.forEach((stream, position) => {
    const disposition = stream.disposition as Record<string, unknown> | undefined;
    if (stillContainer || disposition?.attached_pic === 1) {
      result.add(typeof stream.index === 'number' ? stream.index : position);
    }
  });
  return result;
};

const getProbeFormatName = (json: string): string | undefined => {
  const data = JSON.parse(json) as { format?: Record<string, unknown> };
  return typeof data.format?.format_name === 'string' ? data.format.format_name : undefined;
};

/**
 * Read a file's duration, container and streams with ffprobe. The file is mounted
 * read-only rather than copied, so even large inputs are cheap to probe.
 */
export const probeFile = async (ffmpeg: FFmpeg, file: File, isActive: () => boolean): Promise<MediaInfo> => {
  const checkActive = () => { if (!isActive()) throw new Error('Probe superseded'); };
  await loadFFmpeg(ffmpeg, isActive);
  checkActive();
  await ffmpeg.createDir(PROBE_DIR).catch(() => {}); // Exists after an earlier probe.
  // Never read an earlier probe's result as this file's.
  await ffmpeg.deleteFile(PROBE_OUTPUT).catch(() => {});
  await ffmpeg.deleteFile(PACKETS_OUTPUT).catch(() => {});
  const mounted = await ffmpeg.mount(WORKERFS, { blobs: [{ name: file.name, data: file }] }, PROBE_DIR);
  if (!mounted) throw new Error('Could not read the file.');
  try {
    checkActive();
    const filePath = `${PROBE_DIR}/${file.name}`;
    const exitCode = await ffmpeg.ffprobe([
      // Quiet, so nothing reaches the log listeners of a conversion started meanwhile.
      '-v', 'info', '-print_format', 'json',
      '-show_entries',
      'format=duration,format_name,format_long_name:stream=index,codec_type,codec_name,sample_rate,channels,channel_layout,width,height,bit_rate,avg_frame_rate,r_frame_rate:stream_tags=language,title:stream_disposition=attached_pic',
      filePath, '-o', PROBE_OUTPUT,
    ], PROBE_TIMEOUT_MS);
    checkActive();
    if (exitCode !== 0) throw new Error(`ffprobe exited with code ${exitCode}`);
    const output = await ffmpeg.readFile(PROBE_OUTPUT, 'utf8') as string;
    checkActive();

    const info = parseProbeOutput(output);
    const stillImageStreams = getStillImageStreamIndices(output);
    const formatName = getProbeFormatName(output);
    let streams = info.streams;

    // Layer 2: Fast header/SEI inspection for raw MP3 (LAME/Xing/Info) and H.264/HEVC (x264/x265).
    const unresolvedMp3 = streams.filter(s => s.type === 'audio' && s.codec === 'mp3' && !s.bitrateMode);
    if (formatName === 'mp3' && unresolvedMp3.length === 1) {
      const mp3Mode = await readMp3HeaderSlice(file).then(detectMp3HeaderBitrateMode).catch(() => undefined);
      checkActive();
      if (mp3Mode) {
        const targetIndex = unresolvedMp3[0].index;
        streams = streams.map(s => (s.index === targetIndex ? applyBitrateMode(s, mp3Mode) : s));
      }
    }

    const unresolvedX26x = streams.filter(
      s => s.type === 'video' && !stillImageStreams.has(s.index) && !s.bitrateMode
        && (s.codec === 'h264' || s.codec === 'hevc'),
    );
    if (unresolvedX26x.length === 1) {
      const x26xMode = await readFileSlice(file, 0, HEADER_INSPECT_BYTES)
        .then(detectX26xBitrateMode)
        .catch(() => undefined);
      checkActive();
      if (x26xMode) {
        const targetIndex = unresolvedX26x[0].index;
        streams = streams.map(s => (s.index === targetIndex ? applyBitrateMode(s, x26xMode) : s));
      }
    }

    // Layer 3: Best-effort packet-size/window analysis for remaining audio/video streams.
    const needsPacketScan = streams.some(
      s => (s.type === 'audio' || s.type === 'video') && !stillImageStreams.has(s.index) && (!s.bitrateMode || !s.bitrate),
    );
    if (needsPacketScan) {
      try {
        const pktExit = await ffmpeg.ffprobe([
          '-v', 'error',
          '-show_packets',
          '-show_entries', 'packet=stream_index,size,duration_time,pts_time,dts_time',
          '-read_intervals', '%+30',
          '-print_format', 'compact',
          filePath, '-o', PACKETS_OUTPUT,
        ], PACKETS_TIMEOUT_MS);
        checkActive();
        if (pktExit === 0) {
          const pktOutput = await ffmpeg.readFile(PACKETS_OUTPUT, 'utf8') as string;
          checkActive();
          const packetsByStream = parsePacketsCompact(pktOutput);
          streams = streams.map(s => {
            if ((s.type !== 'audio' && s.type !== 'video') || stillImageStreams.has(s.index)) {
              return s;
            }
            const packets = packetsByStream.get(s.index);
            if (!packets) return s;
            let next = s;
            if (!next.bitrate) {
              const estimated = estimateBitrateFromPackets(packets);
              if (estimated) next = { ...next, bitrate: estimated };
            }
            if (!next.bitrateMode) {
              const mode = classifyStreamBitrateMode(next.type, packets, next.fps);
              if (mode) next = applyBitrateMode(next, mode);
            }
            return next;
          });
        }
      } catch (err) {
        // Re-throw cancellation; ignore packet-scan errors so base file info still loads.
        if (err instanceof Error && err.message === 'Probe superseded') throw err;
      }
    }

    return { ...info, streams };
  } finally {
    // Best effort: a terminated worker (cancel, unmount) has nothing left to clean.
    await ffmpeg.unmount(PROBE_DIR).catch(() => {});
    await ffmpeg.deleteFile(PROBE_OUTPUT).catch(() => {});
    await ffmpeg.deleteFile(PACKETS_OUTPUT).catch(() => {});
  }
};

/**
 * Scan the first video stream (V:0) for exact random-access cut points without decoding frames.
 * For H.264 / H.265 / VVC, inspects keyframe NAL headers via `-discard nokey` + `trace_headers`
 * so only strict IDR frames are returned (filtering out open-GOP non-IDR I-frames).
 */
export const probeKeyframes = async (
  ffmpeg: FFmpeg,
  file: File,
  videoCodec: string | undefined,
  isActive: () => boolean,
): Promise<KeyframeProbeResult> => {
  const checkActive = () => { if (!isActive()) throw new Error('Keyframe probe superseded'); };
  await loadFFmpeg(ffmpeg, isActive);
  checkActive();
  await ffmpeg.createDir(KEYFRAMES_DIR).catch(() => {});
  await ffmpeg.deleteFile(KEYFRAMES_OUTPUT).catch(() => {});
  const mounted = await ffmpeg.mount(WORKERFS, { blobs: [{ name: file.name, data: file }] }, KEYFRAMES_DIR);
  if (!mounted) throw new Error('Could not read the file.');
  try {
    checkActive();
    const filePath = `${KEYFRAMES_DIR}/${file.name}`;
    const exitCode = await ffmpeg.ffprobe([
      '-v', 'error',
      '-select_streams', 'V:0',
      '-show_packets', '-show_format', '-show_streams',
      '-show_entries', 'format=start_time:stream=codec_name:packet=pts_time,dts_time,flags',
      '-print_format', 'csv',
      filePath, '-o', KEYFRAMES_OUTPUT,
    ], KEYFRAMES_TIMEOUT_MS);
    checkActive();
    if (exitCode !== 0) throw new Error(`ffprobe exited with code ${exitCode}`);
    const output = await ffmpeg.readFile(KEYFRAMES_OUTPUT, 'utf8');
    checkActive();

    const parsed = parseKeyframesOutput(output as string);
    const normalizedCodec = (videoCodec ?? parsed.codec)?.toLowerCase();
    const needsIdrCheck = Boolean(
      normalizedCodec && Object.hasOwn(IDR_NAL_TYPES, normalizedCodec) && parsed.keyframes.length > 0,
    );

    if (!needsIdrCheck || !normalizedCodec) {
      return {
        keyframes: parsed.keyframes,
        totalPackets: parsed.totalPackets,
        strictIdrChecked: false,
        excludedNonIdrCount: 0,
      };
    }

    // Inspect only keyframe packets via trace_headers (no video decoding) to keep strict IDR frames only.
    const traceLines: string[] = [];
    const onLog = ({ message }: { message: string }) => {
      if (message.includes('trace_headers')) traceLines.push(message);
    };
    ffmpeg.on('log', onLog);
    let traceExit = 1;
    try {
      traceExit = await ffmpeg.exec([
        '-v', 'info',
        '-discard', 'nokey',
        '-i', filePath,
        '-map', '0:V:0',
        '-c:v', 'copy',
        '-bsf:v', 'trace_headers',
        '-f', 'null', '-',
      ], KEYFRAMES_TIMEOUT_MS);
    } finally {
      ffmpeg.off('log', onLog);
    }
    checkActive();

    if (traceExit === 0) {
      const idrFlags = parseIdrFlagsFromTrace(traceLines, normalizedCodec);
      if (idrFlags.length === parsed.keyframes.length) {
        const strictKeyframes = parsed.keyframes.filter((_, index) => idrFlags[index]);
        return {
          keyframes: strictKeyframes,
          totalPackets: parsed.totalPackets,
          strictIdrChecked: true,
          excludedNonIdrCount: parsed.keyframes.length - strictKeyframes.length,
        };
      }
    }

    return {
      keyframes: parsed.keyframes,
      totalPackets: parsed.totalPackets,
      strictIdrChecked: false,
      excludedNonIdrCount: 0,
    };
  } finally {
    await ffmpeg.unmount(KEYFRAMES_DIR).catch(() => {});
    await ffmpeg.deleteFile(KEYFRAMES_OUTPUT).catch(() => {});
  }
};
