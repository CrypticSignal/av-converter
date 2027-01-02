import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { AlertSeverity } from '../components/ui/Alert';
import { ABORT_GRACE_MS, convertFile, OUT_OF_MEMORY_ADVICE, type ConvertedFile } from '../ffmpeg/convertFile';
import type { MultiPassPlan } from '../ffmpeg/createFFmpegArgs';
import { supportsCooperativeAbort } from '../ffmpeg/ffmpegFs';
import { discardOutput } from '../ffmpeg/outputStorage';
import { formatCommand } from '../ffmpeg/parseArgs';
import { extensionOf } from '../utils/filename';
import { logConversion } from '../utils/logVisit';
import type { OperationProgress } from '../utils/progress';
import { markConversionEnded, markConversionStarted, takeUnfinishedConversion } from '../utils/unfinishedConversion';
import { useBatchedLogs } from './useBatchedLogs';

/** Format a single-pass or multi-pass conversion plan as a displayable shell command string. */
export const formatConversionCommand = (ffmpegArgs: string[], multiPass?: MultiPassPlan): string => {
  if (!multiPass) return `ffmpeg ${formatCommand(ffmpegArgs)}`;
  if (multiPass.kind === 'two-pass') {
    return `ffmpeg ${formatCommand(multiPass.pass1Args)} &&\nffmpeg ${formatCommand(multiPass.pass2Args)}`;
  }
  return `# Pass 1 (CRF — kept if within cap):\nffmpeg ${formatCommand(multiPass.crfArgs)}\n# Fallback if over cap (2-Pass ABR):\nffmpeg ${formatCommand(multiPass.pass1Args)} &&\nffmpeg ${formatCommand(multiPass.pass2Args)}`;
};

/**
 * Format a completed FFmpeg command for logging while replacing user filenames with
 * privacy-safe placeholders that keep the input/output extensions (e.g. input.mp4 -> output.mkv).
 */
export const formatLoggedConversionCommand = (
  ffmpegArgs: string[],
  multiPass: MultiPassPlan | undefined,
  inputFilename: string,
  outputFilename: string,
): string => {
  const inputExt = extensionOf(inputFilename);
  const outputExt = extensionOf(outputFilename);
  const inputPlaceholder = inputExt ? `input.${inputExt}` : 'input';
  const outputPlaceholder = outputExt ? `output.${outputExt}` : 'output';
  const redact = (args: string[]) =>
    args.map(arg => (arg === inputFilename ? inputPlaceholder : arg === outputFilename ? outputPlaceholder : arg));

  const redactedMultiPass: MultiPassPlan | undefined = !multiPass
    ? undefined
    : multiPass.kind === 'two-pass'
      ? { ...multiPass, pass1Args: redact(multiPass.pass1Args), pass2Args: redact(multiPass.pass2Args) }
      : {
          ...multiPass,
          crfArgs: redact(multiPass.crfArgs),
          pass1Args: redact(multiPass.pass1Args),
          pass2Args: redact(multiPass.pass2Args),
        };

  return formatConversionCommand(redact(ffmpegArgs), redactedMultiPass);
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
  const { logs, appendLog, flushPendingLogs, clearLogs, dropPendingLogs } = useBatchedLogs();
  const [convertedOutput, setConvertedOutput] = useState<ConvertedFile | null>(null);

  const activeSessionRef = useRef<object | null>(null);
  const isConvertingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const cancelFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // If the user clicked "Use as input" on an OPFS-backed output, its folder is kept here so
  // the output cleanup effect won't delete it while it's still being read as the input.
  const chainedInputFolderRef = useRef<string[] | undefined>(undefined);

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
    dropPendingLogs();
    clearCancelFallbackTimer();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    activeSessionRef.current = null;
    isConvertingRef.current = false;
    terminateWorker();
  }, [clearCancelFallbackTimer, dropPendingLogs, terminateWorker]);

  /**
   * If a previous cooperative cancel hasn't finished unwinding yet, replace its worker synchronously
   * so its fallback kill timer cannot terminate a newly started probe or conversion.
   */
  const flushPendingCancel = useCallback(() => {
    if (cancelFallbackTimerRef.current !== null) teardownConversion();
  }, [teardownConversion]);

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
    flushPendingCancel();

    setAlert(null);
    setRunningCommand(formatConversionCommand(ffmpegArgs, multiPass));
    const currentSession = {};
    activeSessionRef.current = currentSession;
    isConvertingRef.current = true;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    clearLogs();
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
              void logConversion(formatLoggedConversionCommand(ffmpegArgs, multiPass, file.name, outputFilename));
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
  }, [appendLog, clearCancelFallbackTimer, clearLogs, ffmpegRef, flushPendingCancel, flushPendingLogs, getFFmpeg]);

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
    flushPendingCancel,
    startConversion,
    teardownConversion,
    discardChainedInput,
    promoteOutputToInput,
  };
};
