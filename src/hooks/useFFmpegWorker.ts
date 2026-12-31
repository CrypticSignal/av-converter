import { useCallback, useRef } from 'react';
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { ABORT_GRACE_MS } from '../ffmpeg/convertFile';
import { supportsCooperativeAbort } from '../ffmpeg/ffmpegFs';

export type AbortFFmpegJob = (
  controller: AbortController | null,
  pendingJob: Promise<void> | null,
  jobInstance: FFmpeg | null,
) => Promise<void>;

/**
 * Owns the page's FFmpeg worker instance. Hooks share this handle so probing, fallback preview
 * generation, and conversion reuse the loaded WASM core and can abort or terminate it cleanly.
 */
export const useFFmpegWorker = () => {
  const ffmpegRef = useRef<FFmpeg | null>(null);

  /** Return the current FFmpeg instance, creating a fresh one on first use or after a termination/crash. */
  const getFFmpeg = useCallback((): FFmpeg => {
    const instance = ffmpegRef.current ?? new FFmpeg();
    ffmpegRef.current = instance;
    return instance;
  }, []);

  /** Terminate the current FFmpeg worker without touching caller session state. */
  const terminateWorker = useCallback(() => {
    const currentInstance = ffmpegRef.current;
    ffmpegRef.current = null;
    currentInstance?.terminate();
  }, []);

  /**
   * Cancel an in-flight background worker job cooperatively via AbortSignal when cross-origin
   * isolated so the loaded WASM core stays warm; terminates the worker if it does not unwind
   * within ABORT_GRACE_MS or when SharedArrayBuffer is unavailable.
   */
  const abortJob: AbortFFmpegJob = useCallback(async (controller, pendingJob, jobInstance) => {
    if (!controller && !pendingJob) return;

    const terminateIfSameWorker = () => {
      if (!jobInstance || ffmpegRef.current === jobInstance) terminateWorker();
    };

    if (controller && supportsCooperativeAbort()) {
      controller.abort();
      if (pendingJob) {
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          pendingJob,
          new Promise<void>(resolve => {
            timer = setTimeout(() => { timedOut = true; resolve(); }, ABORT_GRACE_MS);
          }),
        ]);
        clearTimeout(timer);
        if (timedOut) terminateIfSameWorker();
      }
    } else if (pendingJob) {
      terminateIfSameWorker();
    }
  }, [terminateWorker]);

  return { ffmpegRef, getFFmpeg, terminateWorker, abortJob };
};
