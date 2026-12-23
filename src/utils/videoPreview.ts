/**
 * Generates a browser-playable MP4 preview (with audio) for video files the browser's native
 * <video> player can't decode directly — such as WMV (wmv1/wmv2/wmv3/vc1 + wma), AVI, FLV,
 * MPEG-2, or unsupported MKV/MOV codecs.
 *
 * The generated preview is strictly for playback/scrubbing/cropping inside VideoTrimmer; the
 * original input File is always kept untouched and used for probing and actual conversion.
 */
import type { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';
import { loadFFmpeg } from './convertFile';
import { DISK_FS, type DiskMountOptions } from './diskFileSystem';
import { videoThreadArgs } from './manualCommand';
import { discardOutput, prepareOutputFolder, storedOutput } from './outputStorage';
import type { MediaInfo } from './probeFile';
import { nonnegative } from './progress';

const PREVIEW_INPUT_DIR = '/preview-in';
const PREVIEW_OUTPUT_DIR = '/preview-out';
const PREVIEW_FILENAME = 'preview.mp4';
const WORKERFS = 'WORKERFS' as FFFSType;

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
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      ...commonTail,
    ];
  }

  return [
    '-i', inputPath,
    ...threads,
    '-map', '0:v:0',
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

const runPreviewAttempt = async (
  ffmpeg: FFmpeg,
  options: GenerateVideoPreviewOptions,
  mode: PreviewMode,
): Promise<GeneratedVideoPreview> => {
  const { file, duration, signal, isActive, onProgress } = options;
  const stillActive = () => isActive() && !signal?.aborted;
  const checkActive = () => { if (!stillActive()) throw new Error('Preview cancelled'); };

  let inputMounted = false;
  let outputMounted = false;
  let outputFolder: string[] | undefined;
  let filesTouched = false;
  let effectiveDuration = duration;

  const handleLog = ({ message }: { message: string }) => {
    if (!stillActive() || effectiveDuration !== undefined) return;
    const match = message.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (match) {
      const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      if (seconds > 0) effectiveDuration = seconds;
    }
  };

  const handleProgress = ({ time }: { progress: number; time?: number }) => {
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

    ffmpeg.on('log', handleLog);
    ffmpeg.on('progress', handleProgress);
    filesTouched = true;

    await ffmpeg.deleteFile(PREVIEW_FILENAME).catch(() => {});
    await ffmpeg.createDir(PREVIEW_INPUT_DIR).catch(() => {});
    inputMounted = await ffmpeg.mount(WORKERFS, { blobs: [{ name: file.name, data: file }] }, PREVIEW_INPUT_DIR);
    if (!inputMounted) throw new Error('Could not read the file for preview.');
    checkActive();

    outputFolder = await prepareOutputFolder();
    checkActive();
    if (outputFolder) {
      await ffmpeg.createDir(PREVIEW_OUTPUT_DIR).catch(() => {});
      const mountOptions: DiskMountOptions = { folder: outputFolder, name: PREVIEW_FILENAME };
      outputMounted = await ffmpeg.mount(DISK_FS as FFFSType, mountOptions as object, PREVIEW_OUTPUT_DIR).catch(() => false);
      checkActive();
      if (!outputMounted) {
        void discardOutput(outputFolder);
        outputFolder = undefined;
      }
    }

    const inputPath = `${PREVIEW_INPUT_DIR}/${file.name}`;
    const outputPath = outputFolder ? `${PREVIEW_OUTPUT_DIR}/${PREVIEW_FILENAME}` : PREVIEW_FILENAME;
    const args = buildVideoPreviewArgs(inputPath, outputPath, mode);

    const exitCode = await ffmpeg.exec(args, -1, signal ? { signal } : undefined);
    checkActive();
    if (exitCode !== 0) throw new Error(`FFmpeg preview exited with code ${exitCode}`);

    if (outputFolder) {
      await ffmpeg.unmount(PREVIEW_OUTPUT_DIR);
      outputMounted = false;
      checkActive();
      const stored = await storedOutput(outputFolder, PREVIEW_FILENAME);
      checkActive();
      const previewFile = stored.type
        ? stored
        : new File([stored], PREVIEW_FILENAME, { type: 'video/mp4', lastModified: stored.lastModified });
      const url = URL.createObjectURL(previewFile);
      const storageFolder = outputFolder;
      outputFolder = undefined;
      return { url, file: previewFile, mode, storageFolder };
    }

    const data = await ffmpeg.readFile(PREVIEW_FILENAME);
    checkActive();
    await ffmpeg.deleteFile(PREVIEW_FILENAME).catch(() => {});
    checkActive();
    const bytes = data as Uint8Array;
    const blobPart = bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : bytes.slice();
    const previewFile = new File([blobPart], PREVIEW_FILENAME, { type: 'video/mp4' });
    const url = URL.createObjectURL(previewFile);
    return { url, file: previewFile, mode };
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
      return await runPreviewAttempt(ffmpeg, options, 'remux');
    } catch (error) {
      if (!isActive() || signal?.aborted || !ffmpeg.loaded) throw error;
    }
  }
  return runPreviewAttempt(ffmpeg, options, 'transcode');
};
