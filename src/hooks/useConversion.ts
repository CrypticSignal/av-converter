import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { AlertSeverity } from '../components/ui/Alert';
import { ABORT_GRACE_MS, convertFile, OUT_OF_MEMORY_ADVICE, type ConvertedFile } from '../ffmpeg/convertFile';
import type { MultiPassPlan } from '../ffmpeg/createFFmpegArgs';
import { supportsCooperativeAbort } from '../ffmpeg/ffmpegFs';
import { discardOutput } from '../ffmpeg/outputStorage';
import { formatCommand } from '../ffmpeg/parseArgs';
import type { OperationProgress } from '../utils/progress';
import { markConversionEnded, markConversionStarted, takeUnfinishedConversion } from '../utils/unfinishedConversion';

/** Format a single-pass or multi-pass conversion plan as a displayable shell command string. */
export const formatConversionCommand = (ffmpegArgs: string[], multiPass?: MultiPassPlan): string => {
  if (!multiPass) return `ffmpeg ${formatCommand(ffmpegArgs)}`;
  if (multiPass.kind === 'two-pass') {
    return `ffmpeg ${formatCommand(multiPass.pass1Args)} &&\nffmpeg ${formatCommand(multiPass.pass2Args)}`;
  }
  return `# Pass 1 (CRF — kept if within cap):\nffmpeg ${formatCommand(multiPass.crfArgs)}\n# Fallback if over cap (2-Pass ABR):\nffmpeg ${formatCommand(multiPass.pass1Args)} &&\nffmpeg ${formatCommand(multiPass.pass2Args)}`;
};

/**
 * The input filename of a conversion the tab crashed during (almost always from running out
 * of memory), read once when the page loads. Leaving the page normally clears the mark; see
 * unfinishedConversion.ts. Cleared here once the converter has shown it.
 */
let crashedDuringFilename = takeUnfinishedConversion();

interface UseConversionOptions {
  ffmpegRef: RefObject<FFmpeg | null>;
  getFFmpeg: () => FFmpeg;
  terminateWorker: () => void;
}

export interface RunConversionOptions {
  file: File;
  ffmpegArgs: string[];
  multiPass?: MultiPassPlan;
  outputFilename: string;
  knownTimeline: boolean;
  outputDuration?: number;
  beforeStart?: () => Promise<void>;
}

/**
 * Manages the conversion lifecycle: running FFmpeg, cooperative AbortSignal cancellation with
 * fallback termination, OPFS output/chained-input folder ownership, progress, logs, and crash recovery.
 */
export const useConversion = ({ ffmpegRef, getFFmpeg, terminateWorker }: UseConversionOptions) => {
  const [alert, setAlert] = useState<{ severity: AlertSeverity; message: string } | null>(() => crashedDuringFilename
    ? {
        severity: 'error',
        message: `The conversion of ${crashedDuringFilename} stopped because the browser ran out of memory. ${OUT_OF_MEMORY_ADVICE}`,
      }
    : null);
  const [runningCommand, setRunningCommand] = useState('');
  const [isConverting, setIsConverting] = useState(false);
  const [progress, setProgress] = useState<OperationProgress>({ stage: 'Ready' });
  const [logs, setLogs] = useState('');
  const [convertedOutput, setConvertedOutput] = useState<ConvertedFile | null>(null);

  const activeSessionRef = useRef<object | null>(null);
  const isConvertingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const cancelFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // If the user clicked "Use as input" on an OPFS-backed output, its folder is kept here so
  // the output cleanup effect won't delete it while it's still being read as the input.
  const chainedInputFolderRef = useRef<string[] | undefined>(undefined);

  const pendingLogsRef = useRef('');
  const logFlushFrameRef = useRef<number | null>(null);

  const cancelScheduledLogFlush = useCallback(() => {
    if (logFlushFrameRef.current !== null) {
      cancelAnimationFrame(logFlushFrameRef.current);
      logFlushFrameRef.current = null;
    }
  }, []);

  const flushPendingLogs = useCallback(() => {
    cancelScheduledLogFlush();
    const buffered = pendingLogsRef.current;
    if (!buffered) return;
    pendingLogsRef.current = '';
    setLogs(previous => (previous + buffered).slice(-100_000));
  }, [cancelScheduledLogFlush]);

  // Batch incoming FFmpeg log lines per animation frame so verbose encodes don't re-render on every line.
  const appendLog = useCallback((message: string) => {
    pendingLogsRef.current += `${message}\n`;
    if (pendingLogsRef.current.length > 100_000) {
      pendingLogsRef.current = pendingLogsRef.current.slice(-100_000);
    }
    if (logFlushFrameRef.current === null) {
      logFlushFrameRef.current = requestAnimationFrame(() => {
        logFlushFrameRef.current = null;
        const buffered = pendingLogsRef.current;
        if (!buffered) return;
        pendingLogsRef.current = '';
        setLogs(previous => (previous + buffered).slice(-100_000));
      });
    }
  }, []);

  // Release any scheduled log flush on unmount.
  useEffect(() => () => cancelScheduledLogFlush(), [cancelScheduledLogFlush]);

  // Release the output's object URL and OPFS folder (unless promoted to input) when replaced or unmounted.
  useEffect(() => () => {
    if (!convertedOutput) return;
    URL.revokeObjectURL(convertedOutput.url);
    if (convertedOutput.storageFolder && convertedOutput.storageFolder !== chainedInputFolderRef.current) {
      void discardOutput(convertedOutput.storageFolder);
    }
  }, [convertedOutput]);

  // Release any OPFS folder still backing a chained input when the page unmounts.
  useEffect(() => () => {
    if (chainedInputFolderRef.current) {
      void discardOutput(chainedInputFolderRef.current);
      chainedInputFolderRef.current = undefined;
    }
  }, []);

  // The crash has been reported, so coming back to this page later doesn't report it again.
  // Then clear the mark whenever the visitor leaves the page normally.
  useEffect(() => {
    crashedDuringFilename = null;
    window.addEventListener('pagehide', markConversionEnded);
    return () => window.removeEventListener('pagehide', markConversionEnded);
  }, []);

  // Warn before accidentally closing or refreshing the tab while a conversion is running.
  useEffect(() => {
    if (!isConverting) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isConverting]);

  const clearCancelFallbackTimer = useCallback(() => {
    if (cancelFallbackTimerRef.current !== null) {
      clearTimeout(cancelFallbackTimerRef.current);
      cancelFallbackTimerRef.current = null;
    }
  }, []);

  /** Abort and terminate the FFmpeg worker immediately (used on unmount, non-isolated cancel, or abort timeout). */
  const teardownConversion = useCallback(() => {
    cancelScheduledLogFlush();
    pendingLogsRef.current = '';
    clearCancelFallbackTimer();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    activeSessionRef.current = null;
    isConvertingRef.current = false;
    terminateWorker();
  }, [cancelScheduledLogFlush, clearCancelFallbackTimer, terminateWorker]);

  /** Release any OPFS folder owned by a previously chained input when the user picks a new file. */
  const discardChainedInput = useCallback(() => {
    if (chainedInputFolderRef.current) {
      void discardOutput(chainedInputFolderRef.current);
      chainedInputFolderRef.current = undefined;
    }
  }, []);

  /** Transfer OPFS ownership of `converted` into the input slot so it stays alive while chained. */
  const promoteOutputToInput = useCallback((converted: ConvertedFile): boolean => {
    if (activeSessionRef.current) return false;
    const previousInputFolder = chainedInputFolderRef.current;
    chainedInputFolderRef.current = converted.storageFolder;
    if (previousInputFolder && previousInputFolder !== converted.storageFolder) {
      void discardOutput(previousInputFolder);
    }
    setConvertedOutput(null);
    return true;
  }, []);

  /**
   * Cancel the running conversion cooperatively via AbortSignal when cross-origin isolated so
   * the loaded WASM core stays warm for the next conversion, falling back to terminating the
   * worker if it doesn't unwind within ABORT_GRACE_MS (or when SharedArrayBuffer is unavailable).
   */
  const cancelConversion = useCallback(() => {
    flushPendingLogs();
    activeSessionRef.current = null;
    isConvertingRef.current = false;
    const controller = abortControllerRef.current;
    if (controller && supportsCooperativeAbort()) {
      controller.abort();
      clearCancelFallbackTimer();
      cancelFallbackTimerRef.current = setTimeout(() => {
        cancelFallbackTimerRef.current = null;
        teardownConversion();
      }, ABORT_GRACE_MS);
    } else {
      teardownConversion();
    }
    markConversionEnded();
    setIsConverting(false);
    setAlert({ severity: 'info', message: 'Conversion cancelled.' });
    setProgress({ stage: 'Cancelled' });
  }, [clearCancelFallbackTimer, flushPendingLogs, teardownConversion]);

  const startConversion = useCallback(({
    file,
    ffmpegArgs,
    multiPass,
    outputFilename,
    knownTimeline,
    outputDuration,
    beforeStart,
  }: RunConversionOptions) => {
    if (activeSessionRef.current) return;

    // If a previous cooperative cancel hasn't finished unwinding yet, replace the worker cleanly.
    if (cancelFallbackTimerRef.current !== null) teardownConversion();

    setAlert(null);
    setRunningCommand(formatConversionCommand(ffmpegArgs, multiPass));
    const currentSession = {};
    activeSessionRef.current = currentSession;
    isConvertingRef.current = true;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    cancelScheduledLogFlush();
    pendingLogsRef.current = '';
    setLogs('');
    setConvertedOutput(null);
    setIsConverting(true);
    markConversionStarted(file.name);

    void (async () => {
      let ffmpeg: FFmpeg | undefined;
      const isActive = () =>
        activeSessionRef.current === currentSession && (!ffmpeg || ffmpegRef.current === ffmpeg);
      try {
        if (beforeStart) {
          await beforeStart();
          if (activeSessionRef.current !== currentSession) return;
        }
        ffmpeg = getFFmpeg();
        await convertFile(ffmpeg, {
          file,
          ffmpegArgs,
          multiPass,
          outputFilename,
          knownTimeline,
          outputDuration,
          signal: controller.signal,
          isActive,
          onAlert: (severity, message) => setAlert({ severity, message }),
          onStatus: setProgress,
          // Keep only the last 100,000 characters of the log, batched per frame so a long
          // conversion can't use up memory or thrash React renders.
          onLog: appendLog,
          onOutput: converted => {
            if (isActive()) {
              setConvertedOutput(converted);
            } else {
              URL.revokeObjectURL(converted.url);
              if (converted.storageFolder) void discardOutput(converted.storageFolder);
            }
          },
        });
      } finally {
        flushPendingLogs();
        // Cooperative cancel finished unwinding cleanly: keep the worker warm and cancel the kill timer.
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          clearCancelFallbackTimer();
        }
        if (isActive()) {
          markConversionEnded();
          activeSessionRef.current = null;
          isConvertingRef.current = false;
          setIsConverting(false);
          // If FFmpeg stopped responding, convertFile stopped its worker: start a fresh one next time.
          if (ffmpeg && !ffmpeg.loaded) ffmpegRef.current = null;
        }
      }
    })();
  }, [appendLog, cancelScheduledLogFlush, clearCancelFallbackTimer, ffmpegRef, flushPendingLogs, getFFmpeg, teardownConversion]);

  return {
    alert,
    setAlert,
    runningCommand,
    setRunningCommand,
    isConverting,
    isConvertingRef,
    progress,
    logs,
    convertedOutput,
    clearConvertedOutput: () => setConvertedOutput(null),
    cancelConversion,
    startConversion,
    teardownConversion,
    discardChainedInput,
    promoteOutputToInput,
  };
};
