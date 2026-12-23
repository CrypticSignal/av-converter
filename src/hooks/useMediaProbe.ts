import { useCallback, useRef, useState, type RefObject } from 'react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { MediaInfoState } from '../components/converter/MediaInfoPanel';
import type { IdrProbeState } from '../components/converter/MediaEditor';
import { loadFFmpeg } from '../ffmpeg/convertFile';
import { decodeHeifToPng } from '../utils/heif';
import { probeFile, probeKeyframes, type KeyframeProbeResult, type MediaInfo } from '../ffmpeg/probeFile';

interface UseMediaProbeOptions {
  ffmpegRef: RefObject<FFmpeg | null>;
  getFFmpeg: () => FFmpeg;
}

/**
 * Manages ffprobe metadata reading, lazy strict-IDR keyframe probing, and on-demand HEIC decoding,
 * with token-based staleness guards so slow probes from an earlier file never overwrite the current one.
 */
export const useMediaProbe = ({ ffmpegRef, getFFmpeg }: UseMediaProbeOptions) => {
  const [probeState, setProbeState] = useState<MediaInfoState | null>(null);
  const [idrProbeState, setIdrProbeState] = useState<IdrProbeState | null>(null);

  const fileProbeTokenRef = useRef<object | null>(null);
  const idrProbeTokenRef = useRef<object | null>(null);
  const probedDurationRef = useRef<number | undefined>(undefined);

  const resetProbe = useCallback(() => {
    fileProbeTokenRef.current = null;
    idrProbeTokenRef.current = null;
    probedDurationRef.current = undefined;
    setProbeState(null);
    setIdrProbeState(null);
  }, []);

  /** Preload FFmpeg and probe `targetFile`'s duration, container, and streams. */
  const probeMediaFile = useCallback((
    targetFile: File,
    callbacks: { onReady?: (info: MediaInfo) => void; onFailed?: () => void } = {},
  ) => {
    // Start downloading FFmpeg (about 12 MB compressed) while the user picks settings. If it fails,
    // it's tried again when they click Convert.
    const instance = getFFmpeg();
    void loadFFmpeg(instance, () => ffmpegRef.current === instance).catch(() => {});

    // Then read the file's duration and streams with ffprobe. This can't interfere with a
    // conversion: FFmpeg runs one command at a time, and the probe uses its own files.
    const token = {};
    fileProbeTokenRef.current = token;
    const isActive = () => fileProbeTokenRef.current === token && ffmpegRef.current === instance;
    setProbeState({ status: 'loading' });
    probeFile(instance, targetFile, isActive).then(
      info => {
        if (!isActive()) return;
        probedDurationRef.current = info.duration;
        setProbeState({ status: 'ready', info });
        callbacks.onReady?.(info);
      },
      () => {
        if (!isActive()) return;
        setProbeState({ status: 'failed' });
        callbacks.onFailed?.();
      },
    );
  }, [ffmpegRef, getFFmpeg]);

  /** Lazily probe strict IDR frames for lossless video trimming. */
  const probeIdrKeyframes = useCallback((options: {
    file: File;
    codecHint?: string;
    beforeProbe?: () => Promise<void>;
    onReady?: (result: KeyframeProbeResult) => void;
  }) => {
    const token = {};
    idrProbeTokenRef.current = token;
    setIdrProbeState({ status: 'loading', progress: { phase: 'packets' } });
    void (async () => {
      if (options.beforeProbe) await options.beforeProbe();
      if (idrProbeTokenRef.current !== token) return;
      const instance = getFFmpeg();
      const isActive = () => idrProbeTokenRef.current === token && ffmpegRef.current === instance;
      probeKeyframes(instance, options.file, options.codecHint, isActive, progress => {
        if (isActive()) setIdrProbeState({ status: 'loading', progress });
      }).then(
        result => {
          if (!isActive()) return;
          setIdrProbeState({ status: 'ready', result });
          options.onReady?.(result);
        },
        () => {
          if (isActive()) setIdrProbeState({ status: 'failed' });
        },
      );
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
    probeMediaFile,
    probeIdrKeyframes,
    decodeHeifImage,
  };
};
