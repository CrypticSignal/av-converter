/**
 * Generates a browser-playable MP4 preview (with audio) for video files the browser's native
 * <video> player can't decode directly — such as WMV (wmv1/wmv2/wmv3/vc1 + wma), AVI, FLV,
 * MPEG-2, or unsupported MKV/MOV codecs.
 *
 * The generated preview is strictly for playback/scrubbing/cropping inside MediaEditor; the
 * original input File is always kept untouched and used for probing and actual conversion.
 */
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { loadFFmpeg, switchToSingleThread, usesThreads } from './convertFile';
import {
  fileFromBytes,
  mountDiskOutput,
  mountInputFile,
  parseFFmpegDuration,
  withFallbackMimeType,
} from './ffmpegFs';
import { videoThreadArgs } from './manualCommand';
import { discardOutput, storedOutput } from './outputStorage';
import type { MediaInfo } from './probeFile';
import { nonnegative } from '../utils/progress';

const PREVIEW_INPUT_DIR = '/preview-in';
const PREVIEW_OUTPUT_DIR = '/preview-out';
const PREVIEW_FILENAME = 'preview.mp4';
const STORAGE_FULL = /No space left on device/i;

/**
 * How long a multi-threaded preview encode may go without any FFmpeg log or progress event before
 * it counts as hung and retries single-threaded. Shorter than full conversions because previews
 * use `-preset ultrafast` capped at 640px.
 */
export const PREVIEW_STALL_TIMEOUT_MS = 60_000;

/**
 * Maximum video duration (seconds) for which a transcoded browser preview starts automatically.
 * Longer videos prompt the user with a "Generate video preview" button instead of spending CPU
 * upfront when they may just want to convert without previewing.
 */
export const AUTO_PREVIEW_MAX_DURATION_SEC = 300;
/** Size cap (bytes) for auto-starting a transcoded preview when ffprobe couldn't read duration. */
export const AUTO_PREVIEW_MAX_BYTES = 100 * 1024 * 1024;
/** Size cap (bytes) for auto-starting a fast video-copy remux (e.g. H.264 inside MKV/AVI/TS). */
export const AUTO_REMUX_MAX_BYTES = 500 * 1024 * 1024;

/** Maximum width or height (px) for transcoded browser previews: fast to encode, crisp for trimming/cropping. */
const PREVIEW_MAX_DIMENSION = 640;

/**
 * Scale filter that fits within PREVIEW_MAX_DIMENSION without upscaling while keeping the aspect
 * ratio and guaranteeing even dimensions required by libx264 + yuv420p.
 */
export const PREVIEW_SCALE_FILTER =
  `scale='min(${PREVIEW_MAX_DIMENSION},iw)':'min(${PREVIEW_MAX_DIMENSION},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;

/** Video codecs browsers can usually decode natively once placed in an MP4 container. */
const REMUXABLE_VIDEO_CODECS = new Set(['h264']);

export type PreviewMode = 'remux' | 'transcode';

export interface GeneratedVideoPreview {
  url: string;
  file: File;
  mode: PreviewMode;
  /** OPFS folder backing `file`, if stored on disk. Caller must call `discardOutput` on cleanup. */
  storageFolder?: string[];
}

export interface VideoPreviewProgress {
  mode: PreviewMode;
  percent?: number;
}

/** Whether the video stream's codec can be tried with fast stream-copy remuxing into MP4 first. */
export const canRemuxForPreview = (videoCodec?: string): boolean =>
  Boolean(videoCodec && REMUXABLE_VIDEO_CODECS.has(videoCodec.toLowerCase()));

/**
 * Whether to start generating a browser preview automatically once native <video> fails.
 * Short videos and fast-remuxable containers start automatically; very long/large files requiring
 * transcoding prompt the user first.
 */
export const shouldAutoGeneratePreview = (
  file: Pick<File, 'size'>,
  mediaInfo?: MediaInfo,
): boolean => {
  const videoCodec = mediaInfo?.streams.find(stream => stream.type === 'video')?.codec;
  if (canRemuxForPreview(videoCodec)) {
    return file.size <= AUTO_REMUX_MAX_BYTES;
  }
  const duration = mediaInfo?.duration;
  if (duration !== undefined) {
    return duration <= AUTO_PREVIEW_MAX_DURATION_SEC;
  }
  return file.size <= AUTO_PREVIEW_MAX_BYTES;
};

/**
 * Build FFmpeg arguments to produce a browser-playable MP4 preview with audio.
 *
 * - `mode === 'remux'`: copies the video stream unchanged and encodes audio (if any) to stereo AAC.
 * - `mode === 'transcode'`: transcodes video with ultrafast 8-bit yuv420p H.264 (capped at 640px,
 *   1-second GOP for snappy scrubbing, VFR passthrough so 1000 fps ASF/WMV timebases don't blow up)
 *   and encodes audio (if any) to 96 kbps stereo 44.1 kHz AAC.
 */
export const buildVideoPreviewArgs = (
  inputPath: string,
  outputPath: string,
  mode: PreviewMode,
  threads: readonly string[] = videoThreadArgs(),
): string[] => {
  const audioArgs = ['-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100'];
  const commonTail = [
    ...audioArgs,
    '-max_muxing_queue_size', '1024',
    '-movflags', '+faststart',
    outputPath,
  ];

  if (mode === 'remux') {
    return [
      '-i', inputPath,
      '-map', '0:V:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      ...commonTail,
    ];
  }

  return [
    '-i', inputPath,
    ...threads,
    '-map', '0:V:0',
    '-map', '0:a:0?',
    '-vf', PREVIEW_SCALE_FILTER,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '28',
    '-g', '30',
    '-pix_fmt', 'yuv420p',
    '-fps_mode', 'vfr',
    ...commonTail,
  ];
};

export interface GenerateVideoPreviewOptions {
  file: File;
  duration?: number;
  videoCodec?: string;
  /** Skip stream-copy remuxing and transcode directly (e.g. if a remuxed preview wasn't playable). */
  forceTranscode?: boolean;
  signal?: AbortSignal;
  isActive: () => boolean;
  onProgress?: (progress: VideoPreviewProgress) => void;
}

class PreviewStorageFullError extends Error {
  constructor() {
    super('No space left on device');
  }
}

class PreviewThreadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const runPreviewAttempt = async (
  ffmpeg: FFmpeg,
  options: GenerateVideoPreviewOptions,
  mode: PreviewMode,
  onDisk: boolean,
): Promise<GeneratedVideoPreview> => {
  const { file, duration, signal, isActive, onProgress } = options;
  const stillActive = () => isActive() && !signal?.aborted;
  const checkActive = () => { if (!stillActive()) throw new Error('Preview cancelled'); };

  let inputMounted = false;
  let outputMounted = false;
  let outputFolder: string[] | undefined;
  let filesTouched = false;
  let effectiveDuration = duration;
  let storageFull = false;
  let stalled = false;
  let lastActivity = Date.now();

  const handleLog = ({ message }: { message: string }) => {
    lastActivity = Date.now();
    if (!stillActive()) return;
    if (STORAGE_FULL.test(message)) storageFull = true;
    if (effectiveDuration === undefined) {
      effectiveDuration = parseFFmpegDuration(message);
    }
  };

  const handleProgress = ({ time }: { progress: number; time?: number }) => {
    lastActivity = Date.now();
    if (!stillActive()) return;
    const seconds = nonnegative(time) ? time / 1_000_000 : undefined;
    const percent = effectiveDuration && seconds !== undefined
      ? Math.min(99, Math.max(0, (seconds / effectiveDuration) * 100))
      : undefined;
    onProgress?.({ mode, percent });
  };

  try {
    checkActive();
    onProgress?.({ mode });
    await loadFFmpeg(ffmpeg, stillActive);
    checkActive();

    filesTouched = true;
    await ffmpeg.deleteFile(PREVIEW_FILENAME).catch(() => {});
    inputMounted = await mountInputFile(ffmpeg, PREVIEW_INPUT_DIR, file);
    if (!inputMounted) throw new Error('Could not read the file for preview.');
    checkActive();

    if (onDisk) {
      outputFolder = await mountDiskOutput(ffmpeg, PREVIEW_OUTPUT_DIR, PREVIEW_FILENAME, checkActive);
      outputMounted = Boolean(outputFolder);
    }

    // Attach listeners after mounting so any earlier worker command has already drained.
    ffmpeg.on('log', handleLog);
    ffmpeg.on('progress', handleProgress);

    const inputPath = `${PREVIEW_INPUT_DIR}/${file.name}`;
    const outputPath = outputFolder ? `${PREVIEW_OUTPUT_DIR}/${PREVIEW_FILENAME}` : PREVIEW_FILENAME;
    const args = buildVideoPreviewArgs(inputPath, outputPath, mode);

    const threaded = usesThreads(ffmpeg);
    lastActivity = Date.now();
    const watchdog = threaded ? setInterval(() => {
      if (Date.now() - lastActivity < PREVIEW_STALL_TIMEOUT_MS) return;
      stalled = true;
      ffmpeg.terminate();
    }, 1000) : undefined;

    let exitCode: number;
    try {
      exitCode = await ffmpeg.exec(args, -1, signal ? { signal } : undefined);
    } catch (error) {
      if (stillActive() && threaded && (stalled || !signal?.aborted)) {
        throw new PreviewThreadError(error);
      }
      throw error;
    } finally {
      clearInterval(watchdog);
    }

    checkActive();
    if (storageFull && outputFolder) throw new PreviewStorageFullError();
    if (exitCode !== 0) throw new Error(`FFmpeg preview exited with code ${exitCode}`);

    let previewFile: File;
    let storageFolder: string[] | undefined;
    if (outputFolder) {
      await ffmpeg.unmount(PREVIEW_OUTPUT_DIR);
      outputMounted = false;
      checkActive();
      const stored = await storedOutput(outputFolder, PREVIEW_FILENAME);
      checkActive();
      previewFile = withFallbackMimeType(stored, PREVIEW_FILENAME, 'video/mp4');
      storageFolder = outputFolder;
      outputFolder = undefined;
    } else {
      const data = await ffmpeg.readFile(PREVIEW_FILENAME);
      checkActive();
      await ffmpeg.deleteFile(PREVIEW_FILENAME).catch(() => {});
      checkActive();
      previewFile = fileFromBytes(data as Uint8Array, PREVIEW_FILENAME, 'video/mp4');
    }

    return {
      url: URL.createObjectURL(previewFile),
      file: previewFile,
      mode,
      ...(storageFolder ? { storageFolder } : {}),
    };
  } finally {
    ffmpeg.off('log', handleLog);
    ffmpeg.off('progress', handleProgress);
    const canCleanWorker = ffmpeg.loaded;
    if (filesTouched && canCleanWorker) await ffmpeg.deleteFile(PREVIEW_FILENAME).catch(() => {});
    if (inputMounted && canCleanWorker) await ffmpeg.unmount(PREVIEW_INPUT_DIR).catch(() => {});
    if (outputMounted && canCleanWorker) await ffmpeg.unmount(PREVIEW_OUTPUT_DIR).catch(() => {});
    if (outputFolder) void discardOutput(outputFolder);
  }
};

/** Run a preview attempt with disk-full memory fallback and single-threaded recovery on MT stall/crash. */
const runPreviewWithRecovery = async (
  ffmpeg: FFmpeg,
  options: GenerateVideoPreviewOptions,
  mode: PreviewMode,
): Promise<GeneratedVideoPreview> => {
  const stillActive = () => options.isActive() && !options.signal?.aborted;
  let onDisk = true;
  const retried = new Set<'storage-full' | 'threads'>();
  for (;;) {
    try {
      return await runPreviewAttempt(ffmpeg, options, mode, onDisk);
    } catch (error) {
      if (!stillActive()) throw error;
      if (error instanceof PreviewStorageFullError && !retried.has('storage-full')) {
        retried.add('storage-full');
        onDisk = false;
        continue;
      }
      if (error instanceof PreviewThreadError && !retried.has('threads')) {
        retried.add('threads');
        await switchToSingleThread(ffmpeg, stillActive);
        continue;
      }
      throw error;
    }
  }
};

/**
 * Create a browser-playable MP4 preview (with audio) from `file` using FFmpeg.wasm.
 * Tries fast video stream-copy remuxing first when the codec is browser-compatible (e.g. H.264),
 * automatically falling back to ultrafast H.264/AAC transcoding when remuxing isn't possible.
 * Writes to OPFS when available (to keep previews out of memory), falling back to memory.
 */
export const generateVideoPreview = async (
  ffmpeg: FFmpeg,
  options: GenerateVideoPreviewOptions,
): Promise<GeneratedVideoPreview> => {
  const { videoCodec, forceTranscode = false, signal, isActive } = options;
  const tryRemuxFirst = !forceTranscode && canRemuxForPreview(videoCodec);
  if (tryRemuxFirst) {
    try {
      return await runPreviewWithRecovery(ffmpeg, options, 'remux');
    } catch (error) {
      if (!isActive() || signal?.aborted || !ffmpeg.loaded) throw error;
    }
  }
  return runPreviewWithRecovery(ffmpeg, options, 'transcode');
};
