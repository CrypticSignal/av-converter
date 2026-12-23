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
 * Left alone, FFmpeg sizes its threads by the CPU's core count, which crashes or hangs the
 * multi-threaded core (https://github.com/ffmpegwasm/ffmpeg.wasm/issues/597):
 * - `-threads 4` limits the encoder. libx264 otherwise picks 1.5 threads per core, and from 6
 *   threads it also uses 2 lookahead threads, which crash the core with "function signature
 *   mismatch". With 16 threads it hangs instead.
 * - `-filter_threads` and `-filter_complex_threads` limit filters (e.g. scaling, or GIF's
 *   palette). With 16 filter threads FFmpeg hangs, even with the encoder limited. They're
 *   global options, so they apply wherever they are.
 * The decoder is left alone: 16 decoder threads caused no problems.
 * Firefox is left out.
 */
export const videoThreadArgs = (): string[] =>
  canUseThreads() && !navigator.userAgent.toLowerCase().includes('firefox')
    ? ['-threads', '4', '-filter_threads', '4', '-filter_complex_threads', '4']
    : [];

/** Build the arguments for manual mode, where the user types everything after `ffmpeg -i <input>`. */
export const manualCommandArgs = (inputFilename: string, command: string) => {
  const restOfArgs = parseArgs(command);
  if (restOfArgs.length === 0) throw new Error('Please enter the rest of the command.');

  // Directly after the input, -threads is always an option of the first output,
  // whatever the user's command ends with. The user's own thread options come later, so they win.
  const encodesVideo = restOfArgs.some(arg => ['-c:v', '-c:V', '-codec:v', '-vcodec'].includes(arg));
  const threads = encodesVideo ? videoThreadArgs() : [];

  const ffmpegArgs = ['-i', inputFilename, ...threads, ...restOfArgs];
  const outputFilename = ffmpegArgs[ffmpegArgs.length - 1];
  checkManualOutputFilename(outputFilename, restOfArgs.includes('-f'));
  return { ffmpegArgs, outputFilename };
};

const AUTO_THREAD_FLAGS = new Set(['-threads', '-filter_threads', '-filter_complex_threads']);

/**
 * Turn full generated `ffmpegArgs` (from UI settings) into the tail string that goes after
 * `ffmpeg -i <input>` in manual mode, so the user can click "Edit in manual mode" and tweak it.
 *
 * Strips automatically injected thread-cap flags (manualCommandArgs re-adds them when encoding
 * video) and moves any pre-input `-ss <time>` after `-i <input>` so it fits in the tail input.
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

  // Strip the automatically injected leading videoThreadArgs so manual mode stays tidy.
  const cleaned: string[] = [];
  let skippingLeadingThreads = true;
  for (let i = 0; i < postInput.length; i++) {
    if (skippingLeadingThreads && AUTO_THREAD_FLAGS.has(postInput[i]) && i + 1 < postInput.length) {
      i++;
      continue;
    }
    skippingLeadingThreads = false;
    cleaned.push(postInput[i]);
  }

  return formatCommand([...carried, ...cleaned]);
};
