import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { MediaInfoState } from '../components/converter/MediaInfoPanel';
import type { IdrProbeState } from '../components/converter/MediaEditor';
import { ABORT_GRACE_MS, loadFFmpeg } from '../ffmpeg/convertFile';
import { supportsCooperativeAbort } from '../ffmpeg/ffmpegFs';
import { decodeHeifToPng } from '../utils/heif';
import { probeFile, probeKeyframes, type KeyframeProbeResult, type MediaInfo } from '../ffmpeg/probeFile';

interface UseMediaProbeOptions {
  ffmpegRef: RefObject<FFmpeg | null>;
  getFFmpeg: () => FFmpeg;
  terminateWorker?: () => void;
}

/**
 * Manages ffprobe metadata reading, lazy strict-IDR keyframe probing, and on-demand HEIC decoding,
 * with token-based staleness guards so slow probes from an earlier file never overwrite the current one.
 */
export const useMediaProbe = ({ ffmpegRef, getFFmpeg, terminateWorker }: UseMediaProbeOptions) => {
  const [probeState, setProbeState] = useState<MediaInfoState | null>(null);
  const [idrProbeState, setIdrProbeState] = useState<IdrProbeState | null>(null);

  const fileProbeTokenRef = useRef<object | null>(null);
  const idrProbeTokenRef = useRef<object | null>(null);
  const idrAbortControllerRef = useRef<AbortController | null>(null);
  const idrProbeJobRef = useRef<Promise<void> | null>(null);
  const idrJobInstanceRef = useRef<FFmpeg | null>(null);
  const probedDurationRef = useRef<number | undefined>(undefined);

  // Invalidate any in-flight probes on unmount so late rejections never touch unmounted state.
  useEffect(() => () => {
    fileProbeTokenRef.current = null;
    idrProbeTokenRef.current = null;
    idrAbortControllerRef.current?.abort();
    idrAbortControllerRef.current = null;
    idrProbeJobRef.current = null;
    idrJobInstanceRef.current = null;
  }, []);

  /**
   * Cancel any in-flight IDR probe and wait for it to unwind cooperatively (falling back to
   * terminating the worker if it doesn't stop promptly or SharedArrayBuffer is unavailable).
   */
  const abortIdrProbe = useCallback(async () => {
    idrProbeTokenRef.current = null;
    const controller = idrAbortControllerRef.current;
    const pendingJob = idrProbeJobRef.current;
    const jobInstance = idrJobInstanceRef.current;
    idrAbortControllerRef.current = null;
    idrProbeJobRef.current = null;
    idrJobInstanceRef.current = null;
    setIdrProbeState(previous => (previous?.status === 'loading' ? null : previous));
    if (!controller && !pendingJob) return;

    const terminateIfSameWorker = () => {
      if (!jobInstance || ffmpegRef.current === jobInstance) terminateWorker?.();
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
  }, [ffmpegRef, terminateWorker]);

  /**
   * Reset all probe state for a new/cleared file. Returns a promise when an in-flight IDR probe
   * needs to finish unwinding (or terminate its worker) before the next probe uses the worker.
   */
  const resetProbe = useCallback((): Promise<void> | undefined => {
    fileProbeTokenRef.current = null;
    probedDurationRef.current = undefined;
    setProbeState(null);
    const hasPendingIdr = idrAbortControllerRef.current !== null || idrProbeJobRef.current !== null;
    const pendingAbort = hasPendingIdr ? abortIdrProbe() : undefined;
    idrProbeTokenRef.current = null;
    setIdrProbeState(null);
    return pendingAbort;
  }, [abortIdrProbe]);

  /** Cancel a queued or in-flight IDR probe (e.g. unchecked while waiting, or switching modes). */
  const cancelIdrProbe = useCallback(() => {
    idrProbeTokenRef.current = null;
    idrAbortControllerRef.current?.abort();
    idrAbortControllerRef.current = null;
    setIdrProbeState(previous => (previous?.status === 'loading' ? null : previous));
  }, []);

  /** Whether an IDR probe is currently running in the worker. */
  const hasPendingIdrProbe = useCallback(
    () => idrProbeJobRef.current !== null,
    [],
  );

  /** Wait for any actively running IDR probe to finish before starting another FFmpeg command. */
  const waitForIdrProbe = useCallback(async () => {
    const activeJob = idrProbeJobRef.current;
    if (activeJob) await activeJob;
  }, []);

  /** Preload FFmpeg and probe `targetFile`'s duration, container, and streams. */
  const probeMediaFile = useCallback((
    targetFile: File,
    callbacks: {
      beforeStart?: () => Promise<void>;
      onReady?: (info: MediaInfo) => void;
      onFailed?: () => void;
    } = {},
  ) => {
    const token = {};
    fileProbeTokenRef.current = token;
    setProbeState({ status: 'loading' });

    void (async () => {
      if (callbacks.beforeStart) {
        await callbacks.beforeStart();
        if (fileProbeTokenRef.current !== token) return;
      }
      // Start downloading FFmpeg (about 12 MB compressed) while the user picks settings. If it fails,
      // it's tried again when they click Convert.
      const instance = getFFmpeg();
      void loadFFmpeg(instance, () => ffmpegRef.current === instance).catch(() => {});

      // Then read the file's duration and streams with ffprobe. This can't interfere with a
      // conversion: FFmpeg runs one command at a time, and the probe uses its own files.
      const isActive = () => fileProbeTokenRef.current === token && ffmpegRef.current === instance;
      try {
        const info = await probeFile(instance, targetFile, isActive);
        if (!isActive()) return;
        probedDurationRef.current = info.duration;
        setProbeState({ status: 'ready', info });
        callbacks.onReady?.(info);
      } catch {
        // Only ignore if this probe was superseded by another file selection, reset, or unmount.
        // If the worker was terminated externally while this file is still selected, transition
        // to 'failed' so the loading indicator never spins indefinitely.
        if (fileProbeTokenRef.current !== token) return;
        setProbeState({ status: 'failed' });
        callbacks.onFailed?.();
      }
    })();
  }, [ffmpegRef, getFFmpeg]);

  /** Lazily probe strict IDR frames for lossless video trimming, queuing after any active preview. */
  const probeIdrKeyframes = useCallback((options: {
    file: File;
    codecHint?: string;
    waitForPreview?: () => Promise<void>;
    onReady?: (result: KeyframeProbeResult) => void;
  }) => {
    idrAbortControllerRef.current?.abort();
    const token = {};
    idrProbeTokenRef.current = token;
    const controller = new AbortController();
    idrAbortControllerRef.current = controller;
    const waitingForPreview = Boolean(options.waitForPreview);
    setIdrProbeState(
      waitingForPreview
        ? { status: 'loading', waitingForPreview: true }
        : { status: 'loading', progress: { phase: 'packets' } },
    );
    void (async () => {
      if (options.waitForPreview) {
        await options.waitForPreview();
        if (idrProbeTokenRef.current !== token || controller.signal.aborted) return;
        setIdrProbeState({ status: 'loading', progress: { phase: 'packets' } });
      }
      const instance = getFFmpeg();
      idrJobInstanceRef.current = instance;
      const isActive = () => idrProbeTokenRef.current === token && ffmpegRef.current === instance;
      const run = probeKeyframes(
        instance,
        options.file,
        options.codecHint,
        isActive,
        progress => {
          if (isActive()) setIdrProbeState({ status: 'loading', progress });
        },
        controller.signal,
      ).then(
        result => {
          if (!isActive()) return;
          setIdrProbeState({ status: 'ready', result });
          options.onReady?.(result);
        },
        () => {
          if (idrProbeTokenRef.current === token) setIdrProbeState({ status: 'failed' });
        },
      ).finally(() => {
        if (idrAbortControllerRef.current === controller) idrAbortControllerRef.current = null;
        if (idrProbeJobRef.current === run) idrProbeJobRef.current = null;
        if (idrJobInstanceRef.current === instance) idrJobInstanceRef.current = null;
      });
      idrProbeJobRef.current = run;
    })();
  }, [ffmpegRef, getFFmpeg]);

  /** Decode a HEIC/HEIF file to PNG while guarding against a newer file selection superseding it. */
  const decodeHeifImage = useCallback((
    heifFile: File,
    callbacks: { onDecoded: (file: File) => void; onError: (error: unknown) => void },
  ) => {
    const token = {};
    fileProbeTokenRef.current = token;
    void decodeHeifToPng(heifFile).then(
      decoded => { if (fileProbeTokenRef.current === token) callbacks.onDecoded(decoded); },
      error => { if (fileProbeTokenRef.current === token) callbacks.onError(error); },
    );
  }, []);

  const mediaInfo = probeState?.status === 'ready' ? probeState.info : undefined;

  return {
    probeState,
    mediaInfo,
    idrProbeState,
    probedDurationRef,
    resetProbe,
    cancelIdrProbe,
    abortIdrProbe,
    hasPendingIdrProbe,
    waitForIdrProbe,
    probeMediaFile,
    probeIdrKeyframes,
    decodeHeifImage,
  };
};
