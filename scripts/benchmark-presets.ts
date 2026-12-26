#!/usr/bin/env node
/**
 * Benchmarks libx264 and libx265 CRF presets against this repository's vendored FFmpeg
 * WebAssembly cores (vendor/ffmpeg-core/{mt,jspi,st}) in Chromium via Playwright, measuring
 * wall-clock encode time, output size, bitrate, PSNR, and VMAF (via native FFmpeg's libvmaf
 * filter).
 *
 * Usage:
 *   node scripts/benchmark-presets.ts [input-video] [options]
 *
 * Options:
 *   --core <mt|jspi|st>       Vendored WASM core to benchmark (default: mt)
 *   --encoders <list>         Comma-separated encoders: libx264,libx265 (default: both on mt, libx264 on jspi/st)
 *   --presets <list>          Comma-separated presets (default: encoder preset ladder)
 *   --crf <n>                 Override CRF for all runs (defaults: 23 for libx264, 28 for libx265)
 *   --threads <n>             -threads value for mt core (default: 4, matching videoThreadArgs())
 *   --fixture <standard|grainy>  Built-in 6 s 720p fixture when [input-video] is omitted (default: standard)
 *   --timeout <s>             Per-encode timeout in seconds (default: 600)
 *   --keep <dir>              Save encoded outputs (and generated fixture) in <dir>
 *   --json <path>             Write structured JSON results to <path>
 *   --markdown <path>         Write a Markdown summary table to <path>
 *   --ffmpeg <path>           Path to native ffmpeg binary with libvmaf (default: ffmpeg on PATH)
 *   --executable-path <path>  Path to Chrome/Chromium binary
 *
 * If [input-video] is omitted, a deterministic 6 s 1280x720 30 fps multi-scene test clip
 * (animated gradients, zooming fractal, scrolling test pattern + fades) is generated with
 * native FFmpeg. Nothing in the repository is modified unless --json, --markdown, or --keep
 * points inside it.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { chooseNames, positiveNumber, serveDirectory } from './shared.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type CoreKind = 'mt' | 'jspi' | 'st';
type EncoderName = 'libx264' | 'libx265';
type FixtureKind = 'standard' | 'grainy';

const ALL_CORES: CoreKind[] = ['mt', 'jspi', 'st'];
const ALL_ENCODERS: EncoderName[] = ['libx264', 'libx265'];
const ALL_FIXTURES: FixtureKind[] = ['standard', 'grainy'];
const ALL_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'] as const;

const DEFAULT_PRESETS: Record<EncoderName, readonly string[]> = {
  libx264: ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'],
  libx265: ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'],
};

const DEFAULT_CRF: Record<EncoderName, number> = {
  libx264: 23,
  libx265: 28,
};

interface InputInfo {
  source: string;
  generated: boolean;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frames: number;
  sizeBytes: number;
  bitrateKbps: number;
}

interface QualityMetrics {
  psnrDb: number | null;
  vmafMean: number | null;
  vmafHarmonicMean: number | null;
  vmafP05: number | null;
  vmafMin: number | null;
}

interface BenchmarkRow {
  core: CoreKind;
  encoder: EncoderName;
  crf: number;
  preset: string;
  threads: number | null;
  status: 'ok' | 'failed' | 'timeout' | 'skipped';
  error?: string;
  encodeSeconds: number | null;
  realtimeFactor: number | null;
  outputBytes: number | null;
  bitrateKbps: number | null;
  psnrDb: number | null;
  vmafMean: number | null;
  vmafHarmonicMean: number | null;
  vmafP05: number | null;
  vmafMin: number | null;
}

interface BenchmarkReport {
  timestamp: string;
  environment: {
    cpuModel: string;
    cpuCount: number;
    nodeVersion: string;
    core: CoreKind;
    threads: number | null;
    nativeFfmpegVersion: string | null;
    hasLibvmaf: boolean;
  };
  input: InputInfo;
  results: BenchmarkRow[];
}

declare global {
  interface Window {
    ready?: boolean;
    initCore(coreJs: string, coreWasm: string, inputUrl: string, inputName: string): Promise<{ ok: boolean; inputBytes: number }>;
    encodePreset(args: string[], outName: string): Promise<{ code: number; elapsedMs: number; bytes: number; errorTail: string }>;
  }
}

// ---------------------------------------------------------------------------------------
// Options & native FFmpeg discovery
// ---------------------------------------------------------------------------------------

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    core: { type: 'string', default: 'mt' },
    encoders: { type: 'string' },
    presets: { type: 'string' },
    crf: { type: 'string' },
    threads: { type: 'string', default: '4' },
    fixture: { type: 'string', default: 'standard' },
    timeout: { type: 'string', default: '600' },
    keep: { type: 'string' },
    json: { type: 'string' },
    markdown: { type: 'string' },
    ffmpeg: { type: 'string' },
    'executable-path': { type: 'string' },
  },
});

const core = options.core as CoreKind;
if (!ALL_CORES.includes(core)) {
  console.error(`--core must be one of: ${ALL_CORES.join(', ')}`);
  process.exit(1);
}

const fixtureKind = options.fixture as FixtureKind;
if (!ALL_FIXTURES.includes(fixtureKind)) {
  console.error(`--fixture must be one of: ${ALL_FIXTURES.join(', ')}`);
  process.exit(1);
}

const defaultEncoders: EncoderName[] = core === 'mt' ? ['libx264', 'libx265'] : ['libx264'];
const encoders = (options.encoders
  ? chooseNames('--encoders', [...ALL_ENCODERS], options.encoders)
  : defaultEncoders) as EncoderName[];

const requestedPresets = options.presets
  ? chooseNames('--presets', [...ALL_PRESETS], options.presets)
  : null;

const crfOverride = options.crf !== undefined
  ? positiveNumber('--crf', options.crf, { integer: true })
  : null;
const threads = core === 'mt' ? positiveNumber('--threads', options.threads, { integer: true }) : null;
const timeoutMs = positiveNumber('--timeout', options.timeout) * 1000;

/** Locate a working native ffmpeg binary (explicit flag, PATH, or ~/.local/bin/ffmpeg). */
const resolveNativeBinary = (explicit: string | undefined, name: 'ffmpeg' | 'ffprobe'): string | null => {
  const candidates = [
    explicit,
    name,
    join(homedir(), '.local', 'bin', name),
  ].filter((c): c is string => Boolean(c));

  for (const bin of candidates) {
    const check = spawnSync(bin, ['-version'], { encoding: 'utf8' });
    if (check.status === 0) return bin;
  }
  return null;
};

const nativeFfmpeg = resolveNativeBinary(options.ffmpeg, 'ffmpeg');
const nativeFfprobe = resolveNativeBinary(
  options.ffmpeg ? join(dirname(options.ffmpeg), 'ffprobe') : undefined,
  'ffprobe',
);

const nativeFfmpegVersion = nativeFfmpeg
  ? (spawnSync(nativeFfmpeg, ['-version'], { encoding: 'utf8' }).stdout.split('\n')[0]?.trim() ?? null)
  : null;

const hasLibvmaf = nativeFfmpeg !== null
  && /\blibvmaf\b/.test(spawnSync(nativeFfmpeg, ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout);

if (!nativeFfmpeg) {
  console.error('Native ffmpeg is required to measure PSNR/VMAF (and generate the default fixture). Pass --ffmpeg <path> or put ffmpeg on PATH.');
  process.exit(1);
}
if (!hasLibvmaf) {
  console.error(`Native ffmpeg (${nativeFfmpeg}) does not include the libvmaf filter.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------
// Input video setup (provided file or deterministic 6 s 720p multi-scene fixture)
// ---------------------------------------------------------------------------------------

const workDir = mkdtempSync(join(tmpdir(), 'preset-benchmark-'));
process.on('exit', () => rmSync(workDir, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(130));

if (options.keep) mkdirSync(resolve(options.keep), { recursive: true });

const generateDefaultFixture = (destPath: string, kind: FixtureKind): void => {
  console.log(`Generating deterministic 6 s 1280x720 30 fps multi-scene reference clip (${kind})...`);
  const grain = kind === 'grainy' ? ',noise=alls=2:allf=t+u' : '';
  const filterComplex = [
    '[0:v]format=yuv420p[s0]',
    '[1:v]format=yuv420p[s1]',
    '[2:v]format=yuv420p[s2]',
    '[s0][s1]xfade=transition=fade:duration=0.5:offset=2.0[v01]',
    '[v01][s2]xfade=transition=fade:duration=0.5:offset=4.0,format=yuv420p[out]',
  ].join(';');

  const res = spawnSync(nativeFfmpeg, [
    '-hide_banner', '-y',
    // Scene 1: smooth animated color gradients (tests banding, trellis, flat detail)
    '-f', 'lavfi', '-i', `gradients=s=1280x720:r=30:d=2.5:speed=0.8:nb_colors=4:seed=42${grain}`,
    // Scene 2: zooming Mandelbrot fractal (tests fine spatial detail + continuous motion)
    '-f', 'lavfi', '-i', `mandelbrot=s=1280x720:r=30:maxiter=120:start_scale=2.5:end_scale=0.08:outer=normalized_iteration_count,trim=duration=2.5,setpts=PTS-STARTPTS${grain}`,
    // Scene 3: scrolling high-contrast test pattern + fade-out (sharp edges, motion, weightp fades)
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=2.0,scroll=h=0.008:v=0.004,fade=t=out:st=1.4:d=0.6',
    '-filter_complex', filterComplex,
    '-map', '[out]',
    '-c:v', 'libx264', '-crf', '16', '-preset', 'fast', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    destPath,
  ], { encoding: 'utf8' });

  if (res.status !== 0) {
    console.error('Failed to generate default fixture:\n', res.stderr);
    process.exit(1);
  }
};

let inputPath: string;
let generatedFixture = false;
if (positionals[0]) {
  inputPath = resolve(positionals[0]);
  if (!existsSync(inputPath)) {
    console.error(`Input video not found: ${inputPath}`);
    process.exit(1);
  }
} else {
  const fixtureName = `fixture-720p-6s-${fixtureKind}.mp4`;
  inputPath = join(workDir, fixtureName);
  generateDefaultFixture(inputPath, fixtureKind);
  generatedFixture = true;
  if (options.keep) copyFileSync(inputPath, join(resolve(options.keep), fixtureName));
}

const probeInput = (filePath: string): InputInfo => {
  const sizeBytes = statSync(filePath).size;
  let width = 1280;
  let height = 720;
  let fps = 30;
  let durationSec = 6;
  let frames = 180;

  if (nativeFfprobe) {
    const res = spawnSync(nativeFfprobe, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,avg_frame_rate,nb_frames,duration:format=duration',
      '-of', 'json',
      filePath,
    ], { encoding: 'utf8' });
    if (res.status === 0) {
      const parsed = JSON.parse(res.stdout) as {
        streams?: Array<{ width?: number; height?: number; avg_frame_rate?: string; nb_frames?: string; duration?: string }>;
        format?: { duration?: string };
      };
      const stream = parsed.streams?.[0];
      if (stream?.width) width = stream.width;
      if (stream?.height) height = stream.height;
      if (stream?.avg_frame_rate && stream.avg_frame_rate.includes('/')) {
        const [num, den] = stream.avg_frame_rate.split('/').map(Number);
        if (num > 0 && den > 0) fps = Number((num / den).toFixed(3));
      }
      const dur = Number(stream?.duration ?? parsed.format?.duration);
      if (Number.isFinite(dur) && dur > 0) durationSec = Number(dur.toFixed(3));
      const nb = Number(stream?.nb_frames);
      frames = Number.isFinite(nb) && nb > 0 ? nb : Math.round(durationSec * fps);
    }
  }

  const bitrateKbps = Number(((sizeBytes * 8) / (durationSec * 1000)).toFixed(1));
  return {
    source: generatedFixture
      ? `generated 720p multi-scene fixture (${fixtureKind}: gradients + fractal + scrolling testsrc2 + fades)`
      : basename(filePath),
    generated: generatedFixture,
    width,
    height,
    fps,
    durationSec,
    frames,
    sizeBytes,
    bitrateKbps,
  };
};

const inputInfo = probeInput(inputPath);

// ---------------------------------------------------------------------------------------
// Quality measurement (PSNR + VMAF via native ffmpeg libvmaf)
// ---------------------------------------------------------------------------------------

const vmafThreads = Math.max(1, Math.min(cpus().length, 8));

const measureQuality = (distortedPath: string, referencePath: string, tag: string): QualityMetrics => {
  const vmafJsonPath = join(workDir, `vmaf-${tag}.json`);
  // Align frames by index (N) rather than container timestamps, normalize pixel format to yuv420p,
  // and compute both libvmaf and composite PSNR in a single decode pass.
  const filterGraph = [
    '[0:v]settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p,split=2[dist_vmaf][dist_psnr]',
    '[1:v]settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p,split=2[ref_vmaf][ref_psnr]',
    `[dist_vmaf][ref_vmaf]libvmaf=log_fmt=json:log_path=${vmafJsonPath}:n_threads=${vmafThreads}[out_vmaf]`,
    '[dist_psnr][ref_psnr]psnr[out_psnr]',
  ].join(';');

  const res = spawnSync(nativeFfmpeg, [
    '-hide_banner',
    '-i', distortedPath,
    '-i', referencePath,
    '-filter_complex', filterGraph,
    '-map', '[out_vmaf]',
    '-map', '[out_psnr]',
    '-fps_mode', 'passthrough',
    '-f', 'null', '-',
  ], { encoding: 'utf8' });

  let psnrDb: number | null = null;
  const psnrMatch = /average:([\d.]+|inf)/.exec(res.stderr);
  if (psnrMatch) {
    psnrDb = psnrMatch[1] === 'inf' ? 100 : Number(Number(psnrMatch[1]).toFixed(2));
  }

  let vmafMean: number | null = null;
  let vmafHarmonicMean: number | null = null;
  let vmafP05: number | null = null;
  let vmafMin: number | null = null;

  if (existsSync(vmafJsonPath)) {
    const parsed = JSON.parse(readFileSync(vmafJsonPath, 'utf8')) as {
      pooled_metrics?: { vmaf?: { mean?: number; harmonic_mean?: number; min?: number } };
      frames?: Array<{ metrics?: { vmaf?: number } }>;
    };
    const pooled = parsed.pooled_metrics?.vmaf;
    if (typeof pooled?.mean === 'number') vmafMean = Number(pooled.mean.toFixed(2));
    if (typeof pooled?.harmonic_mean === 'number') vmafHarmonicMean = Number(pooled.harmonic_mean.toFixed(2));
    if (typeof pooled?.min === 'number') vmafMin = Number(pooled.min.toFixed(2));

    const frameScores = (parsed.frames ?? [])
      .map(frame => frame.metrics?.vmaf)
      .filter((score): score is number => typeof score === 'number' && Number.isFinite(score))
      .sort((a, b) => a - b);
    if (frameScores.length > 0) {
      const idx = Math.floor(0.05 * (frameScores.length - 1));
      vmafP05 = Number(frameScores[idx].toFixed(2));
    }
    rmSync(vmafJsonPath, { force: true });
  }

  return { psnrDb, vmafMean, vmafHarmonicMean, vmafP05, vmafMin };
};

// ---------------------------------------------------------------------------------------
// Build temporary browser harness serving the vendored FFmpeg WASM core
// ---------------------------------------------------------------------------------------

const siteDir = join(workDir, 'site');
mkdirSync(siteDir, { recursive: true });

const coreJsName = core === 'jspi' ? 'ffmpeg-core-jspi.js' : 'ffmpeg-core.js';
const coreWasmName = core === 'jspi' ? 'ffmpeg-core-jspi.wasm' : 'ffmpeg-core.wasm';
const inputName = `input${extname(inputPath) || '.mp4'}`;

cpSync(join(repo, 'node_modules/@ffmpeg/ffmpeg/dist/esm'), join(siteDir, 'ffmpeg'), { recursive: true });
cpSync(join(repo, 'node_modules/@ffmpeg/util/dist/esm'), join(siteDir, 'util'), { recursive: true });
cpSync(join(repo, 'vendor/ffmpeg-core', core), join(siteDir, 'core'), { recursive: true });
copyFileSync(inputPath, join(siteDir, inputName));

const html = `<!doctype html>
<meta charset="utf-8">
<title>FFmpeg WASM preset benchmark</title>
<script type="module">
import { FFmpeg } from './ffmpeg/index.js';
import { toBlobURL } from './util/index.js';

let ffmpeg = null;
let logs = [];

window.initCore = async (coreJs, coreWasm, inputUrl, inName) => {
  ffmpeg = new FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    logs.push(message);
    if (logs.length > 200) logs.shift();
  });
  await ffmpeg.load({
    coreURL: await toBlobURL('core/' + coreJs, 'text/javascript'),
    wasmURL: await toBlobURL('core/' + coreWasm, 'application/wasm'),
  });
  const resp = await fetch(inputUrl);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  await ffmpeg.writeFile(inName, bytes);

  // Brief 3-frame warm-up so WASM/JIT startup doesn't skew the first preset.
  await ffmpeg.exec(['-i', inName, '-frames:v', '3', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-f', 'null', '-']);
  return { ok: true, inputBytes: bytes.length };
};

window.encodePreset = async (args, outName) => {
  logs = [];
  const started = performance.now();
  const code = await ffmpeg.exec(args);
  const elapsedMs = performance.now() - started;

  let bytes = 0;
  if (code === 0) {
    const data = await ffmpeg.readFile(outName);
    bytes = data.length;
    const blob = new Blob([data], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = outName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    await ffmpeg.deleteFile(outName);
  } else {
    try { await ffmpeg.deleteFile(outName); } catch {}
  }

  return {
    code,
    elapsedMs,
    bytes,
    errorTail: logs.slice(-8).join(' | '),
  };
};

window.ready = true;
</script>`;

writeFileSync(join(siteDir, 'index.html'), html);

const { url: siteUrl, close } = await serveDirectory(siteDir, { fallbackToIndex: false });

const executablePath = options['executable-path']
  ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

// ---------------------------------------------------------------------------------------
// Run benchmark matrix
// ---------------------------------------------------------------------------------------

const cpuList = cpus();
console.log(
  `Input: ${inputInfo.source} (${inputInfo.width}x${inputInfo.height} @ ${inputInfo.fps} fps, `
  + `${inputInfo.durationSec}s, ${(inputInfo.sizeBytes / 1024 / 1024).toFixed(2)} MB, ${inputInfo.bitrateKbps} kbps)`,
);
console.log(`Core: vendor/ffmpeg-core/${core}${threads !== null ? ` (-threads ${threads})` : ' (single-threaded)'} | CPU: ${cpuList[0]?.model ?? 'unknown'} (${cpuList.length} cores)`);

const browser = await chromium.launch(executablePath ? { executablePath } : {});
const page = await browser.newPage({ acceptDownloads: true });
page.setDefaultTimeout(timeoutMs);

const results: BenchmarkRow[] = [];

try {
  await page.goto(`${siteUrl}index.html`);
  await page.waitForFunction(() => window.ready === true);
  await page.evaluate(
    ([js, wasm, inUrl, inName]) => window.initCore(js, wasm, inUrl, inName),
    [coreJsName, coreWasmName, `${siteUrl}${inputName}`, inputName] as const,
  );

  for (const encoder of encoders) {
    const crf = crfOverride ?? DEFAULT_CRF[encoder];
    const presets = requestedPresets ?? [...DEFAULT_PRESETS[encoder]];

    if (encoder === 'libx265' && core !== 'mt') {
      for (const preset of presets) {
        results.push({
          core,
          encoder,
          crf,
          preset,
          threads,
          status: 'skipped',
          error: 'libx265 is only built into the multi-threaded (mt) core',
          encodeSeconds: null,
          realtimeFactor: null,
          outputBytes: null,
          bitrateKbps: null,
          psnrDb: null,
          vmafMean: null,
          vmafHarmonicMean: null,
          vmafP05: null,
          vmafMin: null,
        });
      }
      continue;
    }

    for (const preset of presets) {
      const tag = `${core}-${encoder}-crf${crf}-${preset}`;
      const outName = `${tag}.mp4`;
      const args = [
        '-i', inputName,
        ...(threads !== null ? ['-threads', String(threads)] : []),
        '-an',
        '-c:v', encoder,
        '-crf', String(crf),
        '-preset', preset,
        '-pix_fmt', 'yuv420p',
        ...(encoder === 'libx265' ? ['-tag:v', 'hvc1'] : []),
        outName,
      ];

      process.stdout.write(`Running ${encoder} CRF ${crf} preset=${preset} (${core})... `);

      const downloadPromise = page.waitForEvent('download', { timeout: timeoutMs }).catch(() => null);
      const runResult = await page.evaluate(
        ([ffmpegArgs, fileName]) => window.encodePreset(ffmpegArgs, fileName),
        [args, outName] as const,
      );

      if (runResult.code !== 0) {
        console.log(`FAILED (exit ${runResult.code})`);
        results.push({
          core,
          encoder,
          crf,
          preset,
          threads,
          status: 'failed',
          error: `exit ${runResult.code}: ${runResult.errorTail.slice(0, 180)}`,
          encodeSeconds: Number((runResult.elapsedMs / 1000).toFixed(2)),
          realtimeFactor: null,
          outputBytes: null,
          bitrateKbps: null,
          psnrDb: null,
          vmafMean: null,
          vmafHarmonicMean: null,
          vmafP05: null,
          vmafMin: null,
        });
        continue;
      }

      const download = await downloadPromise;
      if (!download) {
        console.log('TIMEOUT waiting for output download');
        results.push({
          core,
          encoder,
          crf,
          preset,
          threads,
          status: 'timeout',
          error: 'Timed out waiting for output download',
          encodeSeconds: Number((runResult.elapsedMs / 1000).toFixed(2)),
          realtimeFactor: null,
          outputBytes: runResult.bytes,
          bitrateKbps: null,
          psnrDb: null,
          vmafMean: null,
          vmafHarmonicMean: null,
          vmafP05: null,
          vmafMin: null,
        });
        continue;
      }

      const savedPath = options.keep
        ? join(resolve(options.keep), outName)
        : join(workDir, outName);
      await download.saveAs(savedPath);

      const encodeSeconds = Number((runResult.elapsedMs / 1000).toFixed(2));
      const outputBytes = statSync(savedPath).size;
      const bitrateKbps = Number(((outputBytes * 8) / (inputInfo.durationSec * 1000)).toFixed(1));
      const realtimeFactor = Number((inputInfo.durationSec / encodeSeconds).toFixed(2));

      const quality = measureQuality(savedPath, inputPath, tag);
      if (!options.keep) rmSync(savedPath, { force: true });

      const row: BenchmarkRow = {
        core,
        encoder,
        crf,
        preset,
        threads,
        status: 'ok',
        encodeSeconds,
        realtimeFactor,
        outputBytes,
        bitrateKbps,
        ...quality,
      };
      results.push(row);

      console.log(
        `${encodeSeconds.toFixed(2)}s (${realtimeFactor.toFixed(2)}x) | `
        + `${(outputBytes / 1024).toFixed(1)} KB (${bitrateKbps} kbps) | `
        + `VMAF ${quality.vmafMean?.toFixed(2) ?? 'n/a'} (hmean ${quality.vmafHarmonicMean?.toFixed(2) ?? 'n/a'}, p05 ${quality.vmafP05?.toFixed(2) ?? 'n/a'}) | `
        + `PSNR ${quality.psnrDb?.toFixed(2) ?? 'n/a'} dB`,
      );
    }
  }
} finally {
  await browser.close();
  close();
}

// ---------------------------------------------------------------------------------------
// Format Markdown tables & write optional JSON / Markdown reports
// ---------------------------------------------------------------------------------------

const formatSigned = (value: number, suffix: string, digits = 2): string =>
  `${value >= 0 ? '+' : ''}${value.toFixed(digits)}${suffix}`;

const renderMarkdown = (report: BenchmarkReport): string => {
  const lines: string[] = [
    '# Video Encoder Preset Benchmark Results',
    '',
    `- **Core**: \`vendor/ffmpeg-core/${report.environment.core}\`${report.environment.threads !== null ? ` (\`-threads ${report.environment.threads}\`)` : ' (single-threaded)'}`,
    `- **Input**: ${report.input.source} — \`${report.input.width}x${report.input.height}\` @ \`${report.input.fps} fps\`, \`${report.input.durationSec}s\` (${report.input.frames} frames, \`${(report.input.sizeBytes / 1024 / 1024).toFixed(2)} MB\`, \`${report.input.bitrateKbps} kbps\`)`,
    `- **Host CPU**: ${report.environment.cpuModel} (${report.environment.cpuCount} cores)`,
    `- **Quality tool**: \`${report.environment.nativeFfmpegVersion ?? 'ffmpeg'}\` (\`libvmaf\` + \`psnr\`)`,
    '',
  ];

  const groupedEncoders = [...new Set(report.results.map(r => r.encoder))];
  for (const encoder of groupedEncoders) {
    const rows = report.results.filter(r => r.encoder === encoder);
    const crf = rows[0]?.crf ?? DEFAULT_CRF[encoder];
    const baseline = rows.find(r => r.preset === 'veryfast' && r.status === 'ok');

    lines.push(`## \`${encoder}\` (CRF ${crf}, \`${report.environment.core}\` core)`);
    lines.push('');
    lines.push('| Preset | Time | vs `veryfast` | Speed | Size | vs `veryfast` | Bitrate | VMAF (mean) | VMAF (hmean) | VMAF (p05 / min) | PSNR |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

    for (const r of rows) {
      if (r.status !== 'ok' || r.encodeSeconds === null || r.outputBytes === null) {
        lines.push(`| \`${r.preset}\` | ${r.status}: ${r.error ?? ''} | | | | | | | | | |`);
        continue;
      }
      const presetLabel = r.preset === 'veryfast' ? `**\`${r.preset}\`** (default)` : `\`${r.preset}\``;
      const timeRel = baseline?.encodeSeconds
        ? `${(r.encodeSeconds / baseline.encodeSeconds).toFixed(2)}x`
        : '—';
      const sizeRel = baseline?.outputBytes
        ? formatSigned(((r.outputBytes - baseline.outputBytes) / baseline.outputBytes) * 100, '%', 1)
        : '—';
      const vmafMeanStr = r.vmafMean !== null
        ? (baseline?.vmafMean !== null && baseline?.vmafMean !== undefined && r.preset !== 'veryfast'
            ? `${r.vmafMean.toFixed(2)} (${formatSigned(r.vmafMean - baseline.vmafMean, '')})`
            : `**${r.vmafMean.toFixed(2)}**`)
        : 'n/a';
      const vmafHmeanStr = r.vmafHarmonicMean !== null ? r.vmafHarmonicMean.toFixed(2) : 'n/a';
      const vmafLowStr = r.vmafP05 !== null && r.vmafMin !== null
        ? `${r.vmafP05.toFixed(2)} / ${r.vmafMin.toFixed(2)}`
        : 'n/a';
      const psnrStr = r.psnrDb !== null ? `${r.psnrDb.toFixed(2)} dB` : 'n/a';

      lines.push(
        `| ${presetLabel} | ${r.encodeSeconds.toFixed(2)} s | ${timeRel} | ${r.realtimeFactor?.toFixed(2)}x `
        + `| ${(r.outputBytes / 1024).toFixed(1)} KB | ${sizeRel} | ${r.bitrateKbps?.toFixed(0)} kbps `
        + `| ${vmafMeanStr} | ${vmafHmeanStr} | ${vmafLowStr} | ${psnrStr} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
};

const report: BenchmarkReport = {
  timestamp: new Date().toISOString(),
  environment: {
    cpuModel: cpuList[0]?.model ?? 'unknown',
    cpuCount: cpuList.length,
    nodeVersion: process.version,
    core,
    threads,
    nativeFfmpegVersion,
    hasLibvmaf,
  },
  input: inputInfo,
  results,
};

const markdown = renderMarkdown(report);
console.log(`\n${markdown}`);

if (options.json) {
  const jsonPath = resolve(options.json);
  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Wrote JSON results to ${jsonPath}`);
}

if (options.markdown) {
  const mdPath = resolve(options.markdown);
  mkdirSync(dirname(mdPath), { recursive: true });
  writeFileSync(mdPath, `${markdown}\n`);
  console.log(`Wrote Markdown report to ${mdPath}`);
}
