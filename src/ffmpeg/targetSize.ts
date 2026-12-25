/**
 * Constrained file-size encoding methods, VBV / rate-control defaults, FFmpeg argument builders,
 * and size estimation helpers based on "The Complete Guide to Constrained File Size Encoding with FFmpeg".
 */
import type { FormatSettings } from '../config/formats';
import { CONTAINERS, videoAudioEncodingOf, type Container } from '../config/videoEncoders';

export type SizeConstrainingMethod =
  | 'capped-crf'
  | 'crf-then-2pass'
  | '2pass-abr'
  | '1pass-abr'
  | 'strict-cbr'
  | 'hard-cutoff';

export type TargetSizeUnit = 'decimal' | 'binary';

export interface SizeMethodInfo {
  id: SizeConstrainingMethod;
  label: string;
  shortLabel: string;
  passes: string;
  description: string;
  /** Uses the encoder's CRF slider. */
  usesCrf: boolean;
  /** Uses VBV parameters (-maxrate, -bufsize, vbv-init). */
  usesVbv: boolean;
  /** Uses an explicit target video bitrate (-b:v). */
  usesTargetBitrate: boolean;
  /** Runs multiple FFmpeg passes (2-pass ABR or CRF-first + 2-pass fallback). */
  usesMultiPass: boolean;
  /** Uses FFmpeg's hard file-size cutoff (-fs). */
  usesFs: boolean;
}

export const SIZE_CONSTRAINING_METHODS: readonly SizeMethodInfo[] = [
  {
    id: 'capped-crf',
    label: 'Single-Pass Capped CRF (Recommended)',
    shortLabel: 'Single-Pass Capped CRF',
    passes: '1 pass',
    description: 'Uses CRF quality with -maxrate and -bufsize VBV caps. Guarantees the size cap, avoids bloating simple clips, and runs in one pass.',
    usesCrf: true,
    usesVbv: true,
    usesTargetBitrate: false,
    usesMultiPass: false,
    usesFs: false,
  },
  {
    id: 'crf-then-2pass',
    label: 'CRF-First + 2-Pass Fallback (Best quality)',
    shortLabel: 'CRF-First + 2-Pass Fallback',
    passes: '1 or 3 passes',
    description: 'Tries unconstrained CRF first; if the file exceeds the cap, automatically runs 2-pass ABR at the budgeted bitrate. Best quality without bloating simple clips.',
    usesCrf: true,
    usesVbv: false,
    usesTargetBitrate: true,
    usesMultiPass: true,
    usesFs: false,
  },
  {
    id: '2pass-abr',
    label: '2-Pass ABR',
    shortLabel: '2-Pass ABR',
    passes: '2 passes',
    description: 'Analyzes the clip in Pass 1 and allocates bits across scenes in Pass 2 (-b:v with -pass 1/2). Best quality on tight caps, always fills the target budget.',
    usesCrf: false,
    usesVbv: false,
    usesTargetBitrate: true,
    usesMultiPass: true,
    usesFs: false,
  },
  {
    id: '1pass-abr',
    label: 'Single-Pass ABR',
    shortLabel: 'Single-Pass ABR',
    passes: '1 pass',
    description: 'Targets an average bitrate (-b:v alone) in one pass. Fast, but size accuracy is less reliable and quality can dip on complex scenes.',
    usesCrf: false,
    usesVbv: false,
    usesTargetBitrate: true,
    usesMultiPass: false,
    usesFs: false,
  },
  {
    id: 'strict-cbr',
    label: 'Strict CBR',
    shortLabel: 'Strict CBR',
    passes: '1 pass',
    description: 'Locks -b:v = -maxrate with VBV buffering and padding so bitrate stays constant. Guarantees the cap, but pads quiet scenes and lowers visual quality.',
    usesCrf: false,
    usesVbv: true,
    usesTargetBitrate: true,
    usesMultiPass: false,
    usesFs: false,
  },
  {
    id: 'hard-cutoff',
    label: 'Hard Cutoff (-fs)',
    shortLabel: 'Hard Cutoff (-fs)',
    passes: '1 pass',
    description: 'Encodes with CRF and stops writing once -fs reaches the byte limit. Never exceeds the cap, but truncates the end of the video if hit.',
    usesCrf: true,
    usesVbv: false,
    usesTargetBitrate: false,
    usesMultiPass: false,
    usesFs: true,
  },
];

export const SIZE_METHOD_MAP: Record<SizeConstrainingMethod, SizeMethodInfo> = Object.fromEntries(
  SIZE_CONSTRAINING_METHODS.map(m => [m.id, m]),
) as Record<SizeConstrainingMethod, SizeMethodInfo>;

export interface EncoderRateControlCaps {
  /** Whether the WASM build of this encoder supports 2-pass encoding. */
  supportsTwoPass: boolean;
  /** Whether Capped CRF uses explicit -bufsize and vbv-init (SVT-AV1 uses mbr= only in Capped CRF). */
  cappedCrfUsesBufsize: boolean;
  /** Whether Strict CBR uses explicit -bufsize and vbv-init. */
  strictCbrUsesBufsize: boolean;
  /** Default vbv-init ratio (0..1). */
  defaultVbvInit: number;
  /** Supports rc-lookahead frames (x264 / x265). */
  supportsRcLookahead: boolean;
  defaultRcLookahead: number;
  /** Supports qcomp quantizer curve compression (x264 / x265). */
  supportsQcomp: boolean;
  defaultQcomp: number;
  /** Supports keyframe interval (-g). */
  supportsGop: boolean;
  /** Optional note explaining encoder-specific constraints in WebAssembly. */
  twoPassUnavailableReason?: string;
}

const DEFAULT_ENCODER_CAPS: EncoderRateControlCaps = {
  supportsTwoPass: true,
  cappedCrfUsesBufsize: true,
  strictCbrUsesBufsize: true,
  defaultVbvInit: 0.9,
  supportsRcLookahead: false,
  defaultRcLookahead: 40,
  supportsQcomp: false,
  defaultQcomp: 0.6,
  supportsGop: true,
};

export const ENCODER_RATE_CONTROL_CAPS: Record<string, EncoderRateControlCaps> = {
  libx264: {
    supportsTwoPass: true,
    cappedCrfUsesBufsize: true,
    strictCbrUsesBufsize: true,
    defaultVbvInit: 0.9,
    supportsRcLookahead: true,
    defaultRcLookahead: 40,
    supportsQcomp: true,
    defaultQcomp: 0.6,
    supportsGop: true,
  },
  libx265: {
    supportsTwoPass: true,
    cappedCrfUsesBufsize: true,
    strictCbrUsesBufsize: true,
    defaultVbvInit: 0.9,
    supportsRcLookahead: true,
    defaultRcLookahead: 40,
    supportsQcomp: true,
    defaultQcomp: 0.6,
    supportsGop: true,
  },
  'libvpx-vp9': {
    supportsTwoPass: true,
    cappedCrfUsesBufsize: true,
    strictCbrUsesBufsize: true,
    defaultVbvInit: 0.67,
    supportsRcLookahead: false,
    defaultRcLookahead: 40,
    supportsQcomp: false,
    defaultQcomp: 0.6,
    supportsGop: true,
  },
  libvpx: {
    supportsTwoPass: true,
    cappedCrfUsesBufsize: true,
    strictCbrUsesBufsize: true,
    defaultVbvInit: 0.67,
    supportsRcLookahead: false,
    defaultRcLookahead: 40,
    supportsQcomp: false,
    defaultQcomp: 0.6,
    supportsGop: true,
  },
  'libaom-av1': {
    // Built with CONFIG_REALTIME_ONLY in vendor/ffmpeg-core; realtime usage is 1-pass only.
    supportsTwoPass: false,
    cappedCrfUsesBufsize: true,
    strictCbrUsesBufsize: true,
    defaultVbvInit: 0.67,
    supportsRcLookahead: false,
    defaultRcLookahead: 40,
    supportsQcomp: false,
    defaultQcomp: 0.6,
    supportsGop: true,
    twoPassUnavailableReason: 'AV1 (libaom) is built in realtime mode in the browser, so 2-pass methods are unavailable.',
  },
  libsvtav1: {
    // Vendored SVT-AV1 v1.2.1 does not support FFmpeg -pass 1/2.
    supportsTwoPass: false,
    cappedCrfUsesBufsize: false,
    strictCbrUsesBufsize: true,
    defaultVbvInit: 0.9,
    supportsRcLookahead: false,
    defaultRcLookahead: 40,
    supportsQcomp: false,
    defaultQcomp: 0.6,
    supportsGop: true,
    twoPassUnavailableReason: 'This browser build of SVT-AV1 supports single-pass methods (Capped CRF via mbr, ABR, Strict CBR, and -fs).',
  },
};

export const encoderRateControlCaps = (encoderName: string): EncoderRateControlCaps =>
  ENCODER_RATE_CONTROL_CAPS[encoderName] ?? DEFAULT_ENCODER_CAPS;

/** Resolve the active size constraining method, falling back to 'capped-crf' if unsupported by the encoder. */
export const resolveSizeMethod = (
  method: string | undefined,
  encoderName: string,
): SizeConstrainingMethod => {
  const valid = method && Object.hasOwn(SIZE_METHOD_MAP, method)
    ? method as SizeConstrainingMethod
    : 'capped-crf';
  const caps = encoderRateControlCaps(encoderName);
  if (!caps.supportsTwoPass && SIZE_METHOD_MAP[valid].usesMultiPass) {
    return 'capped-crf';
  }
  return valid;
};

/** Bytes per MB and kbps·s/MB multiplier M from Section 1 ("8000 vs 8388.6"). */
export const unitFactors = (unit: TargetSizeUnit): { bytesPerMb: number; multiplierM: number; unitLabel: string } =>
  unit === 'binary'
    ? { bytesPerMb: 1_048_576, multiplierM: (1_048_576 * 8) / 1000, unitLabel: 'MiB' }
    : { bytesPerMb: 1_000_000, multiplierM: 8000, unitLabel: 'MB' };

/** Container-aware default safety headroom (%) from Sections 1 & 2. */
export const defaultHeadroomPercent = (container: Container): number => {
  if (container === 'ts') return 10;
  return 5;
};

/** Typical container muxing overhead fraction from Section 2, used for file size estimation. */
export const typicalContainerOverhead = (container: Container): number => {
  if (container === 'ts') return 0.08;
  if (container === 'avi') return 0.02;
  if (container === 'ogv') return 0.015;
  if (container === 'flv') return 0.01;
  return 0.008;
};

/** Recommended VBV buffer window B (seconds) from Section 6. */
export const defaultBufferWindowSec = (clipDurationSec: number, method: SizeConstrainingMethod): number => {
  if (method === 'strict-cbr') return 1;
  if (clipDurationSec < 15) return 1;
  if (clipDurationSec > 600) return 3;
  return 2;
};

/** Native FFmpeg/encoder default keyframe interval (-g, frames) when `-g` is not specified. */
export const defaultGopFrames = (encoderName: string, fps?: number): number => {
  if (encoderName === 'libx264' || encoderName === 'libx265') return 250;
  if (encoderName === 'libvpx-vp9' || encoderName === 'libvpx') return 128;
  if (encoderName === 'libsvtav1') {
    const rate = fps && Number.isFinite(fps) && fps > 0 ? fps : 30;
    return Math.max(1, Math.round(rate * 5));
  }
  if (encoderName === 'libaom-av1') return 9999;
  return 250;
};

const X264_PRESET_LOOKAHEAD: Record<string, number> = {
  ultrafast: 0,
  superfast: 0,
  veryfast: 10,
  faster: 20,
  fast: 30,
  medium: 40,
  slow: 50,
  slower: 60,
  veryslow: 60,
};

const X265_PRESET_LOOKAHEAD: Record<string, number> = {
  ultrafast: 5,
  superfast: 10,
  veryfast: 15,
  faster: 15,
  fast: 15,
  medium: 20,
  slow: 25,
  slower: 40,
  veryslow: 40,
};

/** Native encoder/preset default rc-lookahead frames when rc-lookahead is not specified. */
export const defaultRcLookaheadFrames = (encoderName: string, settings: FormatSettings): number => {
  if (encoderName === 'libx264') return X264_PRESET_LOOKAHEAD[settings.x264Preset] ?? 40;
  if (encoderName === 'libx265') return X265_PRESET_LOOKAHEAD[settings.x265Preset] ?? 20;
  return 40;
};

const MP3_VBR_KBPS = [245, 225, 190, 175, 165, 130, 115, 100, 85, 65];

/**
 * Resolve total output audio bitrate in kbps for target-size video bitrate budgeting.
 * Uses probed audio bitrate when stream-copying, or the configured audio encoder bitrate.
 */
export const resolveAudioBudgetKbps = (
  settings: FormatSettings,
  container: Container,
  options: {
    originalContainer?: Container;
    hasAudioStream?: boolean;
    audioBitrateBps?: number;
    outputAudioTracks?: number;
    hasVideoAudio?: boolean;
  } = {},
): number => {
  const { originalContainer, hasAudioStream, audioBitrateBps, outputAudioTracks = 1, hasVideoAudio = true } = options;
  if (hasAudioStream === false || !hasVideoAudio || settings.videoAudio === 'none') return 0;
  const containerInfo = CONTAINERS[container];
  if (!containerInfo.audioFormats && !containerInfo.fixedAudio) return 0;

  const tracks = Math.max(1, outputAudioTracks);
  if (settings.videoAudio === 'copy' && !containerInfo.noAudioCopy) {
    if (audioBitrateBps && audioBitrateBps > 0) return Math.round(audioBitrateBps / 1000);
    return 128 * tracks;
  }

  const encoding = videoAudioEncodingOf(settings, originalContainer);
  if (!encoding) return 0;

  if (encoding.format === 'MP3' && settings.mp3EncodingType === 'vbr') {
    return (MP3_VBR_KBPS[Number(settings.mp3VbrSetting)] ?? 190) * tracks;
  }
  if (encoding.format === 'Vorbis' && settings.vorbisEncodingType === 'vbr') {
    return (64 + (Number(settings.vorbisQuality) || 6) * 24) * tracks;
  }

  const bitrateIdx = encoding.args.indexOf('-b:a');
  if (bitrateIdx !== -1) {
    const match = encoding.args[bitrateIdx + 1]?.match(/^(\d+)k$/i);
    if (match) return Number(match[1]) * tracks;
  }

  const codecIdx = encoding.args.indexOf('-c:a');
  const audioCodec = codecIdx !== -1 ? encoding.args[codecIdx + 1] : '';
  if (audioCodec.startsWith('pcm_')) {
    const bitDepth = Number(settings.wavBitDepth) || 16;
    const arIdx = encoding.args.indexOf('-ar');
    const sampleRate = arIdx !== -1 ? (Number(encoding.args[arIdx + 1]) || 48_000) : 44_100;
    return Math.round((sampleRate * 2 * bitDepth) / 1000) * tracks;
  }
  if (audioCodec === 'flac' || audioCodec === 'alac') return 760 * tracks;
  if (audioCodec === 'adpcm_ima_amv') return 88 * tracks;
  if (audioCodec === 'roq_dpcm') return 352 * tracks;
  return 160 * tracks;
};

const parseOptionalPositive = (raw: string | undefined): number | undefined => {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const parseOptionalNonNegative = (raw: string | undefined): number | undefined => {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

export interface TargetSizeContext {
  settings: FormatSettings;
  encoderName: string;
  container: Container;
  clipDurationSec: number;
  audioKbps: number;
  fps?: number;
}

export interface ResolvedTargetSizeParams {
  method: SizeConstrainingMethod;
  unit: TargetSizeUnit;
  unitLabel: string;
  targetMb: number;
  maxBytes: number;
  bytesPerMb: number;
  multiplierM: number;
  /** Default and effective headroom (%). */
  defaultHeadroom: number;
  headroom: number;
  /** Audio bitrate budgeted in kbps. */
  audioKbps: number;
  /** Total usable budget in kilobits after headroom. */
  usableTotalKb: number;
  /** Remaining video budget in kilobits after audio. */
  videoBudgetKb: number;
  /** True when audio alone consumes the entire usable target budget. */
  audioExceedsBudget: boolean;
  /** Recommended buffer window B in seconds. */
  bufferWindowSec: number;
  /** Default and effective -b:v video bitrate (kbps). */
  defaultVideoBitrateKbps: number;
  videoBitrateKbps: number;
  /** Default and effective -maxrate (kbps). */
  defaultMaxrateKbps: number;
  maxrateKbps: number;
  /** Default and effective -bufsize (kb). */
  defaultBufsizeKb: number;
  bufsizeKb: number;
  /** Whether explicit vbv-init / -rc_init_occupancy is enabled (omitted by default). */
  vbvInitEnabled: boolean;
  /** Native encoder default vbv-init (0.01..1.0), and effective value when enabled (undefined when disabled). */
  defaultVbvInit: number;
  vbvInit: number | undefined;
  /** Whether explicit rc-lookahead is enabled (omitted by default). */
  rcLookaheadEnabled: boolean;
  /** Native preset default rc-lookahead (frames, x264/x265), and effective value when enabled. */
  defaultRcLookahead: number;
  rcLookahead: number | undefined;
  /** Whether explicit qcomp is enabled (omitted by default). */
  qcompEnabled: boolean;
  /** Native encoder default qcomp (0..1, x264/x265), and effective value when enabled. */
  defaultQcomp: number;
  qcomp: number | undefined;
  /** Whether explicit -g keyframe interval is enabled (omitted by default). */
  gopEnabled: boolean;
  /** Recommended -g keyframe interval (frames) when enabled, and effective -g value (undefined when disabled). */
  defaultGop: number;
  gop: number | undefined;
  /** Default and effective -fs limit (MB and bytes). */
  defaultFsMb: number;
  fsMb: number;
  fsBytes: number;
  /** Whether VBV bufsize & vbv-init apply to this encoder + method. */
  usesBufsize: boolean;
  /** Whether the user has manually overridden any auto-computed parameter. */
  hasCustomOverrides: boolean;
}

/**
 * Compute recommended defaults and merge any user-edited overrides for Target Size mode.
 * Shared by UI controls, FFmpeg argument generation, and live file size estimation.
 */
export const resolveTargetSizeParams = ({
  settings,
  encoderName,
  container,
  clipDurationSec,
  audioKbps,
  fps,
}: TargetSizeContext): ResolvedTargetSizeParams | null => {
  const targetMb = Number(settings.videoTargetMb);
  if (!Number.isFinite(targetMb) || targetMb <= 0) return null;
  if (!Number.isFinite(clipDurationSec) || clipDurationSec <= 0) return null;

  const method = resolveSizeMethod(settings.videoSizeMethod, encoderName);
  const unit: TargetSizeUnit = settings.videoTargetUnit === 'binary' ? 'binary' : 'decimal';
  const { bytesPerMb, multiplierM, unitLabel } = unitFactors(unit);
  const caps = encoderRateControlCaps(encoderName);

  const defaultHeadroom = defaultHeadroomPercent(container);
  const parsedHeadroom = parseOptionalNonNegative(settings.videoTargetHeadroom);
  const headroom = parsedHeadroom !== undefined ? Math.min(50, parsedHeadroom) : defaultHeadroom;

  const usableTotalKb = targetMb * (1 - headroom / 100) * multiplierM;
  const audioKb = audioKbps * clipDurationSec;
  const rawVideoBudgetKb = usableTotalKb - audioKb;
  const audioExceedsBudget = rawVideoBudgetKb <= 0;
  const videoBudgetKb = Math.max(0, rawVideoBudgetKb);

  const dur = Math.max(clipDurationSec, 0.1);
  const bufferWindowSec = defaultBufferWindowSec(dur, method);

  const defaultVideoBitrateKbps = Math.max(50, Math.floor(videoBudgetKb / dur));
  const videoBitrateOverride = parseOptionalPositive(settings.videoTargetBitrate);
  const videoBitrateKbps = videoBitrateOverride !== undefined
    ? Math.max(10, Math.round(videoBitrateOverride))
    : defaultVideoBitrateKbps;

  // Section 1: Capped CRF includes buffer window B in denominator so draining initial VBV reserve cannot overshoot.
  // Strict CBR locks -maxrate = -b:v.
  const defaultMaxrateKbps = method === 'strict-cbr'
    ? defaultVideoBitrateKbps
    : Math.max(50, Math.floor(videoBudgetKb / (dur + bufferWindowSec)));
  const maxrateOverride = parseOptionalPositive(settings.videoTargetMaxrate);
  const maxrateKbps = maxrateOverride !== undefined
    ? Math.max(10, Math.round(maxrateOverride))
    : defaultMaxrateKbps;

  // Section 6: bufsize = maxrate * B; automatically tracks edited maxrate when bufsize itself isn't overridden.
  const defaultBufsizeKb = Math.max(50, Math.round(maxrateKbps * bufferWindowSec));
  const bufsizeOverride = parseOptionalPositive(settings.videoTargetBufsize);
  const bufsizeKb = bufsizeOverride !== undefined
    ? Math.max(10, Math.round(bufsizeOverride))
    : defaultBufsizeKb;

  const vbvInitEnabled = Boolean(settings.videoTargetVbvInitEnabled);
  const defaultVbvInit = caps.defaultVbvInit;
  const vbvInitOverride = parseOptionalPositive(settings.videoTargetVbvInit);
  const vbvInit = vbvInitEnabled
    ? (vbvInitOverride !== undefined ? Math.max(0.01, Math.min(1, Math.round(vbvInitOverride * 100) / 100)) : defaultVbvInit)
    : undefined;

  const rcLookaheadEnabled = Boolean(settings.videoTargetRcLookaheadEnabled);
  const defaultRcLookahead = defaultRcLookaheadFrames(encoderName, settings);
  const rcLookaheadOverride = parseOptionalNonNegative(settings.videoTargetRcLookahead);
  const rcLookahead = rcLookaheadEnabled
    ? (rcLookaheadOverride !== undefined ? Math.max(0, Math.min(250, Math.round(rcLookaheadOverride))) : defaultRcLookahead)
    : undefined;

  const qcompEnabled = Boolean(settings.videoTargetQcompEnabled);
  const defaultQcomp = caps.defaultQcomp;
  const qcompOverride = parseOptionalNonNegative(settings.videoTargetQcomp);
  const qcomp = qcompEnabled
    ? (qcompOverride !== undefined ? Math.max(0, Math.min(1, Math.round(qcompOverride * 100) / 100)) : defaultQcomp)
    : undefined;

  const gopEnabled = Boolean(settings.videoTargetGopEnabled);
  const defaultGop = defaultGopFrames(encoderName, fps);
  const gopOverride = parseOptionalPositive(settings.videoTargetGop);
  const gop = gopEnabled
    ? (gopOverride !== undefined ? Math.max(1, Math.round(gopOverride)) : defaultGop)
    : undefined;

  const defaultFsMb = targetMb;
  const fsMbOverride = parseOptionalPositive(settings.videoTargetFsMb);
  const fsMb = fsMbOverride !== undefined ? fsMbOverride : defaultFsMb;
  const fsBytes = Math.max(1024, Math.round(fsMb * bytesPerMb));

  const usesBufsize = (method === 'capped-crf' && caps.cappedCrfUsesBufsize)
    || (method === 'strict-cbr' && caps.strictCbrUsesBufsize);

  const hasCustomOverrides = Boolean(
    settings.videoTargetHeadroom.trim()
    || settings.videoTargetBitrate.trim()
    || settings.videoTargetMaxrate.trim()
    || settings.videoTargetBufsize.trim()
    || vbvInitEnabled
    || settings.videoTargetVbvInit.trim()
    || rcLookaheadEnabled
    || settings.videoTargetRcLookahead.trim()
    || qcompEnabled
    || settings.videoTargetQcomp.trim()
    || gopEnabled
    || settings.videoTargetGop.trim()
    || settings.videoTargetFsMb.trim(),
  );

  return {
    method,
    unit,
    unitLabel,
    targetMb,
    maxBytes: Math.round(targetMb * bytesPerMb),
    bytesPerMb,
    multiplierM,
    defaultHeadroom,
    headroom,
    audioKbps,
    usableTotalKb,
    videoBudgetKb,
    audioExceedsBudget,
    bufferWindowSec,
    defaultVideoBitrateKbps,
    videoBitrateKbps,
    defaultMaxrateKbps,
    maxrateKbps,
    defaultBufsizeKb,
    bufsizeKb,
    vbvInitEnabled,
    defaultVbvInit,
    vbvInit,
    rcLookaheadEnabled,
    defaultRcLookahead,
    rcLookahead,
    qcompEnabled,
    defaultQcomp,
    qcomp,
    gopEnabled,
    defaultGop,
    gop,
    defaultFsMb,
    fsMb,
    fsBytes,
    usesBufsize,
    hasCustomOverrides,
  };
};

// ---------------------------------------------------------------------------
// FFmpeg argument manipulation for each encoder & constraining method.
// ---------------------------------------------------------------------------

/** Remove option pairs (e.g. `-crf 23`, `-b:v 0`) from an encoder arg list. */
const stripFlags = (args: readonly string[], flags: ReadonlySet<string>): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (flags.has(args[i]) && i + 1 < args.length) {
      i++;
      continue;
    }
    out.push(args[i]);
  }
  return out;
};

/** Merge colon-separated encoder params (e.g. `-x264-params`, `-x265-params`, `-svtav1-params`). */
const mergeColonParams = (args: readonly string[], flag: string, entries: readonly string[]): string[] => {
  if (entries.length === 0) return [...args];
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return [...args, flag, entries.join(':')];
  }
  const existing = args[idx + 1].split(':').filter(Boolean);
  const overrideKeys = new Set(entries.map(e => e.split('=')[0]));
  const kept = existing.filter(e => !overrideKeys.has(e.split('=')[0]));
  const merged = [...kept, ...entries].join(':');
  return args.map((arg, i) => (i === idx + 1 ? merged : arg));
};

export const PASS_LOG_PREFIX = 'ffmpeg2pass';
export const X265_STATS_FILE = 'x265_2pass.log';

/** Files written by FFmpeg / x264 / x265 / libvpx during 2-pass encodes that must be cleaned up. */
export const TWO_PASS_LOG_FILES = [
  `${PASS_LOG_PREFIX}-0.log`,
  `${PASS_LOG_PREFIX}-0.log.mbtree`,
  X265_STATS_FILE,
  `${X265_STATS_FILE}.cutree`,
  `${X265_STATS_FILE}.temp`,
];

export type TargetSizePassVariant =
  | 'capped-crf'
  | 'crf-pure'
  | '1pass-abr'
  | '2pass-1'
  | '2pass-2'
  | 'strict-cbr'
  | 'hard-cutoff';

/** Collect optional colon-separated x264/x265 rate-control entries that the user explicitly enabled. */
const optionalX26xEntries = (
  params: ResolvedTargetSizeParams,
  options: { includeVbvInit?: boolean; includeQcomp?: boolean } = {},
): string[] => {
  const entries: string[] = [];
  if (options.includeVbvInit && params.vbvInit !== undefined) {
    entries.push(`vbv-init=${params.vbvInit}`);
  }
  if (params.rcLookahead !== undefined) {
    entries.push(`rc-lookahead=${params.rcLookahead}`);
  }
  if (options.includeQcomp && params.qcomp !== undefined) {
    entries.push(`qcomp=${params.qcomp}`);
  }
  return entries;
};

/**
 * Transform an encoder's default CRF args into the exact rate-control arguments for a given
 * target-size method and pass variant.
 */
export const applyTargetSizeToEncoderArgs = (
  encoderName: string,
  baseEncoderArgs: readonly string[],
  params: ResolvedTargetSizeParams,
  variant: TargetSizePassVariant,
): string[] => {
  const caps = encoderRateControlCaps(encoderName);
  const gopArgs = caps.supportsGop && params.gop !== undefined ? ['-g', String(params.gop)] : [];

  // Pure CRF (used for Pass 1 of CRF-First + 2-Pass Fallback, or Hard Cutoff -fs).
  if (variant === 'crf-pure' || variant === 'hard-cutoff') {
    let args = [...baseEncoderArgs, ...gopArgs];
    const entries = optionalX26xEntries(params, { includeQcomp: true });
    if (encoderName === 'libx264') {
      args = mergeColonParams(args, '-x264-params', entries);
    } else if (encoderName === 'libx265') {
      args = mergeColonParams(args, '-x265-params', entries);
    }
    return args;
  }

  // Single-Pass Capped CRF.
  if (variant === 'capped-crf') {
    if (encoderName === 'libx264') {
      let args = [
        ...baseEncoderArgs,
        '-maxrate', `${params.maxrateKbps}k`,
        '-bufsize', `${params.bufsizeKb}k`,
        ...gopArgs,
      ];
      args = mergeColonParams(args, '-x264-params', optionalX26xEntries(params, {
        includeVbvInit: true,
        includeQcomp: true,
      }));
      return args;
    }
    if (encoderName === 'libx265') {
      let args = [...baseEncoderArgs, ...gopArgs];
      args = mergeColonParams(args, '-x265-params', [
        `vbv-maxrate=${params.maxrateKbps}`,
        `vbv-bufsize=${params.bufsizeKb}`,
        ...optionalX26xEntries(params, { includeVbvInit: true, includeQcomp: true }),
      ]);
      return args;
    }
    if (encoderName === 'libsvtav1') {
      let args = [...baseEncoderArgs, ...gopArgs];
      args = mergeColonParams(args, '-svtav1-params', [`mbr=${params.maxrateKbps}`]);
      return args;
    }
    // VP9 / VP8 / libaom-av1: Constrained Quality uses -crf + -b:v <maxrate>k + VBV flags.
    const stripped = stripFlags(baseEncoderArgs, new Set(['-b:v']));
    const initOccupancyArgs = params.vbvInit !== undefined
      ? ['-rc_init_occupancy', String(Math.max(1000, Math.round(params.vbvInit * params.bufsizeKb * 1000)))]
      : [];
    return [
      ...stripped,
      '-b:v', `${params.maxrateKbps}k`,
      '-maxrate', `${params.maxrateKbps}k`,
      '-bufsize', `${params.bufsizeKb}k`,
      ...initOccupancyArgs,
      ...gopArgs,
    ];
  }

  // Strict CBR: -b:v = -maxrate + VBV buffer + padding.
  if (variant === 'strict-cbr') {
    const stripped = stripFlags(baseEncoderArgs, new Set(['-crf', '-b:v']));
    const rateKbps = params.maxrateKbps;
    if (encoderName === 'libx264') {
      let args = [
        '-b:v', `${rateKbps}k`,
        '-minrate', `${rateKbps}k`,
        '-maxrate', `${rateKbps}k`,
        '-bufsize', `${params.bufsizeKb}k`,
        ...stripped,
        ...gopArgs,
      ];
      args = mergeColonParams(args, '-x264-params', [
        'nal-hrd=cbr',
        ...optionalX26xEntries(params, { includeVbvInit: true }),
      ]);
      return args;
    }
    if (encoderName === 'libx265') {
      let args = ['-b:v', `${rateKbps}k`, ...stripped, ...gopArgs];
      args = mergeColonParams(args, '-x265-params', [
        `vbv-maxrate=${rateKbps}`,
        `vbv-bufsize=${params.bufsizeKb}`,
        'strict-cbr=1',
        ...optionalX26xEntries(params, { includeVbvInit: true }),
      ]);
      return args;
    }
    if (encoderName === 'libsvtav1') {
      const bufMs = Math.max(20, Math.min(10_000, Math.round((params.bufsizeKb / Math.max(1, rateKbps)) * 1000)));
      const svtEntries = ['rc=2', `buf-sz=${bufMs}`];
      if (params.vbvInit !== undefined) {
        const initMs = Math.max(20, Math.min(bufMs, Math.round(bufMs * params.vbvInit)));
        svtEntries.push(`buf-initial-sz=${initMs}`);
      }
      let args = ['-b:v', `${rateKbps}k`, ...stripped, ...gopArgs];
      args = mergeColonParams(args, '-svtav1-params', svtEntries);
      return args;
    }
    const initOccupancyArgs = params.vbvInit !== undefined
      ? ['-rc_init_occupancy', String(Math.max(1000, Math.round(params.vbvInit * params.bufsizeKb * 1000)))]
      : [];
    return [
      '-b:v', `${rateKbps}k`,
      '-minrate', `${rateKbps}k`,
      '-maxrate', `${rateKbps}k`,
      '-bufsize', `${params.bufsizeKb}k`,
      ...initOccupancyArgs,
      ...stripped,
      ...gopArgs,
    ];
  }

  // 1-Pass ABR and 2-Pass ABR (Pass 1 / Pass 2): -b:v alone (no VBV, avoiding the silent x264 CBR trap).
  const stripped = stripFlags(baseEncoderArgs, new Set(['-crf', '-b:v']));
  let args = ['-b:v', `${params.videoBitrateKbps}k`, ...stripped, ...gopArgs];

  if (encoderName === 'libx264') {
    args = mergeColonParams(args, '-x264-params', optionalX26xEntries(params, { includeQcomp: true }));
    if (variant === '2pass-1') args.push('-pass', '1', '-passlogfile', PASS_LOG_PREFIX);
    if (variant === '2pass-2') args.push('-pass', '2', '-passlogfile', PASS_LOG_PREFIX);
    return args;
  }

  if (encoderName === 'libx265') {
    const x265Entries = optionalX26xEntries(params, { includeQcomp: true });
    if (variant === '2pass-1') x265Entries.push('pass=1', `stats=${X265_STATS_FILE}`);
    if (variant === '2pass-2') x265Entries.push('pass=2', `stats=${X265_STATS_FILE}`);
    return mergeColonParams(args, '-x265-params', x265Entries);
  }

  if (encoderName === 'libsvtav1') {
    return mergeColonParams(args, '-svtav1-params', ['rc=1']);
  }

  // VP9 / VP8 / libaom-av1
  if (variant === '2pass-1') args.push('-pass', '1', '-passlogfile', PASS_LOG_PREFIX);
  if (variant === '2pass-2') args.push('-pass', '2', '-passlogfile', PASS_LOG_PREFIX);
  return args;
};

/**
 * Estimate the maximum video bytes allowed by VBV leaky bucket math (Section 6):
 *   Max bits over T seconds = (vbvInit * bufsize) + (maxrate * T)
 */
export const vbvMaxVideoBytes = (
  maxrateKbps: number,
  bufsizeKb: number,
  vbvInit: number,
  clipDurationSec: number,
  usesBufsize: boolean,
): number => {
  const bucketKb = usesBufsize ? vbvInit * bufsizeKb : 0;
  const totalKb = bucketKb + maxrateKbps * Math.max(clipDurationSec, 0.1);
  return Math.round((totalKb * 1000) / 8);
};

/**
 * Estimate final output bytes for Target Size mode given the resolved parameters,
 * unconstrained CRF video estimate (when available), audio bytes, and container overhead.
 */
export const estimateTargetSizeBytes = (
  params: ResolvedTargetSizeParams,
  clipDurationSec: number,
  audioBytes: number,
  container: Container,
  crfVideoBytes: number | null,
): number => {
  const overhead = 1 + typicalContainerOverhead(container);
  const dur = Math.max(clipDurationSec, 0.1);
  const abrVideoBytes = Math.round((params.videoBitrateKbps * 1000 * dur) / 8);

  if (params.method === 'capped-crf') {
    const capVideoBytes = vbvMaxVideoBytes(
      params.maxrateKbps,
      params.bufsizeKb,
      params.vbvInit ?? params.defaultVbvInit,
      dur,
      params.usesBufsize,
    );
    const estVideoBytes = crfVideoBytes !== null ? Math.min(crfVideoBytes, capVideoBytes) : capVideoBytes;
    return Math.max(2048, Math.round((estVideoBytes + audioBytes) * overhead));
  }

  if (params.method === 'crf-then-2pass') {
    const crfTotal = crfVideoBytes !== null
      ? Math.max(2048, Math.round((crfVideoBytes + audioBytes) * overhead))
      : null;
    if (crfTotal !== null && crfTotal <= params.maxBytes) {
      return crfTotal;
    }
    return Math.max(2048, Math.round((abrVideoBytes + audioBytes) * overhead));
  }

  if (params.method === 'strict-cbr') {
    // Strict CBR locks output video bitrate to -maxrate (linked to -b:v) with filler padding.
    const cbrVideoBytes = Math.round((params.maxrateKbps * 1000 * dur) / 8);
    return Math.max(2048, Math.round((cbrVideoBytes + audioBytes) * overhead));
  }

  if (params.method === 'hard-cutoff') {
    const crfTotal = crfVideoBytes !== null
      ? Math.max(2048, Math.round((crfVideoBytes + audioBytes) * overhead))
      : null;
    return Math.max(2048, crfTotal !== null ? Math.min(crfTotal, params.fsBytes) : params.fsBytes);
  }

  // 2pass-abr and 1pass-abr
  return Math.max(2048, Math.round((abrVideoBytes + audioBytes) * overhead));
};

/**
 * Resolution recommendation from Section 8 ("Squeezing Maximum Quality into Tight Caps")
 * when the budgeted video bitrate is tight.
 */
export const tightBitrateAdvice = (videoKbps: number, sourceHeight?: number): string | null => {
  if (videoKbps < 400 && (!sourceHeight || sourceHeight > 360)) {
    return `At ~${videoKbps} kbps, scaling down to 360p (or lowering audio bitrate / FPS) will noticeably improve quality.`;
  }
  if (videoKbps < 900 && (!sourceHeight || sourceHeight > 480)) {
    return `At ~${videoKbps} kbps, scaling down to 480p (or trimming audio bitrate) helps keep detail sharp.`;
  }
  if (videoKbps < 2500 && sourceHeight && sourceHeight > 720) {
    return `At ~${videoKbps} kbps, scaling from ${sourceHeight}p down to 720p often looks sharper than keeping full resolution.`;
  }
  return null;
};
