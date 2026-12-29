import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { FallbackVideoPreviewState } from '../components/converter/VideoPreviewFallback';
import type { MediaInfoState } from '../components/converter/MediaInfoPanel';
import { ABORT_GRACE_MS } from '../ffmpeg/convertFile';
import { supportsCooperativeAbort } from '../ffmpeg/ffmpegFs';
import { isImageFile, isVideoFile } from '../utils/fileType';
import { discardOutput } from '../ffmpeg/outputStorage';
import type { MediaInfo } from '../ffmpeg/probeFile';
import {
  canRemuxForPreview,
  generateVideoPreview,
  shouldAutoGeneratePreview,
  type PreviewMode,
} from '../ffmpeg/videoPreview';

interface UseFallbackVideoPreviewOptions {
  ffmpegRef: RefObject<FFmpeg | null>;
  getFFmpeg: () => FFmpeg;
  terminateWorker: () => void;
  isConvertingRef: RefObject<boolean>;
  isManualModeRef: RefObject<boolean>;
  isEditorVisibleRef: RefObject<boolean>;
  waitForIdrProbe?: () => Promise<void>;
}

/**
 * Manages fallback browser-playable MP4 preview generation for video formats the browser's
 * native <video> element cannot decode (e.g. WMV, MKV), including OPFS cleanup and cooperative abort.
 */
export const useFallbackVideoPreview = ({
  ffmpegRef,
  getFFmpeg,
  terminateWorker,
  isConvertingRef,
  isManualModeRef,
  isEditorVisibleRef,
  waitForIdrProbe,
}: UseFallbackVideoPreviewOptions) => {
  const [fallbackPreview, setFallbackPreview] = useState<FallbackVideoPreviewState | null>(null);
  const [previewAsset, setPreviewAsset] = useState<{
    url: string;
    mode: PreviewMode;
    storageFolder?: string[];
  } | null>(null);

  const nativeVideoFailedRef = useRef(false);
  const activePreviewTokenRef = useRef<object | null>(null);
  const previewAbortControllerRef = useRef<AbortController | null>(null);
  const previewJobRef = useRef<Promise<void> | null>(null);
  const previewJobInstanceRef = useRef<FFmpeg | null>(null);

  // Release any generated preview URL and OPFS folder when replaced or unmounted.
  useEffect(() => () => {
    if (!previewAsset) return;
    URL.revokeObjectURL(previewAsset.url);
    if (previewAsset.storageFolder) void discardOutput(previewAsset.storageFolder);
  }, [previewAsset]);

  /**
   * Cancel any in-progress fallback preview generation. Uses cooperative AbortSignal when
   * cross-origin isolated so the WASM core stays warm; terminates the worker if it doesn't
   * unwind promptly or when SharedArrayBuffer is unavailable.
   */
  const abortPreview = useCallback(async (nextState: FallbackVideoPreviewState | null = null) => {
    activePreviewTokenRef.current = null;
    const controller = previewAbortControllerRef.current;
    const pendingJob = previewJobRef.current;
    const jobInstance = previewJobInstanceRef.current;
    previewAbortControllerRef.current = null;
    previewJobRef.current = null;
    previewJobInstanceRef.current = null;
    setFallbackPreview(nextState);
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
  }, [ffmpegRef, terminateWorker]);

  /** Immediately clear preview tracking during a full worker teardown. */
  const teardownPreview = useCallback(() => {
    activePreviewTokenRef.current = null;
    previewAbortControllerRef.current?.abort();
    previewAbortControllerRef.current = null;
    previewJobRef.current = null;
    previewJobInstanceRef.current = null;
  }, []);

  /** Generate a browser-playable MP4 preview (with audio) for a video the browser can't decode natively. */
  const startFallbackPreview = useCallback((
    targetFile: File,
    info: MediaInfo | undefined,
    { forceTranscode = false }: { forceTranscode?: boolean } = {},
  ) => {
    if (isConvertingRef.current) return;
    const token = {};
    activePreviewTokenRef.current = token;
    const controller = new AbortController();
    previewAbortControllerRef.current = controller;
    const videoCodec = info?.streams.find(stream => stream.type === 'video')?.codec;
    const initialMode: PreviewMode = !forceTranscode && canRemuxForPreview(videoCodec) ? 'remux' : 'transcode';
    setPreviewAsset(null);
    setFallbackPreview({ status: 'generating', mode: initialMode });

    const run = (async () => {
      if (waitForIdrProbe) {
        await waitForIdrProbe();
        if (activePreviewTokenRef.current !== token || controller.signal.aborted || isConvertingRef.current) return;
      }
      const instance = getFFmpeg();
      previewJobInstanceRef.current = instance;
      const isActive = () =>
        activePreviewTokenRef.current === token && ffmpegRef.current === instance && !isConvertingRef.current;
      try {
        const generated = await generateVideoPreview(instance, {
          file: targetFile,
          duration: info?.duration,
          videoCodec,
          forceTranscode,
          signal: controller.signal,
          isActive,
          onProgress: ({ mode, percent }) => {
            if (!isActive()) return;
            setFallbackPreview(previous =>
              previous?.status === 'generating' && previous.mode === mode && previous.percent === percent
                ? previous
                : { status: 'generating', mode, percent },
            );
          },
        });
        if (!isActive()) {
          URL.revokeObjectURL(generated.url);
          if (generated.storageFolder) void discardOutput(generated.storageFolder);
          return;
        }
        setPreviewAsset({ url: generated.url, mode: generated.mode, storageFolder: generated.storageFolder });
        setFallbackPreview({ status: 'ready', url: generated.url, mode: generated.mode });
      } catch {
        if (!isActive()) return;
        if (!instance.loaded) ffmpegRef.current = null;
        setFallbackPreview({ status: 'failed' });
      }
    })().finally(() => {
      if (activePreviewTokenRef.current === token) {
        previewAbortControllerRef.current = null;
        previewJobRef.current = null;
        previewJobInstanceRef.current = null;
      }
    });
    previewJobRef.current = run;
  }, [ffmpegRef, getFFmpeg, isConvertingRef, waitForIdrProbe]);

  /** Auto-start fallback preview generation for short/remuxable videos, or prompt for very long ones. */
  const maybeStartFallbackPreview = useCallback((targetFile: File, info: MediaInfo | undefined) => {
    if (isConvertingRef.current || isManualModeRef.current || !isEditorVisibleRef.current) return;
    if (shouldAutoGeneratePreview(targetFile, info)) {
      startFallbackPreview(targetFile, info);
    } else {
      setFallbackPreview({ status: 'prompt' });
    }
  }, [isConvertingRef, isManualModeRef, isEditorVisibleRef, startFallbackPreview]);

  /**
   * Reset preview state for a new/cleared file. Returns a promise when an in-flight preview needs
   * to finish unwinding (or terminate its worker) before the next FFmpeg command uses the worker.
   */
  const resetPreview = useCallback((): Promise<void> | undefined => {
    nativeVideoFailedRef.current = false;
    setPreviewAsset(null);
    const hasPendingJob = previewAbortControllerRef.current !== null || previewJobRef.current !== null;
    if (hasPendingJob) return abortPreview(null);
    activePreviewTokenRef.current = null;
    setFallbackPreview(null);
    return undefined;
  }, [abortPreview]);

  const isPreviewRunning = useCallback(
    () => previewJobRef.current !== null,
    [],
  );

  /** Wait for any in-progress fallback preview job to finish (or be cancelled by the user). */
  const waitForPreview = useCallback(async () => {
    const pendingJob = previewJobRef.current;
    if (pendingJob) await pendingJob;
  }, []);

  const hasPendingPreview = useCallback(
    () => previewJobRef.current !== null || fallbackPreview?.status === 'preparing',
    [fallbackPreview?.status],
  );

  /** Abort an in-flight fallback preview when the editor section is collapsed (keeping cached ready previews). */
  const abortPendingPreview = useCallback(() => {
    if (previewJobRef.current !== null || fallbackPreview?.status === 'preparing') {
      void abortPreview(null);
    } else if (fallbackPreview?.status === 'cancelled' || fallbackPreview?.status === 'failed') {
      setFallbackPreview(null);
    }
  }, [abortPreview, fallbackPreview?.status]);

  /** Called when the browser's native <video> element cannot decode the selected file (e.g. WMV). */
  const handleNativePreviewError = useCallback((
    file: File | undefined,
    probeState: MediaInfoState | null,
    mediaInfo: MediaInfo | undefined,
  ) => {
    if (!file || isImageFile(file)) return;
    nativeVideoFailedRef.current = true;
    if (fallbackPreview !== null) return;
    if (!probeState || probeState.status === 'loading') {
      setFallbackPreview({ status: 'preparing' });
      return;
    }
    maybeStartFallbackPreview(file, mediaInfo);
  }, [maybeStartFallbackPreview, fallbackPreview]);

  /** If a fast-remuxed MP4 preview wasn't playable either (e.g. 10-bit H.264), retry with full transcode. */
  const handleFallbackPreviewError = useCallback((file: File | undefined, mediaInfo: MediaInfo | undefined) => {
    if (file && fallbackPreview?.status === 'ready' && fallbackPreview.mode === 'remux') {
      startFallbackPreview(file, mediaInfo, { forceTranscode: true });
      return;
    }
    setPreviewAsset(null);
    setFallbackPreview({ status: 'failed' });
  }, [startFallbackPreview, fallbackPreview]);

  /** Follow up once ffprobe succeeds if native playback already failed while waiting on metadata. */
  const handleFileProbeSucceeded = useCallback((targetFile: File, info: MediaInfo) => {
    if (!nativeVideoFailedRef.current) return;
    if (info.streams.some(stream => stream.type === 'video')) {
      maybeStartFallbackPreview(targetFile, info);
    } else {
      setFallbackPreview(null);
    }
  }, [maybeStartFallbackPreview]);

  /** Follow up once ffprobe fails if native playback already failed for a video file. */
  const handleFileProbeFailed = useCallback((targetFile: File) => {
    if (nativeVideoFailedRef.current && isVideoFile(targetFile)) {
      maybeStartFallbackPreview(targetFile, undefined);
    }
  }, [maybeStartFallbackPreview]);

  return {
    fallbackPreview,
    isPreviewRunning,
    waitForPreview,
    hasPendingPreview,
    startFallbackPreview,
    abortPreview,
    abortPendingPreview,
    resetPreview,
    teardownPreview,
    handleNativePreviewError,
    handleFallbackPreviewError,
    handleFileProbeSucceeded,
    handleFileProbeFailed,
  };
};
