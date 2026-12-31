import type { FFmpeg } from '@ffmpeg/ffmpeg';
import {
  classifyStreamBitrateMode,
  detectMp3HeaderBitrateMode,
  detectX26xBitrateMode,
  estimateBitrateFromPackets,
  inferCodecBitrateMode,
  parsePacketsCompact,
  type BitrateMode,
  type PacketSample,
} from './bitrateMode';
import { loadFFmpeg } from './convertFile';
import { mountInputFile } from './ffmpegFs';

export {
  classifyStreamBitrateMode,
  detectMp3HeaderBitrateMode,
  detectX26xBitrateMode,
  estimateBitrateFromPackets,
  inferCodecBitrateMode,
  parsePacketsCompact,
  type BitrateMode,
  type PacketSample,
};

// Separate from the conversion's /input, so a probe never touches a conversion's files.
const PROBE_DIR = '/probe';
const PROBE_OUTPUT = '/probe.json';
const PACKETS_OUTPUT = '/probe-packets.csv';
// Separate from /probe and /input so IDR scanning never collides with file probing or conversion.
const KEYFRAMES_DIR = '/probe-keyframes';
const KEYFRAMES_OUTPUT = '/probe-keyframes.csv';
const PROBE_TIMEOUT_MS = 30_000;
const PACKETS_TIMEOUT_MS = 10_000;
const KEYFRAMES_TIMEOUT_MS = 60_000;
/** Max bytes to inspect at the start of a file for MP3 LAME/Xing headers or x264/x265 SEI strings. */
const HEADER_INSPECT_BYTES = 512 * 1024;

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
  /**
   * Timestamp in seconds relative to format start_time (matching FFmpeg -ss and HTMLVideoElement.currentTime).
   * Floored to microseconds (<= true PTS) so re-encoding with FFmpeg's `accurate_seek` keeps this frame.
   */
  time: number;
  /**
   * Microsecond ceiling (>= true PTS) when the exact rational timestamp is not a whole microsecond
   * (e.g. 43/30 -> time 1.433333, copySeekTime 1.433334). Used for stream-copy `-ss` so FFmpeg's
   * backward keyframe seek (`AVSEEK_FLAG_BACKWARD`) never lands on the preceding GOP.
   */
  copySeekTime?: number;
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

export interface KeyframeProbeProgress {
  /** 'packets' is indeterminate (ffprobe scan); 'idr' counts checked keyframe headers (0..100%). */
  phase: 'packets' | 'idr';
  percent?: number;
  checked?: number;
  total?: number;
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

/** Parse ffprobe JSON once, extracting MediaInfo alongside formatName and still-image stream indices. */
const parseProbeDetails = (json: string): {
  info: MediaInfo;
  formatName: string | undefined;
  stillImageStreams: Set<number>;
} => {
  const data = JSON.parse(json) as {
    format?: Record<string, unknown>;
    streams?: Record<string, unknown>[];
  };
  const formatName = typeof data.format?.format_name === 'string' ? data.format.format_name : undefined;
  const stillImageContainer = isStillImageFormat(formatName);
  const stillImageStreams = new Set<number>();

  const streams = (Array.isArray(data.streams) ? data.streams : []).map((stream, position) => {
    const index = typeof stream.index === 'number' ? stream.index : position;
    const type = typeof stream.codec_type === 'string' ? stream.codec_type : 'unknown';
    const codec = typeof stream.codec_name === 'string' ? stream.codec_name : undefined;
    const disposition = stream.disposition as Record<string, unknown> | undefined;
    const isStillImage = stillImageContainer || disposition?.attached_pic === 1;
    if (isStillImage) stillImageStreams.add(index);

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
      index,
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
    info: {
      duration: positive(data.format?.duration),
      format: typeof data.format?.format_long_name === 'string' ? data.format.format_long_name : formatName,
      streams,
    },
    formatName,
    stillImageStreams,
  };
};

/** Turn ffprobe's JSON output into the details shown on the page. */
export const parseProbeOutput = (json: string): MediaInfo => parseProbeDetails(json).info;

interface RationalTimeBase {
  num: bigint;
  den: bigint;
}

interface RawKeyframePacket {
  /** Exact integer PTS (or DTS fallback) in stream time_base ticks, if reported by ffprobe. */
  rawTicks: bigint | null;
  /** Decimal seconds fallback (`pts_time` / `dts_time`), used only if time_base or integer ticks are absent. */
  rawTime: number | null;
  /** 0-based decode-order video packet index in V:0. */
  packetIndex: number;
}

// BigInt() constructor is used instead of 0n literals because tsconfig targets ES2016.
const ZERO = BigInt(0);
const ONE = BigInt(1);
const MICROS_PER_SECOND = BigInt(1_000_000);

/** Parse an ffprobe rational time_base string like `"1/90000"` into positive BigInt numerator/denominator. */
const parseTimeBase = (raw?: string): RationalTimeBase | null => {
  const match = raw?.trim().match(/^(\d+)\/(\d+)$/);
  if (!match) return null;
  const num = BigInt(match[1]);
  const den = BigInt(match[2]);
  return num > ZERO && den > ZERO ? { num, den } : null;
};

/** Parse a signed integer packet timestamp (`pts` / `dts`) from ffprobe CSV, returning null for `"N/A"`. */
const parseIntegerTicks = (raw?: string): bigint | null => {
  const clean = raw?.trim();
  return clean && /^-?\d+$/.test(clean) ? BigInt(clean) : null;
};

/** True when a raw keyframe packet has either exact integer ticks (with time_base) or a decimal fallback time. */
const hasPacketTimestamp = (packet: RawKeyframePacket, timeBase: RationalTimeBase | null): boolean =>
  (timeBase !== null && packet.rawTicks !== null) || packet.rawTime !== null;

/**
 * Convert a keyframe packet's raw timestamp into microsecond-quantized seconds relative to `format.start_time`.
 *
 * FFmpeg's CLI `-ss` is quantized to integer microseconds (`AV_TIME_BASE = 1,000,000`), and stream copy
 * vs. re-encoding need opposite rounding directions when a rational PTS isn't a whole microsecond
 * (for example, frame 43 at 30 fps = 43/30 = 1.4333333... s):
 * - Re-encoding uses `time` (floored, `<= true PTS`, e.g. `1.433333`) so FFmpeg's default `accurate_seek`
 *   does not discard the start keyframe for having `pts < ss`.
 * - Stream copy uses `copySeekTime` (ceiled, `>= true PTS`, e.g. `1.433334`) so `AVSEEK_FLAG_BACKWARD`
 *   (`format.start_time + ss >= true_pts`) lands on this keyframe instead of slipping back a full GOP.
 *
 * When the exact rational timestamp is already a whole microsecond (e.g. `30030/24000 = 1.25125`),
 * floor and ceiling are equal and `copySeekTime` is omitted.
 */
const resolvePacketTimestamps = (
  packet: RawKeyframePacket,
  formatStartTime: number,
  formatStartTimeUs: bigint,
  timeBase: RationalTimeBase | null,
): { time: number; copySeekTime?: number } | null => {
  if (timeBase && packet.rawTicks !== null) {
    // Exact rational numerator for (rawTicks * tbNum / tbDen - formatStartTimeUs / 1e6) * 1e6,
    // all over common denominator `timeBase.den`.
    const num = packet.rawTicks * timeBase.num * MICROS_PER_SECOND - formatStartTimeUs * timeBase.den;
    if (num <= ZERO) return { time: 0 };
    const floorUs = num / timeBase.den;
    const hasFraction = num % timeBase.den !== ZERO;
    const time = Number(floorUs) / 1_000_000;
    return hasFraction
      ? { time, copySeekTime: Number(floorUs + ONE) / 1_000_000 }
      : { time };
  }
  if (packet.rawTime === null) return null;
  return { time: Math.max(0, Math.round((packet.rawTime - formatStartTime) * 1_000_000) / 1_000_000) };
};

/**
 * Filter raw packet-order keyframes (optionally by strict IDR flags), convert timestamps, sort in
 * presentation order, and deduplicate identical timestamps.
 */
const finalizeKeyframes = (
  rawKeyframes: readonly RawKeyframePacket[],
  formatStartTime: number,
  timeBase: RationalTimeBase | null,
  idrFlags?: readonly boolean[],
): Keyframe[] => {
  // FFmpeg's `format.start_time` is stored internally in AV_TIME_BASE (integer microseconds).
  const formatStartTimeUs = BigInt(Math.round(formatStartTime * 1_000_000));
  const normalized: Keyframe[] = [];
  for (let i = 0; i < rawKeyframes.length; i++) {
    // Apply strict IDR flags before sorting/deduplicating so indices match raw decode-order packets 1-to-1.
    if (idrFlags && !idrFlags[i]) continue;
    const packet = rawKeyframes[i];
    const resolved = resolvePacketTimestamps(packet, formatStartTime, formatStartTimeUs, timeBase);
    if (!resolved) continue;
    normalized.push({ ...resolved, packetIndex: packet.packetIndex });
  }
  normalized.sort((a, b) => a.time - b.time || a.packetIndex - b.packetIndex);

  const keyframes: Keyframe[] = [];
  for (const kf of normalized) {
    if (keyframes.length > 0 && kf.time - keyframes[keyframes.length - 1].time <= 1e-6) continue;
    keyframes.push(kf);
  }
  return keyframes;
};

/**
 * First-pass parser for ffprobe CSV packet output. Keeps container-flagged keyframes in raw stream
 * order (including packets with missing timestamps) so `trace_headers` IDR flags align 1-to-1, and
 * defers timestamp conversion because `stream` and `format` rows appear after `packet` rows in CSV.
 */
const parseRawKeyframesOutput = (csv: string): {
  rawKeyframes: RawKeyframePacket[];
  formatStartTime: number;
  timeBase: RationalTimeBase | null;
  totalPackets: number;
  codec?: string;
} => {
  let formatStartTime = 0;
  let timeBase: RationalTimeBase | null = null;
  let totalPackets = 0;
  let codec: string | undefined;
  const rawKeyframes: RawKeyframePacket[] = [];

  for (const rawLine of csv.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('format,')) {
      const parsed = Number(line.slice('format,'.length).split(',')[0]);
      if (Number.isFinite(parsed)) formatStartTime = parsed;
      continue;
    }
    if (line.startsWith('stream,')) {
      // Fixed ffprobe schema order for stream=codec_name,time_base: stream,<codec_name>,<time_base>
      const parts = line.split(',');
      const name = parts[1]?.trim();
      if (name && name !== 'N/A' && !codec) codec = name;
      if (!timeBase) timeBase = parseTimeBase(parts[2]);
      continue;
    }
    if (!line.startsWith('packet,')) continue;
    // Fixed ffprobe schema order for packet=pts,pts_time,dts,dts_time,flags:
    // packet,<pts>,<pts_time>,<dts>,<dts_time>,<flags>[,side_data...]
    const parts = line.split(',');
    const packetIndex = totalPackets++;
    const flags = parts[5] ?? '';
    if (!flags.includes('K')) continue;
    const ptsTicks = parseIntegerTicks(parts[1]);
    const ptsTime = Number(parts[2]);
    const dtsTicks = parseIntegerTicks(parts[3]);
    const dtsTime = Number(parts[4]);
    const rawTicks = ptsTicks !== null ? ptsTicks : dtsTicks;
    const rawTime = Number.isFinite(ptsTime) ? ptsTime : Number.isFinite(dtsTime) ? dtsTime : null;
    rawKeyframes.push({ rawTicks, rawTime, packetIndex });
  }

  return { rawKeyframes, formatStartTime, timeBase, totalPackets, ...(codec ? { codec } : {}) };
};

/**
 * Parse ffprobe CSV output from:
 * `-show_packets -show_format -show_streams -show_entries format=start_time:stream=codec_name,time_base:packet=pts,pts_time,dts,dts_time,flags -print_format csv`
 * Returns container-flagged keyframe packets (normalized relative to format start_time using exact
 * rational `pts * time_base` math when available), total video packets, and codec name if present.
 * When `idrFlags` is provided (one entry per container-flagged keyframe packet in stream order),
 * non-IDR frames are excluded before timestamp sorting and deduplication.
 */
export const parseKeyframesOutput = (
  csv: string,
  idrFlags?: readonly boolean[],
): { keyframes: Keyframe[]; totalPackets: number; codec?: string } => {
  const { rawKeyframes, formatStartTime, timeBase, totalPackets, codec } = parseRawKeyframesOutput(csv);
  const effectiveFlags = idrFlags && idrFlags.length === rawKeyframes.length ? idrFlags : undefined;
  return {
    keyframes: finalizeKeyframes(rawKeyframes, formatStartTime, timeBase, effectiveFlags),
    totalPackets,
    ...(codec ? { codec } : {}),
  };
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

/**
 * Read a file's duration, container and streams with ffprobe. The file is mounted
 * read-only rather than copied, so even large inputs are cheap to probe.
 */
export const probeFile = async (ffmpeg: FFmpeg, file: File, isActive: () => boolean): Promise<MediaInfo> => {
  const checkActive = () => { if (!isActive()) throw new Error('Probe superseded'); };
  await loadFFmpeg(ffmpeg, isActive);
  checkActive();
  // Never read an earlier probe's result as this file's.
  await ffmpeg.deleteFile(PROBE_OUTPUT).catch(() => {});
  await ffmpeg.deleteFile(PACKETS_OUTPUT).catch(() => {});
  const mounted = await mountInputFile(ffmpeg, PROBE_DIR, file);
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

    const { info, formatName, stillImageStreams } = parseProbeDetails(output);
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
  onProgress?: (progress: KeyframeProbeProgress) => void,
  signal?: AbortSignal,
): Promise<KeyframeProbeResult> => {
  const stillActive = () => isActive() && !signal?.aborted;
  const checkActive = () => { if (!stillActive()) throw new Error('Keyframe probe superseded'); };
  await loadFFmpeg(ffmpeg, stillActive);
  checkActive();
  onProgress?.({ phase: 'packets' });
  await ffmpeg.deleteFile(KEYFRAMES_OUTPUT).catch(() => {});
  const mounted = await mountInputFile(ffmpeg, KEYFRAMES_DIR, file);
  if (!mounted) throw new Error('Could not read the file.');
  try {
    checkActive();
    const filePath = `${KEYFRAMES_DIR}/${file.name}`;
    const exitCode = await ffmpeg.ffprobe([
      '-v', 'error',
      '-select_streams', 'V:0',
      '-show_packets', '-show_format', '-show_streams',
      '-show_entries', 'format=start_time:stream=codec_name,time_base:packet=pts,pts_time,dts,dts_time,flags',
      '-print_format', 'csv',
      filePath, '-o', KEYFRAMES_OUTPUT,
    ], KEYFRAMES_TIMEOUT_MS, signal ? { signal } : undefined);
    checkActive();
    if (exitCode !== 0) throw new Error(`ffprobe exited with code ${exitCode}`);
    const output = await ffmpeg.readFile(KEYFRAMES_OUTPUT, 'utf8');
    checkActive();

    const rawParsed = parseRawKeyframesOutput(output as string);
    const normalizedCodec = (videoCodec ?? rawParsed.codec)?.toLowerCase();
    const needsIdrCheck = Boolean(
      normalizedCodec && Object.hasOwn(IDR_NAL_TYPES, normalizedCodec) && rawParsed.rawKeyframes.length > 0,
    );

    if (!needsIdrCheck || !normalizedCodec) {
      return {
        keyframes: finalizeKeyframes(rawParsed.rawKeyframes, rawParsed.formatStartTime, rawParsed.timeBase),
        totalPackets: rawParsed.totalPackets,
        strictIdrChecked: false,
        excludedNonIdrCount: 0,
      };
    }

    // Inspect only keyframe packets via trace_headers (no video decoding) to keep strict IDR frames only.
    const totalKeyframes = rawParsed.rawKeyframes.length;
    let checkedKeyframes = 0;
    onProgress?.({ phase: 'idr', percent: 0, checked: 0, total: totalKeyframes });
    const traceLines: string[] = [];
    const onLog = ({ message }: { message: string }) => {
      if (!stillActive() || !message.includes('trace_headers')) return;
      traceLines.push(message);
      if (message.includes('Packet:') && message.includes('key frame')) {
        checkedKeyframes = Math.min(totalKeyframes, checkedKeyframes + 1);
        onProgress?.({
          phase: 'idr',
          percent: Math.round((checkedKeyframes / totalKeyframes) * 100),
          checked: checkedKeyframes,
          total: totalKeyframes,
        });
      }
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
      ], KEYFRAMES_TIMEOUT_MS, signal ? { signal } : undefined);
    } finally {
      ffmpeg.off('log', onLog);
    }
    checkActive();

    if (traceExit === 0) {
      const idrFlags = parseIdrFlagsFromTrace(traceLines, normalizedCodec);
      if (idrFlags.length === rawParsed.rawKeyframes.length) {
        const strictKeyframes = finalizeKeyframes(
          rawParsed.rawKeyframes,
          rawParsed.formatStartTime,
          rawParsed.timeBase,
          idrFlags,
        );
        // Only count excluded non-IDR packets that had usable timestamps (malformed ones are dropped anyway).
        const excludedNonIdrCount = idrFlags.reduce(
          (count, isIdr, index) => count + (!isIdr && hasPacketTimestamp(rawParsed.rawKeyframes[index], rawParsed.timeBase) ? 1 : 0),
          0,
        );
        return {
          keyframes: strictKeyframes,
          totalPackets: rawParsed.totalPackets,
          strictIdrChecked: true,
          excludedNonIdrCount,
        };
      }
    }

    return {
      keyframes: finalizeKeyframes(rawParsed.rawKeyframes, rawParsed.formatStartTime, rawParsed.timeBase),
      totalPackets: rawParsed.totalPackets,
      strictIdrChecked: false,
      excludedNonIdrCount: 0,
    };
  } finally {
    if (ffmpeg.loaded) {
      await ffmpeg.unmount(KEYFRAMES_DIR).catch(() => {});
      await ffmpeg.deleteFile(KEYFRAMES_OUTPUT).catch(() => {});
    }
  }
};
