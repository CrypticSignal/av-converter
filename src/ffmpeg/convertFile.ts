import type { FFmpeg } from '@ffmpeg/ffmpeg';
// All three cores are bundled by Vite as content-hashed same-origin assets so browsers can
// stream-compile them and cache the compiled WebAssembly code across visits. They're built
// from ffmpeg.wasm's source (see vendor/ffmpeg-core/README.md) with AV1 encoders added.
import singleThreadCoreURL from '../../vendor/ffmpeg-core/st/ffmpeg-core.js?url';
import singleThreadWasmURL from '../../vendor/ffmpeg-core/st/ffmpeg-core.wasm?url';
import jspiCoreURL from '../../vendor/ffmpeg-core/jspi/ffmpeg-core-jspi.js?url';
import jspiWasmURL from '../../vendor/ffmpeg-core/jspi/ffmpeg-core-jspi.wasm?url';
import multiThreadCoreURL from '../../vendor/ffmpeg-core/mt/ffmpeg-core.js?url';
import multiThreadWasmURL from '../../vendor/ffmpeg-core/mt/ffmpeg-core.wasm?url';
// Our own copy of ffmpeg.wasm's worker, which can also keep a file on disk (see ffmpegWorker.ts).
import ffmpegWorkerURL from './ffmpegWorker?worker&url';
import type { AlertSeverity } from '../components/ui/Alert';
import { formatBytes, nonnegative, OperationProgress } from '../utils/progress';
import { downloadFile } from '../utils/downloadFile';
import type { MultiPassPlan } from './createFFmpegArgs';
import {
  fileFromBytes,
  mountDiskOutput,
  mountInputFile,
  parseFFmpegDuration,
  withFallbackMimeType,
} from './ffmpegFs';
import { mimeTypeFor } from '../utils/mimeType';
import { discardOutput, storedOutput } from './outputStorage';

type CoreKind = 'mt' | 'jspi' | 'st';

const loads = new WeakMap<FFmpeg, Promise<void>>();
/** Instances whose load has succeeded (their promise in `loads` has resolved). */
const finishedLoads = new WeakSet<FFmpeg>();
const INPUT_DIR = '/input';
/**
 * The folder FFmpeg writes the converted file to when it's kept on disk, in the browser's
 * private storage, rather than in FFmpeg's memory (see diskFileSystem.ts and outputStorage.ts).
 */
const OUTPUT_DIR = '/output';
const ERROR_PATTERN = /error|invalid|unsupported|unknown|not found|no such|could not|unable|cannot|failed/i;
// How browsers and FFmpeg's WebAssembly runtime report running out of memory.
const OUT_OF_MEMORY = /out of memory|allocation failed|Cannot enlarge memory|Aborted\(OOM\)|Invalid typed array length|Array buffer allocation/i;
// How FFmpeg reports that a write failed for lack of space: the site's storage allowance ran out
// while the converted file was being written to disk (see diskFileSystem.ts).
const STORAGE_FULL = /No space left on device/i;
// Errors caused by network / asset fetch failures rather than a core failing to initialize.
const FETCH_FAILURE = /failed to fetch|networkerror|load failed|dynamically imported module|http error|404|502|503/i;
/**
 * What to try after running out of memory. The converted file is only held in memory where the
 * browser can't keep it on disk (see outputStorage.ts), but FFmpeg itself can also run out.
 */
export const OUT_OF_MEMORY_ADVICE = 'Try converting a shorter part of the file (e.g. in manual mode, -t 600 converts the first 10 minutes), or closing other tabs.';

/**
 * How long to wait for cooperative AbortSignal cancellation before falling back to terminating
 * the worker. Cooperative abort keeps the ~30-39 MB core loaded for the next conversion.
 */
export const ABORT_GRACE_MS = 2_000;

/**
 * Wait for an answer from FFmpeg's worker, but give up after a while. When the worker runs
 * out of memory it dies without a word, and ffmpeg.wasm would then wait forever. Stopping the
 * worker makes any other waiting request fail straight away, so clean-up can't hang either.
 * Copying even several GB normally takes seconds, so two minutes is generous.
 */
const WORKER_TIMEOUT_MS = 120_000;
const withTimeout = async <T>(ffmpeg: FFmpeg, request: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('FFmpeg stopped responding, most likely because it ran out of memory.'));
      ffmpeg.terminate();
    }, WORKER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** Set once the multi-threaded core fails to load. From then on, this page skips it. */
let threadsFailed = false;
/** Set once the JSPI single-threaded core fails to load. From then on, this page falls back to Asyncify ST. */
let jspiFailed = false;
/** Instances moved off the multi-threaded core after running out of memory or stalling with threads. */
const singleThreaded = new WeakSet<FFmpeg>();
/** Which core each loaded instance is running. */
const loadedCore = new WeakMap<FFmpeg, CoreKind>();

/**
 * The multi-threaded core needs SharedArrayBuffer, which browsers only provide on
 * cross-origin isolated pages (served with COOP and COEP headers). Elsewhere, such as
 * some embedded browsers or behind a proxy that strips the headers, use a single-threaded
 * core (JSPI when supported, else Asyncify) instead of failing. It's also skipped once the
 * multi-threaded core has failed to load, e.g. when the browser can't spare the 1 GB of
 * memory it reserves.
 */
export const canUseThreads = (): boolean =>
  !threadsFailed && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined';

/**
 * Whether this browser supports WebAssembly JSPI (`WebAssembly.Suspending`), which lets the
 * single-threaded core suspend without Asyncify (~22% smaller and faster, no COOP/COEP needed).
 */
export const canUseJspi = (): boolean =>
  !jspiFailed && typeof (globalThis.WebAssembly as { Suspending?: unknown } | undefined)?.Suspending === 'function';

/** Whether this instance runs the multi-threaded core. False until it has loaded. */
export const usesThreads = (ffmpeg: FFmpeg): boolean => loadedCore.get(ffmpeg) === 'mt';

/** Which core this instance is running ('mt', 'jspi', or 'st'), or undefined until loaded. */
export const loadedCoreKind = (ffmpeg: FFmpeg): CoreKind | undefined => loadedCore.get(ffmpeg);

const coreFiles = (kind: CoreKind): { coreURL: string; wasmURL: string } => {
  if (kind === 'mt') return { coreURL: multiThreadCoreURL, wasmURL: multiThreadWasmURL };
  if (kind === 'jspi') return { coreURL: jspiCoreURL, wasmURL: jspiWasmURL };
  return { coreURL: singleThreadCoreURL, wasmURL: singleThreadWasmURL };
};

/** Turn a root-relative Vite asset path into an absolute same-origin URL for the worker. */
const resolveAssetURL = (url: string): string => {
  if (typeof location !== 'undefined' && location.href) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return url;
    }
  }
  return url;
};

/** The core failed to start (as opposed to a transient network/download failure). */
class CoreStartError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const isFetchError = (error: unknown): boolean =>
  FETCH_FAILURE.test(error instanceof Error ? error.message : String(error));

/**
 * Maximum logical CPU cores exposed to the multi-threaded FFmpeg core via
 * `ffmpeg.load({ threads })` (effective count is `min(navigator.hardwareConcurrency, this)`).
 *
 * Upstream `ffmpeg.wasm` 0.13 defaults this to 4 to keep arbitrary commands inside its fixed
 * 64-worker pool. With filter threads capped at 4 (see `videoThreadArgs` in `manualCommand.ts`),
 * raising the core cap to 10 unlocks up to 2.5x more encoder parallelism on multi-core devices
 * (e.g. up to 15 threads for libx264, 10-thread WPP pool for libx265, and 10 for VP9/libaom)
 * while keeping worst-case peak pool usage at 49/64 (15 spare workers for multi-track audio and
 * manual commands; see `scripts/thread-limits-results.md`).
 */
export const MT_MAX_THREADS = 10;

/** Start a same-origin core directly so WebAssembly.instantiateStreaming and browser code caching work. */
const loadCore = async (ffmpeg: FFmpeg, kind: CoreKind, isActive: () => boolean) => {
  if (!isActive()) throw new Error('Page unmounted');
  const { coreURL, wasmURL } = coreFiles(kind);
  try {
    await ffmpeg.load({
      classWorkerURL: ffmpegWorkerURL,
      coreURL: resolveAssetURL(coreURL),
      wasmURL: resolveAssetURL(wasmURL),
      ...(kind === 'mt' ? { threads: MT_MAX_THREADS } : {}),
    });
  } catch (error) {
    if (isFetchError(error)) throw error;
    throw new CoreStartError(error);
  }
  loadedCore.set(ffmpeg, kind);
};

/** Ordered cores to try for `ffmpeg`: MT (when allowed) → JSPI (when supported) → Asyncify ST. */
const candidateCores = (ffmpeg: FFmpeg): CoreKind[] => {
  const candidates: CoreKind[] = [];
  if (canUseThreads() && !singleThreaded.has(ffmpeg)) candidates.push('mt');
  if (canUseJspi()) candidates.push('jspi');
  candidates.push('st');
  return candidates;
};

export const loadFFmpeg = (ffmpeg: FFmpeg, isActive = () => true): Promise<void> => {
  const existing = loads.get(ffmpeg);
  // A finished load is stale once the worker has been terminated (e.g. after it stopped
  // responding), and the instance then needs loading again.
  if (existing && (ffmpeg.loaded || !finishedLoads.has(ffmpeg))) return existing;
  finishedLoads.delete(ffmpeg);
  const load = (async () => {
    const candidates = candidateCores(ffmpeg);
    for (let i = 0; i < candidates.length; i++) {
      const kind = candidates[i];
      try {
        await loadCore(ffmpeg, kind, isActive);
        break;
      } catch (error) {
        const hasFallback = i < candidates.length - 1;
        // Only fall back when the core itself failed to start, not on a network error or cancel.
        if (!hasFallback || !(error instanceof CoreStartError) || !isActive()) throw error;
        if (kind === 'mt') {
          // The multi-threaded core reserves 1 GB of memory and starts 64 threads up front,
          // which some browsers and devices refuse. Single-threaded cores need far less.
          console.warn('The multi-threaded FFmpeg core failed to load, falling back to single-threaded.', error);
          threadsFailed = true;
        } else if (kind === 'jspi') {
          console.warn('The JSPI FFmpeg core failed to load, falling back to the Asyncify core.', error);
          jspiFailed = true;
        }
        ffmpeg.terminate(); // Discard the failed worker; the next load starts a new one.
      }
    }
    finishedLoads.add(ffmpeg);
  })();
  loads.set(ffmpeg, load);
  // A failed load can be retried; successful loads stay cached per instance.
  void load.catch(() => { if (loads.get(ffmpeg) === load) loads.delete(ffmpeg); });
  return load;
};

/**
 * Restart an instance on a single-threaded core (JSPI when supported, else Asyncify ST), which
 * it then keeps. Single-threaded cores start with far less memory (32 MB vs 1 GB) and have no
 * threads to hang or exhaust the thread pool.
 */
export const switchToSingleThread = (ffmpeg: FFmpeg, isActive: () => boolean) => {
  singleThreaded.add(ffmpeg);
  ffmpeg.terminate();
  loads.delete(ffmpeg);
  finishedLoads.delete(ffmpeg);
  return loadFFmpeg(ffmpeg, isActive);
};

export interface ConversionJob {
  file: File;
  /** Arguments that read the input as `-i <file.name>`. */
  ffmpegArgs: string[];
  /** Optional multi-pass or CRF-first + 2-pass fallback execution plan. */
  multiPass?: MultiPassPlan;
  outputFilename: string;
  /** False when the arguments may change the output's duration, so a percentage would mislead. */
  knownTimeline: boolean;
  /** The output's length in seconds when it isn't the input's (e.g. when trimmed). */
  outputDuration?: number;
  /** Optional AbortSignal for cooperative cancellation without terminating the worker. */
  signal?: AbortSignal;
  /** Turns false once the job is cancelled or the page unmounts; nothing is reported after that. */
  isActive: () => boolean;
  onAlert: (severity: AlertSeverity, message: string) => void;
  onStatus: (value: OperationProgress) => void;
  onLog: (message: string) => void;
  /**
   * Receives the converted file and its object URL after the download starts, so the page can
   * preview it, offer it to download again, or reuse it as the next input. The receiver owns
   * the URL (and must revoke it) as well as any OPFS `storageFolder` (calling `discardOutput`
   * once the file is no longer needed).
   */
  onOutput: (output: ConvertedFile) => void;
}

export interface ConvertedFile {
  url: string;
  filename: string;
  size: number;
  /** Size of the input file that produced this output, for before/after comparison. */
  inputSize: number;
  /** The converted File (disk-backed in OPFS when available, or in-memory otherwise). */
  file: File;
  /** The OPFS folder holding this file when kept on disk. Call `discardOutput` when releasing it. */
  storageFolder?: string[];
}

/**
 * How long the multi-threaded core may go without a log line or progress report from FFmpeg
 * before the conversion counts as hung. Threads can make it hang without any error
 * (https://github.com/ffmpegwasm/ffmpeg.wasm/issues/597). FFmpeg reports progress as frames
 * go through, and even the slowest encoder here (Cinepak, about 2 s per 720p frame) stays
 * far below this.
 */
export const STALL_TIMEOUT_MS = 120_000;

/**
 * Why a conversion is tried again:
 * - 'crashed' or 'stalled': the multi-threaded core crashed (e.g. from running out of memory
 *   or exhausting its 64-thread pool) or stopped responding, so it's tried on the single-threaded
 *   core. It starts with far less memory (32 MB vs 1 GB) and has no threads to hang or run out
 *   of workers. It's slower, but can finish where threads can't.
 * - 'storage-full': the site's storage allowance ran out while the converted file was being
 *   written to disk, so it's tried with the file held in memory instead. Private windows allow
 *   very little storage, for example, and the file may well still fit in memory.
 */
type RetryReason = 'crashed' | 'stalled' | 'storage-full';

export const convertFile = async (ffmpeg: FFmpeg, job: ConversionJob) => {
  // Whether to keep the converted file on disk, where the browser can. Off once that has failed.
  let onDisk = true;
  // Each reason is acted on once at most. convertOnce doesn't give the same one twice (after
  // 'crashed' or 'stalled' it no longer uses threads, and after 'storage-full' it no longer
  // writes to disk), so this only makes sure the loop can't go on forever.
  const retried = new Set<RetryReason>();
  let reason: RetryReason | undefined;
  for (;;) {
    reason = await convertOnce(ffmpeg, job, onDisk, reason) ?? undefined;
    if (!reason || retried.has(reason)) return;
    retried.add(reason);
    if (reason === 'storage-full') onDisk = false;
  }
};

/**
 * Runs the conversion once. Returns why it should be run again, if it should (the caller,
 * convertFile, decides whether it is). Otherwise the outcome has been reported through the job's
 * callbacks.
 *
 * onDisk      Keep the converted file on disk if the browser can, rather than in memory.
 * retryReason Why this is another attempt, if it is.
 */
const convertOnce = async (ffmpeg: FFmpeg, job: ConversionJob, onDisk: boolean, retryReason?: RetryReason): Promise<RetryReason | void> => {
  // Whether this attempt moves to a single-threaded core because threads failed.
  const withoutThreads = retryReason === 'crashed' || retryReason === 'stalled';
  const { file, ffmpegArgs, multiPass, outputFilename, knownTimeline, outputDuration, signal, isActive, onAlert, onStatus, onLog, onOutput } = job;
  const inputFilename = file.name;
  let retry: RetryReason | undefined;
  // Whether the multi-threaded core failed to start just now, so a single-threaded one is used.
  let fellBack = false;
  /**
   * Whether the core crashed while running the command (e.g. a WebAssembly trap, running out of
   * memory, or exhausting the multi-threaded core's 64-thread pool). Both cores can grow up to
   * 4 GB, and files (including the output) are held outside that memory.
   */
  let execCrashed = false;
  /** Whether the watchdog stopped the core because FFmpeg stopped responding. */
  let stalled = false;
  /** Whether FFmpeg said it ran out of space while writing (see STORAGE_FULL). */
  let storageFull = false;
  /** When FFmpeg last logged or reported progress (Date.now()). */
  let lastActivity = Date.now();
  let duration: number | undefined = knownTimeline ? outputDuration : undefined;
  let started: number | undefined;
  let activeStage = 'Converting';
  // FFmpeg's first error line is usually the root cause; later ones are consequences.
  let firstError: string | undefined;
  const stillActive = () => isActive() && !signal?.aborted;
  const report = (value: OperationProgress) => { if (stillActive()) onStatus(value); };
  const checkActive = () => { if (!stillActive()) throw new Error('Conversion cancelled'); };
  const handleLog = ({ message }: { message: string }) => {
    lastActivity = Date.now();
    if (!stillActive()) return;
    onLog(message);
    if (STORAGE_FULL.test(message)) storageFull = true;
    if (firstError === undefined && message !== 'Conversion failed!' && ERROR_PATTERN.test(message)) {
      firstError = message.trim().slice(0, 300);
    }
    if (knownTimeline && outputDuration === undefined) {
      const parsed = parseFFmpegDuration(message);
      if (parsed !== undefined) duration = parsed;
    }
  };
  const handleProgress = ({ time }: { progress: number; time?: number }) => {
    lastActivity = Date.now();
    if (!stillActive() || started === undefined) return;
    const elapsed = (performance.now() - started) / 1000;
    const seconds = nonnegative(time) ? time / 1_000_000 : undefined;
    const rate = seconds !== undefined && seconds > 0 && elapsed > 0 ? seconds / elapsed : undefined;
    const percent = duration && seconds !== undefined ? Math.min(100, seconds / duration * 100) : undefined;
    report({ stage: activeStage, elapsed, percent,
      detail: seconds !== undefined ? `Processed ${seconds.toFixed(1)}s` : undefined,
      speed: rate !== undefined ? `${rate.toFixed(2)}x` : undefined,
      eta: duration && seconds !== undefined && rate ? Math.max(0, duration - seconds) / rate : undefined });
  };
  let filesTouched = false;
  let inputMounted = false;
  const inputPath = `${INPUT_DIR}/${inputFilename}`;
  /**
   * The folder in the browser's private storage that holds this attempt's converted file, if
   * it's kept on disk (see outputStorage.ts). Undefined when it's held in memory.
   */
  let outputFolder: string[] | undefined;
  /** Whether OUTPUT_DIR is mounted, which keeps the file on disk open in FFmpeg's worker. */
  let outputMounted = false;
  const passLogFiles = multiPass?.passLogFiles ?? [];

  /** Delete any stale 2-pass statistics logs from MEMFS (Section 9 of the guide). */
  const cleanPassLogs = async () => {
    for (const logFile of passLogFiles) {
      await ffmpeg.deleteFile(logFile).catch(() => {});
    }
  };

  /** Rewrite `-i <inputFilename>` to the mounted input path, and optionally rewrite the final output path. */
  const rewriteArgs = (rawArgs: string[], outputPath?: string) => rawArgs.map((arg, i) =>
    rawArgs[i - 1] === '-i' && arg === inputFilename ? inputPath
      : outputPath !== undefined && i === rawArgs.length - 1 ? outputPath
      : arg);

  /** Execute one FFmpeg pass with watchdog, progress stage tracking, and cooperative abort handling. */
  const execPass = async (rawArgs: string[], stageLabel: string, outputPath?: string) => {
    const args = rewriteArgs(rawArgs, outputPath);
    activeStage = stageLabel;
    started = performance.now();
    report({ stage: stageLabel });
    let exitCode: number;
    // Only the multi-threaded core hangs this way. The single-threaded one is slower per frame,
    // so a slow frame there is less clearly a hang, and it has no other core to fall back to.
    lastActivity = Date.now();
    const watchdog = usesThreads(ffmpeg) ? setInterval(() => {
      if (Date.now() - lastActivity < STALL_TIMEOUT_MS) return;
      stalled = true;
      ffmpeg.terminate(); // Makes the exec below fail.
    }, 1000) : undefined;
    try {
      exitCode = await ffmpeg.exec(args, -1, signal ? { signal } : undefined);
    } catch (error) {
      // Cooperative abort via AbortSignal is a normal cancel, not a core crash.
      if (!signal?.aborted) execCrashed = true;
      throw error;
    } finally {
      clearInterval(watchdog);
    }
    checkActive();
    if (exitCode !== 0) throw new Error(`FFmpeg exited with code ${exitCode}`);
    // Some of FFmpeg's writers carry on after a failed write and still exit with 0. A file that
    // didn't fit on disk is incomplete either way.
    if (storageFull && outputFolder) throw new Error('No space left on device');
  };

  /** Prepare output target (disk via OPFS when available, or MEMFS) and return its path for FFmpeg. */
  const prepareOutputTarget = async (): Promise<string> => {
    await ffmpeg.deleteFile(outputFilename).catch(() => {});
    if (onDisk) {
      outputFolder = await mountDiskOutput(ffmpeg, OUTPUT_DIR, outputFilename, checkActive);
      outputMounted = Boolean(outputFolder);
    }
    return outputFolder ? `${OUTPUT_DIR}/${outputFilename}` : outputFilename;
  };

  /** Close/read the written output into a browser File (and optional OPFS folder ownership). */
  const collectOutput = async (): Promise<{ outputFile: File; storageFolder?: string[] }> => {
    if (outputFolder) {
      // The output is on disk. Unmounting its folder closes the file in the worker, which until
      // then is the only thing allowed to touch it.
      await withTimeout(ffmpeg, ffmpeg.unmount(OUTPUT_DIR));
      outputMounted = false;
      checkActive();
      // A File that refers to the bytes on disk. The browser reads it directly for previews,
      // downloads, or follow-up conversions without loading the bytes into memory.
      const stored = await storedOutput(outputFolder, outputFilename);
      checkActive();
      const outputFile = withFallbackMimeType(stored, outputFilename, mimeTypeFor(outputFilename));
      // Hand ownership of the OPFS folder to the caller so the file stays available for preview,
      // re-download, and chaining until replaced, cleared, or cleaned up after tab close.
      const storageFolder = outputFolder;
      outputFolder = undefined;
      return { outputFile, storageFolder };
    }
    // The output is in FFmpeg's memory, from where it's copied to the page and then into a File.
    // Copying a large output out of the worker is where memory most often runs out.
    const fileData = await withTimeout(ffmpeg, ffmpeg.readFile(outputFilename));
    checkActive();
    // readFile returned a copy, so free FFmpeg's before making a third copy for the download.
    // A large output would otherwise be held in memory three times at once.
    await withTimeout(ffmpeg, ffmpeg.deleteFile(outputFilename)).catch(() => {});
    checkActive();
    return {
      outputFile: fileFromBytes(fileData as Uint8Array, outputFilename, mimeTypeFor(outputFilename)),
    };
  };

  try {
    checkActive();
    report({ stage: 'Loading FFmpeg' });
    if (retryReason === 'stalled') {
      onAlert('warning', 'Multi-threaded FFmpeg stopped responding, so trying again without multi-threading. '
        + 'This is slower.');
      onLog(`The multi-threaded core stopped responding for ${STALL_TIMEOUT_MS / 1000} seconds. `
        + 'Retrying with the single-threaded core.');
      await switchToSingleThread(ffmpeg, stillActive);
    } else if (retryReason === 'crashed') {
      onAlert('warning', 'Multi-threaded FFmpeg crashed, most likely by running out of memory, so trying again '
        + 'without multi-threading. This is slower, but can use more memory.');
      onLog('The multi-threaded core crashed. Retrying with the single-threaded core.');
      await switchToSingleThread(ffmpeg, stillActive);
    } else {
      if (retryReason === 'storage-full') {
        onLog('The browser\'s storage for this site filled up. Retrying with the converted file held in memory.');
      }
      onAlert('info', canUseThreads() ? 'Loading FFmpeg...'
        : 'Loading FFmpeg. This browser does not allow multi-threading here, so conversion will be slower.');
      const expectedThreads = canUseThreads();
      await loadFFmpeg(ffmpeg, stillActive);
      fellBack = expectedThreads && !usesThreads(ffmpeg);
    }
    checkActive();
    filesTouched = true;
    // Never allow a failed execution to download a previous conversion's output.
    await ffmpeg.deleteFile(outputFilename).catch(() => {});
    if (passLogFiles.length > 0) await cleanPassLogs();
    // Mount the input read-only so it is read on demand rather than copied into memory.
    // It lives in its own directory, so an output may share its name.
    inputMounted = await mountInputFile(ffmpeg, INPUT_DIR, file);
    if (!inputMounted) throw new Error('Could not read the file.');
    checkActive();
    // Attach log/progress listeners only after the mount finishes: worker messages are serialized,
    // so any earlier probe or preview has already drained and can't leak logs into this conversion.
    ffmpeg.on('log', handleLog);
    ffmpeg.on('progress', handleProgress);

    const baseInfoAlert = withoutThreads ? 'Converting without multi-threading'
      : fellBack ? 'Converting. Multi-threaded FFmpeg failed to start in this browser, so this will be slower.'
      : 'Converting';
    onAlert('info', baseInfoAlert);

    let result: { outputFile: File; storageFolder?: string[] };

    if (multiPass?.kind === 'two-pass') {
      await execPass(multiPass.pass1Args, 'Converting (Pass 1/2)');
      const outputPath = await prepareOutputTarget();
      await execPass(multiPass.pass2Args, 'Converting (Pass 2/2)', outputPath);
      report({ stage: 'Preparing output' });
      result = await collectOutput();
    } else if (multiPass?.kind === 'crf-then-two-pass') {
      const crfOutputPath = await prepareOutputTarget();
      await execPass(multiPass.crfArgs, 'Converting (CRF pass)', crfOutputPath);
      report({ stage: 'Checking CRF output size' });
      const crfResult = await collectOutput();
      if (crfResult.outputFile.size <= multiPass.maxBytes) {
        onLog(`CRF encode (${formatBytes(crfResult.outputFile.size)}) fits within target cap (${formatBytes(multiPass.maxBytes)}) — keeping CRF output.`);
        result = crfResult;
      } else {
        onLog(`CRF encode (${formatBytes(crfResult.outputFile.size)}) exceeded target cap (${formatBytes(multiPass.maxBytes)}) — running 2-pass ABR fallback.`);
        onAlert('info', 'CRF output exceeded target size — running 2-pass ABR fallback...');
        if (crfResult.storageFolder) void discardOutput(crfResult.storageFolder);
        await cleanPassLogs();
        await execPass(multiPass.pass1Args, 'Converting (Fallback Pass 1/2)');
        const fallbackOutputPath = await prepareOutputTarget();
        await execPass(multiPass.pass2Args, 'Converting (Fallback Pass 2/2)', fallbackOutputPath);
        report({ stage: 'Preparing output' });
        result = await collectOutput();
      }
    } else {
      // Have FFmpeg write the output to disk, in the browser's private storage, where it can. The
      // output then never has to fit in memory, however large it is. Our worker opens the file
      // and mounts a folder holding it (see ffmpegWorker.ts). Where the browser can't (some
      // private windows, older browsers), FFmpeg writes it to its own memory, as it always did.
      const outputPath = await prepareOutputTarget();
      await execPass(ffmpegArgs, 'Converting', outputPath);
      report({ stage: 'Preparing output' });
      result = await collectOutput();
    }

    const { outputFile, storageFolder } = result;
    const objectURL = URL.createObjectURL(outputFile);
    onOutput({
      url: objectURL,
      filename: outputFilename,
      size: outputFile.size,
      inputSize: file.size,
      file: outputFile,
      ...(storageFolder ? { storageFolder } : {}),
    });
    downloadFile(objectURL, outputFilename);
    onAlert('success', 'Done! The converted file should have started downloading.');
    report({ stage: 'Conversion complete' });
  } catch (error) {
    if (stillActive()) {
      console.error(error);
      // @ffmpeg/ffmpeg 0.13 rejects with Error objects; keep string handling as a fallback.
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
      const detail = firstError ?? message;
      if (execCrashed && !withoutThreads && usesThreads(ffmpeg)) {
        retry = stalled ? 'stalled' : 'crashed';
      } else if (storageFull && outputFolder) {
        // Only when the file was on disk, so the attempt in memory can't ask for another.
        retry = 'storage-full';
        onAlert('warning', 'The browser\'s storage for this site filled up, so trying again with the converted file '
          + 'held in memory.');
      } else if (OUT_OF_MEMORY.test(`${message} ${firstError}`)) {
        onAlert('error', `The browser ran out of memory. ${OUT_OF_MEMORY_ADVICE}`);
      } else {
        onAlert('error', detail ? `An error occurred during conversion: ${detail}` : 'An error occurred during conversion.');
      }
      if (!retry) report({ stage: 'Conversion failed' });
    }
  } finally {
    ffmpeg.off('log', handleLog);
    ffmpeg.off('progress', handleProgress);
    // Clean up FFmpeg's mounted folders whenever the worker is still alive (including after a
    // cooperative AbortSignal cancellation), so the core stays reusable without leaks.
    const canCleanWorker = ffmpeg.loaded;
    if (filesTouched && canCleanWorker) {
      await ffmpeg.deleteFile(outputFilename).catch(() => {});
      if (passLogFiles.length > 0) await cleanPassLogs();
    }
    if (inputMounted && canCleanWorker) await ffmpeg.unmount(INPUT_DIR).catch(() => {});
    // Close the file on disk, if it's still open in the worker.
    if (outputMounted && canCleanWorker) await ffmpeg.unmount(OUTPUT_DIR).catch(() => {});
    // A failed or cancelled conversion's file is of no use: free the space now.
    if (outputFolder) void discardOutput(outputFolder);
  }
  return retry;
};
