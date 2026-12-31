/**
 * Pure stream bitrate-mode (CBR / ABR / VBR) detection and packet-level bitrate estimation:
 * 1. Deterministic codec classification (e.g. PCM/AC3 -> CBR, FLAC/FFV1 -> VBR).
 * 2. Fast header / SEI inspection for MP3 (Xing/Info/LAME/VBRI) and H.264/HEVC (x264/x265).
 * 3. Statistical packet-size and 1-second window bitrate analysis from ffprobe packet dumps.
 */

export type BitrateMode = 'CBR' | 'VBR' | 'ABR';

export interface PacketSample {
  size: number;
  durationTime?: number;
  ptsTime?: number;
  dtsTime?: number;
}

const INHERENT_CBR_AUDIO_CODECS = new Set(['ac3', 'g722', 'g726', 'g726le', 'gsm', 'gsm_ms']);
const INHERENT_VBR_AUDIO_CODECS = new Set(['flac', 'alac', 'wavpack', 'ape', 'tta', 'truehd', 'mlp', 'tak', 'shorten']);
const INHERENT_CBR_VIDEO_CODECS = new Set(['dvvideo']);
const INHERENT_VBR_VIDEO_CODECS = new Set(['ffv1', 'huffyuv', 'ffvhuff', 'utvideo', 'magicyuv', 'lagarith', 'qtrle', 'zmbv']);

export const positive = (value: unknown): number | undefined => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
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
