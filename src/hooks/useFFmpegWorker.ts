import { useCallback, useEffect, useRef } from 'react';
import { FFmpeg } from '@ffmpeg/ffmpeg';

/**
 * Owns the page's FFmpeg worker instance. Hooks share this handle so probing, fallback preview
 * generation, and conversion reuse the loaded WASM core and can terminate it cleanly.
 */
export const useFFmpegWorker = () => {
  const ffmpegRef = useRef<FFmpeg | null>(null);

  useEffect(() => {
    ffmpegRef.current = new FFmpeg();
  }, []);

  /** Return the current FFmpeg instance, creating a fresh one after a termination or crash. */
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

  return { ffmpegRef, getFFmpeg, terminateWorker };
};
