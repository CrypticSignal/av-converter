import { canUseThreads } from './convertFile';
import { formatCommand, parseArgs } from './parseArgs';

/**
 * The output is read back by the name the command ends with, so reject names that
 * FFmpeg would treat as an option, write somewhere else, or couldn't pick a format for.
 */
const checkManualOutputFilename = (name: string, hasFormatOption: boolean) => {
  if (name.startsWith('-')) {
    throw new Error(`The command must end with the output filename (e.g. output.mp4), not the option ${name}.`);
  }
  if (/[/\\]/.test(name)) throw new Error(`The output filename ${name} can't include a folder.`);
  // eslint-disable-next-line no-control-regex -- Control characters are what it rejects.
  if (/[:*?"<>|\u0000-\u001f]/.test(name)) {
    throw new Error(`The output filename ${name} contains characters that aren't allowed in filenames.`);
  }
  if (!hasFormatOption && !/\.[^.]+$/.test(name)) {
    throw new Error(`The output filename ${name} needs an extension, such as .mp4, so FFmpeg knows which format to write.`);
  }
};

/**
 * Thread limits for encoding video with multi-threaded FFmpeg, to go right after the input.
 *
 * The multi-threaded core (ffmpeg.wasm 0.13) has a fixed pool of 64 workers and exposes up to
 * `MT_MAX_THREADS` (10) logical cores to codecs (see `convertFile.ts`). Both old `-threads 4`
 * bugs (the x264 lookahead signature mismatch and `-filter_threads 16` hang) are fixed in 0.13,
 * so the encoder is left uncapped (`-threads` omitted) to use its native threading (e.g. 1.5x
 * cores for libx264, up to 10-thread WPP pool for libx265, up to 10 for VP9/libaom).
 *
 * Only `-filter_threads 4` and `-filter_complex_threads 4` remain:
 * - Uncapped filtergraphs and swscale multiply worker consumption across stages for negligible
 *   speedup, exhausting the 64-worker pool at 10+ cores (causing libx265 to deadlock and
 *   swscale to silently truncate GIF output).
 * - In FFmpeg 9, omitting `-filter_threads` also lets explicit `-threads` (e.g. in manual mode)
 *   propagate into filtergraphs.
 * - Keeping filters at 4 caps worst-case peak usage to 49/64 at `MT_MAX_THREADS = 10` across all
 *   browsers (including Firefox, which shares the same 64-worker pool in 0.13).
 *
 * See `scripts/thread-limits-results.md` for the full benchmark and stability matrix.
 */
export const videoThreadArgs = (): string[] =>
  canUseThreads()
    ? ['-filter_threads', '4', '-filter_complex_threads', '4']
    : [];

/** Build the arguments for manual mode, where the user types everything after `ffmpeg -i <input>`. */
export const manualCommandArgs = (inputFilename: string, command: string) => {
  const restOfArgs = parseArgs(command);
  if (restOfArgs.length === 0) throw new Error('Please enter the rest of the command.');

  // Global filter thread options go right after the input; any user-supplied thread options
  // come later in `restOfArgs`, so the user's own values win.
  const encodesVideo = restOfArgs.some(arg => ['-c:v', '-c:V', '-codec:v', '-vcodec'].includes(arg));
  const threads = encodesVideo ? videoThreadArgs() : [];

  const ffmpegArgs = ['-i', inputFilename, ...threads, ...restOfArgs];
  const outputFilename = ffmpegArgs[ffmpegArgs.length - 1];
  checkManualOutputFilename(outputFilename, restOfArgs.includes('-f'));
  return { ffmpegArgs, outputFilename };
};

const AUTO_THREAD_FLAGS = new Set(['-threads', '-filter_threads', '-filter_complex_threads']);
const TWO_PASS_FLAGS = new Set(['-pass', '-passlogfile']);

/**
 * Turn full generated `ffmpegArgs` (from UI settings) into the tail string that goes after
 * `ffmpeg -i <input>` in manual mode, so the user can click "Edit in manual mode" and tweak it.
 *
 * Strips automatically injected thread-cap flags (manualCommandArgs re-adds them when encoding
 * video), strips 2-pass-only flags (manual mode executes a single command, so 2-Pass ABR becomes
 * a runnable single-pass ABR command), and moves any pre-input `-ss <time>` after `-i <input>`
 * so it fits in the tail input.
 */
export const extractManualTail = (ffmpegArgs: string[], inputFilename: string): string => {
  const inputIdx = ffmpegArgs.findIndex((arg, i) => arg === '-i' && ffmpegArgs[i + 1] === inputFilename);
  if (inputIdx === -1) return formatCommand(ffmpegArgs);

  const preInput = ffmpegArgs.slice(0, inputIdx);
  const postInput = ffmpegArgs.slice(inputIdx + 2);

  // Preserve pre-input -ss <time> by placing it right after -i <input>.
  const carried: string[] = [];
  for (let i = 0; i < preInput.length; i++) {
    if (preInput[i] === '-ss' && i + 1 < preInput.length) {
      carried.push('-ss', preInput[i + 1]);
      i++;
    }
  }

  // Strip the automatically injected leading videoThreadArgs and any 2-pass-only flags so manual mode stays runnable.
  const cleaned: string[] = [];
  let skippingLeadingThreads = true;
  for (let i = 0; i < postInput.length; i++) {
    const arg = postInput[i];
    if (skippingLeadingThreads && AUTO_THREAD_FLAGS.has(arg) && i + 1 < postInput.length) {
      i++;
      continue;
    }
    skippingLeadingThreads = false;
    if (TWO_PASS_FLAGS.has(arg) && i + 1 < postInput.length) {
      i++;
      continue;
    }
    if (arg === '-x265-params' && i + 1 < postInput.length) {
      const kept = postInput[i + 1]
        .split(':')
        .filter(entry => entry && !/^(pass|stats)=/i.test(entry));
      if (kept.length > 0) cleaned.push('-x265-params', kept.join(':'));
      i++;
      continue;
    }
    cleaned.push(arg);
  }

  return formatCommand([...carried, ...cleaned]);
};
