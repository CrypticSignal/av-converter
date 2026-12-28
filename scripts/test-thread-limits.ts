#!/usr/bin/env node
/**
 * Comprehensive thread-limit stability, pool-usage, and performance test suite for this
 * repository's vendored multi-threaded FFmpeg WebAssembly core (`vendor/ffmpeg-core/mt`,
 * ffmpeg.wasm v0.13.0 / FFmpeg 9 / Emscripten 6 with `PTHREAD_POOL_SIZE=64` and
 * `PTHREAD_POOL_SIZE_STRICT=2`).
 *
 * What it tests:
 *   1. `cli-threads`   Exact maximum `-threads <T>` per video encoder (both with core
 *                      `max_threads=4` and with uncapped `max_threads=32`, simulating a 32-core
 *                      desktop), recording exact peak concurrent pthreads out of 64.
 *   2. `cli-filters`   Exact maximum `-filter_threads <F>` / `-filter_complex_threads <F>` on
 *                      filter-heavy pipelines (GIF palettegen/paletteuse, crop+transpose+scale,
 *                      1080p scale, AV1 dav1d decode + scale/GIF), catching silent output
 *                      truncation when swscale hits EAGAIN.
 *   3. `core-cap`      Exact maximum `ffmpeg.load({ threads: N })` (`_set_max_threads(N)`) with
 *                      NO CLI thread flags across every major encoder and worst-case multi-stream
 *                      pipelines (1080p + scale + audio, AV1 dav1d input + scale/GIF + audio).
 *   4. `hybrid`        Tests `load({ threads: N })` combined with ONLY `-filter_threads 4` /
 *                      `-filter_complex_threads 4` (no `-threads` cap on the encoder) across
 *                      worst-case multi-stream pipelines to quantify the extra headroom gained
 *                      by limiting only filter threads.
 *   5. `svtav1`        SVT-AV1 `-svtav1-params lp=<L>` sweep under the 64-worker pool.
 *   6. `perf`          Wall-clock performance and encoder-reported thread behavior comparing
 *                      current app flags (`-threads 4 -filter_threads 4 -filter_complex_threads 4`),
 *                      omitted CLI flags, `load({ threads: N })`, and filter-only limits.
 *
 * Usage:
 *   node scripts/test-thread-limits.ts [options]
 *
 * Options:
 *   --phases <list>           Comma-separated subset of:
 *                             cli-threads,cli-filters,core-cap,hybrid,svtav1,perf (default: all)
 *   --timeout <s>             Per-run timeout in seconds (default: 40)
 *   --perf-rounds <n>         Number of timed rounds per point in perf phase (default: 2)
 *   --json <path>             Write structured JSON results to <path>
 *   --executable-path <path>  Path to Chrome/Chromium binary (auto-detected if omitted)
 *
 * Nothing in the repository is modified unless `--json` points inside it.
 */
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium, type Page } from 'playwright';
import { chooseNames, positiveNumber } from './shared.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_JS_PATH = join(repo, 'vendor/ffmpeg-core/mt/ffmpeg-core.js');
const CORE_WASM_PATH = join(repo, 'vendor/ffmpeg-core/mt/ffmpeg-core.wasm');

const ALL_PHASES = ['cli-threads', 'cli-filters', 'core-cap', 'hybrid', 'svtav1', 'perf'] as const;
type Phase = (typeof ALL_PHASES)[number];

type Outcome = 'ok' | 'failed' | 'hung' | 'corrupted' | 'crashed';

interface RunSpec {
  fakeCores: number | 'real';
  setThreads?: number | null;
  inputUrl: string;
  inputName: string;
  args: string[];
  outName: string;
  timeoutMs: number;
  stallAfterFailMs?: number;
}

interface RawRunResult {
  outcome: 'ok' | 'failed' | 'hung';
  exitCode: number;
  seconds: number;
  bytes: number;
  peakThreads: number;
  totalSpawns: number;
  failedSpawns: number;
  threadHints: string[];
  errors: string[];
}

interface RecordedRun extends Omit<RawRunResult, 'outcome'> {
  outcome: Outcome;
  phase: Phase;
  label: string;
  fakeCores: number | 'real';
  setThreads: number | null;
  inputName: string;
  args: string[];
}

interface MaxBoundary {
  name: string;
  mode: string;
  maxWorking: number | null;
  firstFailing: number | null;
  peakAtMax: number | null;
  peakAtFail: number | null;
  failOutcome: Outcome | null;
  failReason: string | null;
  baselineBytes: number | null;
}

interface PerfSummaryRow {
  encoder: string;
  variant: string;
  fakeCores: number | 'real';
  setThreads: number | null;
  medianSeconds: number;
  runsSeconds: number[];
  peakThreads: number;
  bytes: number;
  outcome: Outcome;
  threadHints: string[];
}

declare global {
  interface Window {
    ready?: boolean;
    generateFixture(args: string[], outName: string): Promise<number>;
    runCase(spec: RunSpec): Promise<RawRunResult>;
  }
}

// ---------------------------------------------------------------------------------------
// CLI options & Chrome discovery
// ---------------------------------------------------------------------------------------

const { values: options } = parseArgs({
  options: {
    phases: { type: 'string' },
    timeout: { type: 'string', default: '40' },
    'perf-rounds': { type: 'string', default: '2' },
    json: { type: 'string' },
    'executable-path': { type: 'string' },
  },
});

const selectedPhases = chooseNames('--phases', [...ALL_PHASES], options.phases) as Phase[];
const timeoutMs = positiveNumber('--timeout', options.timeout) * 1000;
const perfRounds = positiveNumber('--perf-rounds', options['perf-rounds'], { integer: true });

const detectChromeExecutable = (explicit: string | undefined): string | undefined => {
  if (explicit) return explicit;
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
};

// ---------------------------------------------------------------------------------------
// In-memory instrumentation of ffmpeg-core.js (vendor/ is never modified)
// ---------------------------------------------------------------------------------------

const CORE_JS_RAW = readFileSync(CORE_JS_PATH, 'utf8');

const buildInstrumentedCoreJs = (fakeCores: string): string => {
  let js = CORE_JS_RAW;

  const hcNeedle = 'function hardware_concurrency(){return typeof navigator!=="undefined"&&navigator.hardwareConcurrency||1}';
  if (!js.includes(hcNeedle)) {
    throw new Error('Expected hardware_concurrency() in vendor/ffmpeg-core/mt/ffmpeg-core.js');
  }
  if (fakeCores !== 'real') {
    js = js.replace(hcNeedle, `function hardware_concurrency(){return ${Number(fakeCores)}}`);
  }

  const spawnNeedle = 'var spawnThread=threadParams=>{var worker=PThread.getNewWorker();if(!worker){return 6}PThread.pthreads[threadParams.pthread_ptr]=worker;';
  if (!js.includes(spawnNeedle)) {
    throw new Error('Expected spawnThread in vendor/ffmpeg-core/mt/ffmpeg-core.js');
  }
  js = js.replace(
    spawnNeedle,
    'var __tstats={peak:0,spawns:0,failures:0};'
    + 'var spawnThread=threadParams=>{'
    + 'var worker=PThread.getNewWorker();'
    + 'if(!worker){'
    + '__tstats.failures++;'
    + 'if(typeof Module["logger"]==="function")Module["logger"]({type:"stderr",message:"__POOL_EXHAUSTED__:"+JSON.stringify(__tstats)});'
    + 'return 6}'
    + '__tstats.spawns++;'
    + 'PThread.pthreads[threadParams.pthread_ptr]=worker;'
    + 'var __cur=Object.keys(PThread.pthreads).length;'
    + 'if(__cur>__tstats.peak)__tstats.peak=__cur;',
  );

  const resetNeedle = 'function reset(){Module["ret"]=-1;';
  if (!js.includes(resetNeedle)) {
    throw new Error('Expected reset() in vendor/ffmpeg-core/mt/ffmpeg-core.js');
  }
  js = js.replace(
    resetNeedle,
    'function reset(){'
    + 'if(typeof __tstats!=="undefined"&&typeof Module["logger"]==="function"){'
    + 'Module["logger"]({type:"stderr",message:"__THREAD_STATS__:"+JSON.stringify(__tstats)})}'
    + 'if(typeof __tstats!=="undefined"){__tstats={peak:0,spawns:0,failures:0}}'
    + 'Module["ret"]=-1;',
  );

  return js;
};

// ---------------------------------------------------------------------------------------
// Test page & static/instrumented local HTTP server
// ---------------------------------------------------------------------------------------

const workDir = mkdtempSync(join(tmpdir(), 'thread-limits-'));
process.on('exit', () => rmSync(workDir, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(130));

const TEST_PAGE_HTML = `<!doctype html>
<meta charset="utf-8">
<title>thread limits test suite</title>
<script type="module">
import { FFmpeg } from '/ffmpeg/index.js';

window.generateFixture = async (args, outName) => {
  const ffmpeg = new FFmpeg();
  const logs = [];
  ffmpeg.on('log', ({ message }) => logs.push(message));
  await ffmpeg.load({
    coreURL: new URL('/core/real/ffmpeg-core.js', location.href).href,
    wasmURL: new URL('/core/real/ffmpeg-core.wasm', location.href).href,
    threads: 4,
  });
  const code = await ffmpeg.exec(args);
  if (code !== 0) {
    ffmpeg.terminate();
    throw new Error('Fixture failed (' + code + '): ' + logs.slice(-10).join('\\n'));
  }
  const bytes = await ffmpeg.readFile(outName);
  const res = await fetch('/save-fixture/' + encodeURIComponent(outName), { method: 'POST', body: bytes });
  if (!res.ok) throw new Error('Fixture save failed: ' + res.status);
  ffmpeg.terminate();
  return bytes.length;
};

let activeCore = null;
let activeKey = null;
let activeInputs = new Set();
let activeLogs = [];
let sawPoolExhausted = false;
let lastLogAt = 0;
let runsOnCore = 0;

const disposeActive = () => {
  if (activeCore) {
    try { activeCore.terminate(); } catch {}
  }
  activeCore = null;
  activeKey = null;
  activeInputs = new Set();
  runsOnCore = 0;
};

window.runCase = async ({ fakeCores, setThreads, inputUrl, inputName, args, outName, timeoutMs, stallAfterFailMs = 8000 }) => {
  const key = fakeCores + ':' + (setThreads ?? 'default');
  const coreURL = new URL('/core/' + fakeCores + '/ffmpeg-core.js', location.href).href;
  const wasmURL = new URL('/core/' + fakeCores + '/ffmpeg-core.wasm', location.href).href;

  try {
    if (!activeCore || activeKey !== key || runsOnCore >= 15) {
      disposeActive();
      const ffmpeg = new FFmpeg();
      ffmpeg.on('log', ({ message }) => {
        activeLogs.push(message);
        lastLogAt = performance.now();
        if (message.startsWith('__POOL_EXHAUSTED__:')) sawPoolExhausted = true;
      });
      const loadOpts = { coreURL, wasmURL };
      if (setThreads !== undefined && setThreads !== null) loadOpts.threads = setThreads;
      await ffmpeg.load(loadOpts);
      activeCore = ffmpeg;
      activeKey = key;
      activeInputs = new Set();
      runsOnCore = 0;
    }

    const ffmpeg = activeCore;
    if (!activeInputs.has(inputName)) {
      const buf = new Uint8Array(await (await fetch(inputUrl)).arrayBuffer());
      await ffmpeg.writeFile(inputName, buf);
      activeInputs.add(inputName);
    }
    await ffmpeg.deleteFile(outName).catch(() => {});

    activeLogs = [];
    sawPoolExhausted = false;
    const t0 = performance.now();
    lastLogAt = t0;
    let stallTimer;
    let crashedError = null;
    const watchdog = new Promise(resolve => {
      stallTimer = setInterval(() => {
        const now = performance.now();
        if (now - t0 >= timeoutMs) {
          resolve({ timedOut: true });
        } else if (sawPoolExhausted && now - lastLogAt >= stallAfterFailMs) {
          resolve({ timedOut: true });
        }
      }, 250);
    });

    let res;
    try {
      res = await Promise.race([
        ffmpeg.exec(args).then(code => ({ code })),
        watchdog,
      ]);
    } catch (err) {
      crashedError = String(err?.stack ?? err).split('\\n').slice(0, 3).join(' | ');
      res = { code: -1 };
    } finally {
      clearInterval(stallTimer);
    }

    const seconds = (performance.now() - t0) / 1000;
    const timedOut = Boolean(res.timedOut);
    const exitCode = timedOut ? -1 : (res.code ?? -1);

    let bytes = 0;
    if (!timedOut && !crashedError && exitCode === 0) {
      try { bytes = (await ffmpeg.readFile(outName)).length; } catch {}
      await ffmpeg.deleteFile(outName).catch(() => {});
    }

    const logs = activeLogs;
    let stats = { peak: 0, spawns: 0, failures: 0 };
    for (const line of logs) {
      if (line.startsWith('__THREAD_STATS__:')) {
        try { stats = JSON.parse(line.slice('__THREAD_STATS__:'.length)); } catch {}
      } else if (line.startsWith('__POOL_EXHAUSTED__:')) {
        try {
          const s = JSON.parse(line.slice('__POOL_EXHAUSTED__:'.length));
          if (s.peak > stats.peak) stats.peak = s.peak;
          if (s.spawns > stats.spawns) stats.spawns = s.spawns;
          if (s.failures > stats.failures) stats.failures = s.failures;
        } catch {}
      }
    }

    const threadHints = logs
      .filter(l => !l.startsWith('__') && !/^\\s*configuration:/i.test(l))
      .filter(l => /threads=|Thread pool|frame threads|lookahead_threads|logical processors|tile_columns|row-mt|using \\d+ threads/i.test(l))
      .slice(0, 6);

    const errors = logs
      .filter(l => !l.startsWith('__') && !/^\\s*configuration:/i.test(l) && !/^Aborted\\(\\)$/.test(l))
      .filter(l => /Resource temporarily unavailable|EAGAIN|signature mismatch|RuntimeError|Failed initializing|Error sending|Task finished with error|Cannot allocate|out of memory|could not open|Conversion failed|Invalid argument/i.test(l))
      .slice(-4);
    if (crashedError) errors.push(crashedError);

    const healthy = !timedOut && !crashedError && exitCode === 0 && bytes > 0 && stats.failures === 0;
    if (!healthy) {
      disposeActive();
    } else {
      runsOnCore++;
    }

    return {
      outcome: timedOut ? 'hung' : (!crashedError && exitCode === 0 && bytes > 0 ? 'ok' : 'failed'),
      exitCode,
      seconds: Math.round(seconds * 100) / 100,
      bytes,
      peakThreads: stats.peak,
      totalSpawns: stats.spawns,
      failedSpawns: stats.failures,
      threadHints,
      errors,
    };
  } catch (err) {
    disposeActive();
    return {
      outcome: 'failed',
      exitCode: -1,
      seconds: 0,
      bytes: 0,
      peakThreads: 0,
      totalSpawns: 0,
      failedSpawns: 0,
      threadHints: [],
      errors: [String(err?.stack ?? err).split('\\n').slice(0, 3).join(' | ')],
    };
  }
};

window.ready = true;
</script>`;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const instrumentedCoreCache = new Map<string, string>();

const server = createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  const headers = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  };

  if (req.method === 'POST' && pathname.startsWith('/save-fixture/')) {
    const name = pathname.slice('/save-fixture/'.length);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      writeFileSync(join(workDir, name), Buffer.concat(chunks));
      res.writeHead(200, headers).end('ok');
    });
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/html' });
    res.end(TEST_PAGE_HTML);
    return;
  }

  const coreMatch = pathname.match(/^\/core\/(real|\d+)\/(ffmpeg-core\.(js|wasm))$/);
  if (coreMatch) {
    const [, fakeCores, filename] = coreMatch;
    if (filename === 'ffmpeg-core.js') {
      let cached = instrumentedCoreCache.get(fakeCores);
      if (!cached) {
        cached = buildInstrumentedCoreJs(fakeCores);
        instrumentedCoreCache.set(fakeCores, cached);
      }
      res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
      res.end(cached);
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Type': 'application/wasm' });
    createReadStream(CORE_WASM_PATH).pipe(res);
    return;
  }

  let filePath: string | null = null;
  if (pathname.startsWith('/ffmpeg/')) {
    filePath = join(repo, 'node_modules/@ffmpeg/ffmpeg/dist/esm', pathname.slice('/ffmpeg/'.length));
  } else if (pathname.startsWith('/fixtures/')) {
    filePath = join(workDir, pathname.slice('/fixtures/'.length));
  }

  if (!filePath || !existsSync(filePath)) {
    res.writeHead(404, headers).end('Not found');
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Type': CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream' });
  createReadStream(filePath).pipe(res);
});

await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const { port } = server.address() as AddressInfo;
const baseUrl = `http://127.0.0.1:${port}/`;

// ---------------------------------------------------------------------------------------
// Encoders & pipelines matching src/config/videoEncoders.tsx
// ---------------------------------------------------------------------------------------

interface EncoderDef {
  name: string;
  args: string[];
  out: string;
  hasAudio: boolean;
}

const ENCODERS: EncoderDef[] = [
  { name: 'libx264-veryfast', args: ['-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
  { name: 'libx264-medium', args: ['-c:v', 'libx264', '-crf', '23', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
  { name: 'libx264rgb', args: ['-c:v', 'libx264rgb', '-qp', '0', '-preset', 'veryfast'], out: 'out.mkv', hasAudio: false },
  { name: 'libx265-veryfast', args: ['-c:v', 'libx265', '-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
  { name: 'libx265-medium', args: ['-c:v', 'libx265', '-crf', '28', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
  { name: 'libvpx-vp9', args: ['-c:v', 'libvpx-vp9', '-crf', '31', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k'], out: 'out.webm', hasAudio: true },
  { name: 'libvpx', args: ['-c:v', 'libvpx', '-crf', '10', '-b:v', '20M', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k'], out: 'out.webm', hasAudio: true },
  { name: 'libaom-av1', args: ['-c:v', 'libaom-av1', '-usage', 'realtime', '-cpu-used', '8', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k'], out: 'out.webm', hasAudio: true },
  { name: 'libsvtav1-lp1', args: ['-c:v', 'libsvtav1', '-crf', '35', '-preset', '10', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k'], out: 'out.webm', hasAudio: true },
  { name: 'mpeg4', args: ['-c:v', 'mpeg4', '-q:v', '3', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
  { name: 'libtheora', args: ['-c:v', 'libtheora', '-q:v', '7', '-c:a', 'libvorbis'], out: 'out.ogv', hasAudio: true },
  { name: 'gif', args: ['-c:v', 'gif', '-vf', 'fps=15,scale=480:-2,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1'], out: 'out.gif', hasAudio: false },
  { name: 'ffv1', args: ['-c:v', 'ffv1'], out: 'out.mkv', hasAudio: false },
  { name: 'prores_ks', args: ['-c:v', 'prores_ks', '-profile:v', '2'], out: 'out.mov', hasAudio: false },
  { name: 'libwebp_anim', args: ['-c:v', 'libwebp_anim', '-quality', '75', '-loop', '0'], out: 'out.webp', hasAudio: false },
];

const encoderArgs = (enc: EncoderDef, inputName: string, extraPostInput: string[] = []): string[] => [
  '-i', inputName,
  ...extraPostInput,
  '-map', '0:V:0',
  ...(enc.hasAudio ? ['-map', '0:a:0?'] : ['-an']),
  ...enc.args,
  enc.out,
];

interface FilterPipeline {
  name: string;
  input: string;
  out: string;
  tailArgs: string[];
  strictByteMatch: boolean;
}

const FILTER_PIPELINES: FilterPipeline[] = [
  {
    name: 'gif-palette-720p',
    input: 'clip720.mp4',
    out: 'out.gif',
    tailArgs: ['-map', '0:V:0', '-an', '-c:v', 'gif', '-vf', 'fps=15,scale=480:-2,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1'],
    strictByteMatch: true,
  },
  {
    name: 'crop-rotate-scale-x264-720p',
    input: 'clip720.mp4',
    out: 'out.mp4',
    tailArgs: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'crop=960:540:160:90,transpose=1,scale=640:-2', '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'],
    strictByteMatch: false,
  },
  {
    name: 'scale-1080p-x264-aac',
    input: 'clip1080.mp4',
    out: 'out.mp4',
    tailArgs: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=1280:-2', '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'],
    strictByteMatch: false,
  },
  {
    name: 'scale-1080p-x265-aac',
    input: 'clip1080.mp4',
    out: 'out.mp4',
    tailArgs: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=1280:-2', '-c:v', 'libx265', '-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k'],
    strictByteMatch: false,
  },
  {
    name: 'av1in-scale-x264-aac',
    input: 'clip720_av1.webm',
    out: 'out.mp4',
    tailArgs: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=640:-2', '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'],
    strictByteMatch: false,
  },
  {
    name: 'av1in-gif-palette',
    input: 'clip720_av1.webm',
    out: 'out.gif',
    tailArgs: ['-map', '0:V:0', '-an', '-c:v', 'gif', '-vf', 'fps=15,scale=480:-2,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1'],
    strictByteMatch: true,
  },
];

// ---------------------------------------------------------------------------------------
// Execution helpers
// ---------------------------------------------------------------------------------------

const executablePath = detectChromeExecutable(options['executable-path']);
const browser = await chromium.launch(executablePath ? { executablePath } : {});
let page: Page | undefined;

const recreatePage = async () => {
  if (page && !page.isClosed()) await page.close().catch(() => {});
  page = await browser.newPage();
  page.on('pageerror', err => console.error('PAGEERROR:', String(err).slice(0, 200)));
  page.on('crash', () => console.error('PAGE CRASHED'));
};

const resetPage = async () => {
  if (!page || page.isClosed()) await recreatePage();
  try {
    await page!.goto(baseUrl);
    await page!.waitForFunction(() => window.ready === true);
  } catch {
    await recreatePage();
    await page!.goto(baseUrl);
    await page!.waitForFunction(() => window.ready === true);
  }
};

const allRuns: RecordedRun[] = [];
const cliThreadBoundaries: MaxBoundary[] = [];
const cliFilterBoundaries: MaxBoundary[] = [];
const coreCapBoundaries: MaxBoundary[] = [];
const hybridBoundaries: MaxBoundary[] = [];
const svtav1Runs: RecordedRun[] = [];
const perfSummary: PerfSummaryRow[] = [];

let runsSincePageReset = 0;

const runOnce = async (
  phase: Phase,
  label: string,
  spec: RunSpec,
  expectedMinBytes?: number,
): Promise<RecordedRun> => {
  if (!page || page.isClosed() || runsSincePageReset >= 40) {
    await resetPage();
    runsSincePageReset = 0;
  }
  let raw: RawRunResult;
  let crashed = false;
  try {
    raw = await page!.evaluate(s => window.runCase(s), spec);
    runsSincePageReset++;
  } catch (err) {
    crashed = true;
    raw = {
      outcome: 'failed',
      exitCode: -1,
      seconds: 0,
      bytes: 0,
      peakThreads: 0,
      totalSpawns: 0,
      failedSpawns: 0,
      threadHints: [],
      errors: [String(err).slice(0, 250)],
    };
    await resetPage();
    runsSincePageReset = 0;
  }

  let outcome: Outcome = crashed ? 'crashed' : raw.outcome;
  if (outcome === 'ok' && (raw.failedSpawns > 0 || (expectedMinBytes !== undefined && raw.bytes < expectedMinBytes))) {
    outcome = 'corrupted';
  }

  const record: RecordedRun = {
    ...raw,
    outcome,
    phase,
    label,
    fakeCores: spec.fakeCores,
    setThreads: spec.setThreads ?? null,
    inputName: spec.inputName,
    args: spec.args,
  };
  allRuns.push(record);
  console.log(JSON.stringify({
    phase,
    label,
    outcome: record.outcome,
    sec: record.seconds,
    peak: record.peakThreads,
    failSpawns: record.failedSpawns,
    bytes: record.bytes,
    ...(record.threadHints.length > 0 ? { hints: record.threadHints.slice(0, 2) } : {}),
    ...(record.errors.length > 0 ? { err: record.errors[record.errors.length - 1] } : {}),
  }));
  return record;
};

/**
 * Find the exact maximum integer value in `steps` (plus binary search between the highest working
 * step and the lowest failing step) that completes cleanly with zero pool-exhaustion failures.
 */
const findExactMaximum = async (
  name: string,
  mode: string,
  steps: number[],
  testValue: (v: number, baselineBytes?: number) => Promise<RecordedRun>,
): Promise<MaxBoundary> => {
  const cache = new Map<number, RecordedRun>();
  let baselineBytes: number | null = null;
  let lastOk: number | null = null;
  let firstFail: number | null = null;

  const evalVal = async (v: number): Promise<RecordedRun> => {
    const existing = cache.get(v);
    if (existing) return existing;
    const minBytes = baselineBytes !== null ? Math.floor(baselineBytes * 0.5) : undefined;
    const run = await testValue(v, minBytes);
    cache.set(v, run);
    if (baselineBytes === null && run.outcome === 'ok') baselineBytes = run.bytes;
    return run;
  };

  for (const step of steps) {
    const run = await evalVal(step);
    if (run.outcome === 'ok') {
      lastOk = step;
    } else {
      firstFail = step;
      break;
    }
  }

  // Binary search between lastOk and firstFail for the exact integer maximum.
  if (lastOk !== null && firstFail !== null && firstFail - lastOk > 1) {
    let lo = lastOk;
    let hi = firstFail;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const run = await evalVal(mid);
      if (run.outcome === 'ok') {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lastOk = lo;
    firstFail = hi;
  }

  const okRun = lastOk !== null ? cache.get(lastOk) : undefined;
  const failRun = firstFail !== null ? cache.get(firstFail) : undefined;

  return {
    name,
    mode,
    maxWorking: lastOk,
    firstFailing: firstFail,
    peakAtMax: okRun?.peakThreads ?? null,
    peakAtFail: failRun?.peakThreads ?? null,
    failOutcome: failRun?.outcome ?? null,
    failReason: failRun
      ? (failRun.failedSpawns > 0
        ? `pool exhausted (${failRun.failedSpawns} EAGAIN, outcome=${failRun.outcome})`
        : (failRun.errors[failRun.errors.length - 1] ?? failRun.outcome))
      : null,
    baselineBytes,
  };
};

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
};

// ---------------------------------------------------------------------------------------
// Main test execution
// ---------------------------------------------------------------------------------------

try {
  await resetPage();
  const isolated = await page!.evaluate(() => globalThis.crossOriginIsolated);
  const realCores = await page!.evaluate(() => navigator.hardwareConcurrency);
  if (!isolated) {
    console.error('Page is not cross-origin isolated; multi-threaded core cannot run.');
    process.exit(1);
  }
  console.log(`Environment: hostCPUs=${cpus().length} (${cpus()[0]?.model ?? 'unknown'}), browser hardwareConcurrency=${realCores}, isolated=${isolated}`);

  // Generate deterministic test fixtures
  const needsExtraFixtures = selectedPhases.includes('cli-threads')
    || selectedPhases.includes('cli-filters')
    || selectedPhases.includes('core-cap')
    || selectedPhases.includes('hybrid');

  const neededFixtures = [
    {
      name: 'clip720.mp4',
      needed: true,
      args: [
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', 'clip720.mp4',
      ],
    },
    {
      name: 'clip1080.mp4',
      needed: needsExtraFixtures,
      args: [
        '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=0.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', 'clip1080.mp4',
      ],
    },
    {
      name: 'clip720_av1.webm',
      needed: needsExtraFixtures,
      args: [
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=0.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.5',
        '-c:v', 'libaom-av1', '-usage', 'realtime', '-cpu-used', '8', '-crf', '34', '-b:v', '0', '-row-mt', '1', '-pix_fmt', 'yuv420p',
        '-c:a', 'libopus', '-b:a', '96k', 'clip720_av1.webm',
      ],
    },
    {
      name: 'bench720.mp4',
      needed: selectedPhases.includes('perf'),
      args: [
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=2,noise=alls=6:allf=t',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', 'bench720.mp4',
      ],
    },
  ];

  for (const fixture of neededFixtures) {
    if (!fixture.needed) continue;
    await resetPage();
    const len = await page!.evaluate(([a, o]: [string[], string]) => window.generateFixture(a, o), [fixture.args, fixture.name] as [string[], string]);
    console.log(`Generated ${fixture.name}: ${len} bytes`);
  }
  await resetPage();
  runsSincePageReset = 0;

  // ---------------------------------------------------------------------------
  // Phase 1: Exact maximum `-threads <T>` per encoder
  // ---------------------------------------------------------------------------
  if (selectedPhases.includes('cli-threads')) {
    console.log('\n=== PHASE 1: Maximum working -threads <T> per encoder ===');
    const CLI_THREAD_ENCODERS = ENCODERS.filter(e =>
      ['libx264-veryfast', 'libx264-medium', 'libx264rgb', 'libx265-veryfast', 'libx265-medium',
        'libvpx-vp9', 'libvpx', 'libaom-av1', 'mpeg4', 'libtheora', 'ffv1', 'prores_ks'].includes(e.name),
    );

    // 1A: Core max_threads=4, ONLY -threads T (no -filter_threads flag)
    for (const enc of CLI_THREAD_ENCODERS) {
      const bCore4 = await findExactMaximum(
        enc.name,
        'core=4, -threads T (no -filter_threads)',
        [4, 8, 12, 16, 24, 32],
        (t, minBytes) => runOnce('cli-threads', `${enc.name}:core4:-threads=${t}`, {
          fakeCores: 32,
          setThreads: 4,
          inputUrl: '/fixtures/clip720.mp4',
          inputName: 'clip720.mp4',
          args: encoderArgs(enc, 'clip720.mp4', ['-threads', String(t)]),
          outName: enc.out,
          timeoutMs,
        }, minBytes),
      );
      cliThreadBoundaries.push(bCore4);
    }

    // 1B: Core max_threads=4 + -filter_threads 4 -filter_complex_threads 4, varying -threads T
    for (const enc of CLI_THREAD_ENCODERS) {
      const bCore4Flt4 = await findExactMaximum(
        enc.name,
        'core=4, -threads T + -filter[_complex]_threads 4',
        [4, 8, 12, 16, 24, 32, 40],
        (t, minBytes) => runOnce('cli-threads', `${enc.name}:core4_flt4:-threads=${t}`, {
          fakeCores: 32,
          setThreads: 4,
          inputUrl: '/fixtures/clip720.mp4',
          inputName: 'clip720.mp4',
          args: encoderArgs(enc, 'clip720.mp4', ['-threads', String(t), '-filter_threads', '4', '-filter_complex_threads', '4']),
          outName: enc.out,
          timeoutMs,
        }, minBytes),
      );
      cliThreadBoundaries.push(bCore4Flt4);
    }

    // 1C: Core max_threads=32 (simulated 32-core desktop) + -filter_threads 4, varying -threads T
    for (const enc of CLI_THREAD_ENCODERS) {
      const bCore32 = await findExactMaximum(
        enc.name,
        'core=32, -threads T + -filter[_complex]_threads 4',
        [4, 8, 12, 16, 24, 32],
        (t, minBytes) => runOnce('cli-threads', `${enc.name}:core32_flt4:-threads=${t}`, {
          fakeCores: 32,
          setThreads: 32,
          inputUrl: '/fixtures/clip720.mp4',
          inputName: 'clip720.mp4',
          args: encoderArgs(enc, 'clip720.mp4', ['-threads', String(t), '-filter_threads', '4', '-filter_complex_threads', '4']),
          outName: enc.out,
          timeoutMs,
        }, minBytes),
      );
      cliThreadBoundaries.push(bCore32);
    }

    // 1D: Worst-case 1080p scale + AV1 dav1d input with core=4 + -filter_threads 4 + -threads T
    const worstCaseEncoders = [
      { name: '1080p-scale-x264-aac', input: 'clip1080.mp4', out: 'out.mp4', tail: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=1280:-2', '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'] },
      { name: '1080p-scale-x265-aac', input: 'clip1080.mp4', out: 'out.mp4', tail: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=1280:-2', '-c:v', 'libx265', '-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k'] },
      { name: 'av1in-scale-x264-aac', input: 'clip720_av1.webm', out: 'out.mp4', tail: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=640:-2', '-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'] },
      { name: 'av1in-scale-x265-aac', input: 'clip720_av1.webm', out: 'out.mp4', tail: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=640:-2', '-c:v', 'libx265', '-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k'] },
    ];
    for (const wc of worstCaseEncoders) {
      const b = await findExactMaximum(
        wc.name,
        'core=4, -threads T + -filter[_complex]_threads 4',
        [4, 8, 12, 16, 24, 32],
        (t, minBytes) => runOnce('cli-threads', `${wc.name}:core4_flt4:-threads=${t}`, {
          fakeCores: 32,
          setThreads: 4,
          inputUrl: `/fixtures/${wc.input}`,
          inputName: wc.input,
          args: ['-i', wc.input, '-threads', String(t), '-filter_threads', '4', '-filter_complex_threads', '4', ...wc.tail, wc.out],
          outName: wc.out,
          timeoutMs,
        }, minBytes),
      );
      cliThreadBoundaries.push(b);
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Exact maximum `-filter_threads` & `-filter_complex_threads`
  // ---------------------------------------------------------------------------
  if (selectedPhases.includes('cli-filters')) {
    console.log('\n=== PHASE 2: Maximum working -filter_threads / -filter_complex_threads <F> ===');
    // 2A: Core capped at 4, encoder at -threads 4, varying -filter_threads / -filter_complex_threads
    for (const pipe of FILTER_PIPELINES) {
      const bCore4 = await findExactMaximum(
        pipe.name,
        'core=4, -threads 4, -filter[_complex]_threads F',
        [4, 8, 12, 16, 24, 32, 48],
        (f, minBytes) => runOnce('cli-filters', `${pipe.name}:core4:-filter_threads=${f}`, {
          fakeCores: 32,
          setThreads: 4,
          inputUrl: `/fixtures/${pipe.input}`,
          inputName: pipe.input,
          args: ['-i', pipe.input, '-threads', '4', '-filter_threads', String(f), '-filter_complex_threads', String(f), ...pipe.tailArgs, pipe.out],
          outName: pipe.out,
          timeoutMs,
        }, minBytes),
      );
      cliFilterBoundaries.push(bCore4);
    }

    // 2B: Core uncapped (32 simulated cores), encoder at -threads 4, varying -filter_threads
    for (const pipe of FILTER_PIPELINES) {
      const bCore32 = await findExactMaximum(
        pipe.name,
        'core=32, -threads 4, -filter[_complex]_threads F',
        [4, 8, 12, 16, 24, 32],
        (f, minBytes) => runOnce('cli-filters', `${pipe.name}:core32:-filter_threads=${f}`, {
          fakeCores: 32,
          setThreads: 32,
          inputUrl: `/fixtures/${pipe.input}`,
          inputName: pipe.input,
          args: ['-i', pipe.input, '-threads', '4', '-filter_threads', String(f), '-filter_complex_threads', String(f), ...pipe.tailArgs, pipe.out],
          outName: pipe.out,
          timeoutMs,
        }, minBytes),
      );
      cliFilterBoundaries.push(bCore32);
    }

    // 2C: Joint sweep where BOTH -threads AND -filter_threads / -filter_complex_threads = K (core=4)
    for (const pipe of FILTER_PIPELINES.slice(0, 5)) {
      const bJoint = await findExactMaximum(
        pipe.name,
        'core=4, -threads K + -filter[_complex]_threads K',
        [4, 8, 12, 16, 24, 32],
        (k, minBytes) => runOnce('cli-filters', `${pipe.name}:core4:joint=${k}`, {
          fakeCores: 32,
          setThreads: 4,
          inputUrl: `/fixtures/${pipe.input}`,
          inputName: pipe.input,
          args: ['-i', pipe.input, '-threads', String(k), '-filter_threads', String(k), '-filter_complex_threads', String(k), ...pipe.tailArgs, pipe.out],
          outName: pipe.out,
          timeoutMs,
        }, minBytes),
      );
      cliFilterBoundaries.push(bJoint);
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 3: Exact maximum `ffmpeg.load({ threads: N })` (NO CLI thread flags)
  // ---------------------------------------------------------------------------
  if (selectedPhases.includes('core-cap')) {
    console.log('\n=== PHASE 3: Maximum working load({ threads: N }) (no CLI flags, simulated 32-core CPU) ===');
    for (const enc of ENCODERS) {
      const b = await findExactMaximum(
        enc.name,
        'load({ threads: N }), no CLI flags',
        [4, 8, 12, 16, 24, 32],
        (n, minBytes) => runOnce('core-cap', `${enc.name}:loadThreads=${n}`, {
          fakeCores: 32,
          setThreads: n,
          inputUrl: '/fixtures/clip720.mp4',
          inputName: 'clip720.mp4',
          args: encoderArgs(enc, 'clip720.mp4'),
          outName: enc.out,
          timeoutMs,
        }, minBytes),
      );
      coreCapBoundaries.push(b);
    }

    // Worst-case pipelines with load({ threads: N }) and NO CLI thread flags
    for (const pipe of FILTER_PIPELINES) {
      const b = await findExactMaximum(
        `pipeline:${pipe.name}`,
        'load({ threads: N }), no CLI flags',
        [4, 6, 8, 10, 12, 16],
        (n, minBytes) => runOnce('core-cap', `pipeline:${pipe.name}:loadThreads=${n}`, {
          fakeCores: 32,
          setThreads: n,
          inputUrl: `/fixtures/${pipe.input}`,
          inputName: pipe.input,
          args: ['-i', pipe.input, ...pipe.tailArgs, pipe.out],
          outName: pipe.out,
          timeoutMs,
        }, minBytes),
      );
      coreCapBoundaries.push(b);
    }

    // Worst-case AV1 input -> SVT-AV1 lp=1 + scale + Opus
    const bAv1Svt = await findExactMaximum(
      'pipeline:av1in-scale-svtav1-lp1-opus',
      'load({ threads: N }), no CLI flags',
      [4, 6, 8, 10, 12, 16],
      (n, minBytes) => runOnce('core-cap', `pipeline:av1in-scale-svtav1-lp1:loadThreads=${n}`, {
        fakeCores: 32,
        setThreads: n,
        inputUrl: '/fixtures/clip720_av1.webm',
        inputName: 'clip720_av1.webm',
        args: ['-i', 'clip720_av1.webm', '-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=640:-2', '-c:v', 'libsvtav1', '-crf', '35', '-preset', '10', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k', 'out.webm'],
        outName: 'out.webm',
        timeoutMs,
      }, minBytes),
    );
    coreCapBoundaries.push(bAv1Svt);
  }

  // ---------------------------------------------------------------------------
  // Phase 4: Hybrid (`load({ threads: N })` + filter-only limit `-filter_threads 4`)
  // ---------------------------------------------------------------------------
  if (selectedPhases.includes('hybrid')) {
    console.log('\n=== PHASE 4: Hybrid — load({ threads: N }) + ONLY -filter_threads 4 -filter_complex_threads 4 (no -threads flag) ===');
    const filterOnlyFlags = ['-filter_threads', '4', '-filter_complex_threads', '4'];

    const hybridEncoders = ENCODERS.filter(e =>
      ['libx264-veryfast', 'libx264-medium', 'libx265-veryfast', 'libx265-medium', 'libvpx-vp9', 'libaom-av1', 'libsvtav1-lp1'].includes(e.name),
    );
    for (const enc of hybridEncoders) {
      const b = await findExactMaximum(
        enc.name,
        'load({ threads: N }) + -filter[_complex]_threads 4 only',
        [4, 8, 10, 12, 14, 16],
        (n, minBytes) => runOnce('hybrid', `${enc.name}:hybrid_flt4:loadThreads=${n}`, {
          fakeCores: 32,
          setThreads: n,
          inputUrl: '/fixtures/clip720.mp4',
          inputName: 'clip720.mp4',
          args: encoderArgs(enc, 'clip720.mp4', filterOnlyFlags),
          outName: enc.out,
          timeoutMs,
        }, minBytes),
      );
      hybridBoundaries.push(b);
    }

    for (const pipe of FILTER_PIPELINES) {
      const b = await findExactMaximum(
        `pipeline:${pipe.name}`,
        'load({ threads: N }) + -filter[_complex]_threads 4 only',
        [4, 8, 10, 12, 14, 16],
        (n, minBytes) => runOnce('hybrid', `pipeline:${pipe.name}:hybrid_flt4:loadThreads=${n}`, {
          fakeCores: 32,
          setThreads: n,
          inputUrl: `/fixtures/${pipe.input}`,
          inputName: pipe.input,
          args: ['-i', pipe.input, ...filterOnlyFlags, ...pipe.tailArgs, pipe.out],
          outName: pipe.out,
          timeoutMs,
        }, minBytes),
      );
      hybridBoundaries.push(b);
    }

    const bHybridAv1Svt = await findExactMaximum(
      'pipeline:av1in-scale-svtav1-lp1-opus',
      'load({ threads: N }) + -filter[_complex]_threads 4 only',
      [4, 8, 10, 12, 14, 16],
      (n, minBytes) => runOnce('hybrid', `pipeline:av1in-scale-svtav1-lp1:hybrid_flt4:loadThreads=${n}`, {
        fakeCores: 32,
        setThreads: n,
        inputUrl: '/fixtures/clip720_av1.webm',
        inputName: 'clip720_av1.webm',
        args: ['-i', 'clip720_av1.webm', ...filterOnlyFlags, '-map', '0:V:0', '-map', '0:a:0?', '-vf', 'scale=640:-2', '-c:v', 'libsvtav1', '-crf', '35', '-preset', '10', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k', 'out.webm'],
        outName: 'out.webm',
        timeoutMs,
      }, minBytes),
    );
    hybridBoundaries.push(bHybridAv1Svt);
  }

  // ---------------------------------------------------------------------------
  // Phase 5: SVT-AV1 `lp` parameter sweep
  // ---------------------------------------------------------------------------
  if (selectedPhases.includes('svtav1')) {
    console.log('\n=== PHASE 5: SVT-AV1 lp parameter sweep ===');
    for (const coreCap of [4, 8]) {
      for (const lp of [1, 2, 3, 4, 6, 8, 'none'] as const) {
        const params = lp === 'none' ? [] : ['-svtav1-params', `lp=${lp}`];
        const run = await runOnce('svtav1', `svtav1:core=${coreCap}:lp=${lp}`, {
          fakeCores: 16,
          setThreads: coreCap,
          inputUrl: '/fixtures/clip720.mp4',
          inputName: 'clip720.mp4',
          args: ['-i', 'clip720.mp4', '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'libsvtav1', '-crf', '35', '-preset', '10', ...params, '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k', 'out.webm'],
          outName: 'out.webm',
          timeoutMs,
        });
        svtav1Runs.push(run);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 6: Performance & encoder thread-selection benchmark (2s 720p clip)
  // ---------------------------------------------------------------------------
  if (selectedPhases.includes('perf')) {
    console.log('\n=== PHASE 6: Performance comparison (bench720.mp4, 2s 720p) ===');
    const PERF_ENCODERS: EncoderDef[] = [
      { name: 'libx264-medium', args: ['-c:v', 'libx264', '-crf', '23', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
      { name: 'libx264-veryfast', args: ['-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
      { name: 'libx265-veryfast', args: ['-c:v', 'libx265', '-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
      { name: 'libvpx-vp9', args: ['-c:v', 'libvpx-vp9', '-crf', '31', '-b:v', '0', '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k'], out: 'out.webm', hasAudio: true },
      { name: 'libaom-av1', args: ['-c:v', 'libaom-av1', '-usage', 'realtime', '-cpu-used', '8', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '96k'], out: 'out.webm', hasAudio: true },
      { name: 'mpeg4', args: ['-c:v', 'mpeg4', '-q:v', '3', '-c:a', 'aac', '-b:a', '128k'], out: 'out.mp4', hasAudio: true },
      { name: 'gif', args: ['-c:v', 'gif', '-vf', 'fps=15,scale=480:-2,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1'], out: 'out.gif', hasAudio: false },
    ];

    const variants: { name: string; fakeCores: number | 'real'; setThreads: number | null; cli: string[] }[] = [
      { name: 'core=default(4) + cli -threads 4 -filter_threads 4 (current)', fakeCores: 16, setThreads: null, cli: ['-threads', '4', '-filter_threads', '4', '-filter_complex_threads', '4'] },
      { name: 'core=default(4), no cli flags', fakeCores: 16, setThreads: null, cli: [] },
      { name: 'core=1, no cli flags', fakeCores: 16, setThreads: 1, cli: [] },
      { name: 'core=2, no cli flags', fakeCores: 16, setThreads: 2, cli: [] },
      { name: 'core=4 + cli -threads 8 -filter_threads 4', fakeCores: 16, setThreads: 4, cli: ['-threads', '8', '-filter_threads', '4', '-filter_complex_threads', '4'] },
      { name: 'core=8 + cli -filter_threads 4 (no -threads)', fakeCores: 16, setThreads: 8, cli: ['-filter_threads', '4', '-filter_complex_threads', '4'] },
      { name: 'core=8, no cli flags', fakeCores: 16, setThreads: 8, cli: [] },
    ];

    for (const v of variants) {
      for (const enc of PERF_ENCODERS) {
        const rounds: RecordedRun[] = [];
        for (let r = 0; r < perfRounds; r++) {
          const run = await runOnce('perf', `${enc.name}:${v.name}:r${r + 1}`, {
            fakeCores: v.fakeCores,
            setThreads: v.setThreads,
            inputUrl: '/fixtures/bench720.mp4',
            inputName: 'bench720.mp4',
            args: encoderArgs(enc, 'bench720.mp4', v.cli),
            outName: enc.out,
            timeoutMs: Math.max(timeoutMs, 120_000),
          });
          rounds.push(run);
          if (run.outcome !== 'ok') break;
        }
        const okRounds = rounds.filter(r => r.outcome === 'ok');
        perfSummary.push({
          encoder: enc.name,
          variant: v.name,
          fakeCores: v.fakeCores,
          setThreads: v.setThreads,
          medianSeconds: okRounds.length > 0 ? median(okRounds.map(r => r.seconds)) : 0,
          runsSeconds: rounds.map(r => r.seconds),
          peakThreads: Math.max(0, ...rounds.map(r => r.peakThreads)),
          bytes: okRounds[0]?.bytes ?? 0,
          outcome: rounds.every(r => r.outcome === 'ok') ? 'ok' : (rounds.find(r => r.outcome !== 'ok')?.outcome ?? 'failed'),
          threadHints: rounds[0]?.threadHints ?? [],
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Print summary tables & optionally save JSON
  // ---------------------------------------------------------------------------
  const printBoundaryTable = (title: string, rows: MaxBoundary[]) => {
    if (rows.length === 0) return;
    console.log(`\n### ${title}`);
    console.log('| Workload | Mode | Max Working | Peak @ Max | First Failing | Peak @ Fail | Failure Mode |');
    console.log('| --- | --- | ---: | ---: | ---: | ---: | --- |');
    for (const r of rows) {
      console.log(`| ${r.name} | ${r.mode} | ${r.maxWorking ?? 'none'} | ${r.peakAtMax ?? '-'} / 64 | ${r.firstFailing ?? 'none (≥max tested)'} | ${r.peakAtFail ?? '-'} / 64 | ${r.failReason ?? '-'} |`);
    }
  };

  printBoundaryTable('Phase 1: Maximum working -threads <T>', cliThreadBoundaries);
  printBoundaryTable('Phase 2: Maximum working -filter_threads / -filter_complex_threads <F>', cliFilterBoundaries);
  printBoundaryTable('Phase 3: Maximum working load({ threads: N }) (no CLI flags)', coreCapBoundaries);
  printBoundaryTable('Phase 4: Hybrid load({ threads: N }) + -filter[_complex]_threads 4 only', hybridBoundaries);

  if (svtav1Runs.length > 0) {
    console.log('\n### Phase 5: SVT-AV1 lp sweep');
    console.log('| Label | Outcome | Time (s) | Peak Threads | Failed Spawns | Bytes |');
    console.log('| --- | --- | ---: | ---: | ---: | ---: |');
    for (const r of svtav1Runs) {
      console.log(`| ${r.label} | ${r.outcome} | ${r.seconds} | ${r.peakThreads} / 64 | ${r.failedSpawns} | ${r.bytes} |`);
    }
  }

  if (perfSummary.length > 0) {
    console.log('\n### Phase 6: Performance comparison (bench720.mp4)');
    console.log('| Encoder | Variant | Outcome | Median (s) | Peak Threads | Bytes | Hints |');
    console.log('| --- | --- | --- | ---: | ---: | ---: | --- |');
    for (const p of perfSummary) {
      console.log(`| ${p.encoder} | ${p.variant} | ${p.outcome} | ${p.medianSeconds} | ${p.peakThreads} / 64 | ${p.bytes} | ${p.threadHints.slice(0, 2).join('; ')} |`);
    }
  }

  if (options.json) {
    const outPath = resolve(options.json);
    const report = {
      timestamp: new Date().toISOString(),
      environment: {
        cpuModel: cpus()[0]?.model ?? 'unknown',
        cpuCount: cpus().length,
        nodeVersion: process.version,
        browserHardwareConcurrency: realCores,
        crossOriginIsolated: isolated,
        pthreadPoolSize: 64,
      },
      phases: selectedPhases,
      cliThreadBoundaries,
      cliFilterBoundaries,
      coreCapBoundaries,
      hybridBoundaries,
      svtav1Runs,
      perfSummary,
      runs: allRuns,
    };
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`\nWrote JSON results to ${outPath}`);
  }
} finally {
  await browser.close();
  server.close();
}
