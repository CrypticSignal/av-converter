/**
 * Shared helpers for mounting files in FFmpeg's virtual filesystem (WORKERFS for read-only
 * inputs, OPFS/DISK_FS for disk-backed outputs), reading output files back without duplicating
 * memory, and parsing FFmpeg duration log lines.
 */
import type { FFFSType, FFmpeg } from '@ffmpeg/ffmpeg';
import { DISK_FS, type DiskMountOptions } from './diskFileSystem';
import { discardOutput, prepareOutputFolder } from './outputStorage';

/** FFFSType.WORKERFS; the package's runtime exports are stubbed outside browsers. */
export const WORKERFS = 'WORKERFS' as FFFSType;

/** How FFmpeg reports that a write failed for lack of space (OPFS quota exceeded; see diskFileSystem.ts). */
export const STORAGE_FULL = /No space left on device/i;

/** Whether the browser supports cooperative AbortSignal cancellation of FFmpeg WASM calls. */
export const supportsCooperativeAbort = (): boolean =>
  globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined';

/** Parse an FFmpeg `Duration: HH:MM:SS.xx` log line into positive seconds, or undefined. */
export const parseFFmpegDuration = (message: string): number | undefined => {
  const match = message.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return undefined;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return seconds > 0 ? seconds : undefined;
};

/** Mount `file` read-only at `dir` via WORKERFS so large inputs are read on demand. */
export const mountInputFile = async (ffmpeg: FFmpeg, dir: string, file: File): Promise<boolean> => {
  await ffmpeg.createDir(dir).catch(() => {}); // Exists after an earlier run.
  return ffmpeg.mount(WORKERFS, { blobs: [{ name: file.name, data: file }] }, dir);
};

/**
 * Prepare an OPFS output folder and mount it via DISK_FS at `dir` so FFmpeg writes directly to
 * disk rather than into WASM memory. Returns the OPFS folder path on success, or undefined when
 * disk output is unavailable (cleaning up any partially created folder).
 */
export const mountDiskOutput = async (
  ffmpeg: FFmpeg,
  dir: string,
  outputFilename: string,
  checkActive: () => void,
): Promise<string[] | undefined> => {
  const folder = await prepareOutputFolder();
  checkActive();
  if (!folder) return undefined;
  await ffmpeg.createDir(dir).catch(() => {}); // Exists after an earlier run.
  const options: DiskMountOptions = { folder, name: outputFilename };
  // ffmpeg.wasm's types only know the core's own file systems and their options, but it
  // passes both to the worker untouched.
  const mounted = await ffmpeg.mount(DISK_FS as FFFSType, options as object, dir).catch(() => false);
  if (!mounted) {
    void discardOutput(folder);
    checkActive();
    return undefined;
  }
  try {
    checkActive();
  } catch (error) {
    // Caller went inactive while mounting: unmount and discard so nothing leaks.
    if (ffmpeg.loaded) await ffmpeg.unmount(dir).catch(() => {});
    void discardOutput(folder);
    throw error;
  }
  return folder;
};

/** Ensure a disk-backed File carries a MIME type when the storage handle omitted one. */
export const withFallbackMimeType = (stored: File, filename: string, fallbackMimeType: string): File =>
  fallbackMimeType && !stored.type
    ? new File([stored], filename, { type: fallbackMimeType, lastModified: stored.lastModified })
    : stored;

/**
 * Wrap bytes read from FFmpeg's MEMFS in a File.
 * File/Blob only accepts views of a plain ArrayBuffer, so shared WASM memory is copied once.
 */
export const fileFromBytes = (bytes: Uint8Array, filename: string, mimeType: string): File => {
  const blobPart = bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : bytes.slice();
  return new File([blobPart], filename, { type: mimeType });
};
