#!/usr/bin/env node
/**
 * Empirically verifies constrained file-size encoding claims against the repository's vendored
 * multi-threaded FFmpeg WebAssembly core (vendor/ffmpeg-core/mt).
 *
 * Tests:
 * 1. Rate-control methods (Capped CRF, Strict CBR, 1-Pass ABR, 2-Pass ABR, Hard Cutoff -fs)
 *    across libx264, libx265, libvpx-vp9, libvpx, libaom-av1, and libsvtav1.
 * 2. CBR filler padding behavior on a static black clip.
 * 3. Native encoder defaults (rc-lookahead, qcomp, keyint, VBV init) across all x264/x265 presets
 *    and SVT-AV1.
 * 4. Container muxing overhead across MP4, MKV, MPEG-TS, FLV, and AVI.
 *
 * Usage:
 *   node scripts/test-target-size.ts [--json scripts/target-size-results.json]
 *
 * Nothing in the repository is modified unless --json is passed.
 */
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { serveDirectory } from './shared.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface PassResult {
  code: number;
  info: string[];
}

interface CaseResult {
  name: string;
  category: string;
  codes: number[];
  bytes: number;
  info: string[];
}

interface TestCase {
  category: string;
  name: string;
  passes: string[][];
  out?: string;
  cleanup?: string[];
}

declare global {
  interface Window {
    ready?: boolean;
    initFixtures(): Promise<{ ok: boolean; noisyBytes: number; blackBytes: number }>;
    runCase(passes: string[][], outName: string | null, cleanupFiles: string[]): Promise<{ bytes: number; passes: PassResult[] }>;
    runRaw(args: string[], outName: string | null): Promise<{ code: number; bytes: number; logs: string[] }>;
  }
}

const { values: options } = parseArgs({
  options: {
    json: { type: 'string' },
    'executable-path': { type: 'string' },
  },
});

const site = mkdtempSync(join(tmpdir(), 'target-size-verify-'));
process.on('exit', () => rmSync(site, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(130));

const html = `<!doctype html>
<meta charset="utf-8">
<title>target size verification</title>
<script type="module">
import { FFmpeg } from './ffmpeg/index.js';
import { toBlobURL } from './util/index.js';

let ffmpeg = null;
let logLines = [];

window.initFixtures = async () => {
  ffmpeg = new FFmpeg();
  ffmpeg.on('log', ({ message }) => logLines.push(message));
  await ffmpeg.load({
    coreURL: await toBlobURL('core/ffmpeg-core.js', 'text/javascript'),
    wasmURL: await toBlobURL('core/ffmpeg-core.wasm', 'application/wasm'),
  });

  // 5s noisy 320x240 30fps clip with audio so bitrate caps are actively exercised.
  await ffmpeg.exec([
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=5,noise=alls=20:allf=t',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', 'noisy.mp4',
  ]);
  const noisyBytes = (await ffmpeg.readFile('noisy.mp4')).length;

  // 5s static black clip to test whether Strict CBR pads quiet scenes with filler bits.
  await ffmpeg.exec([
    '-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=30:d=5',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', 'black.mp4',
  ]);
  const blackBytes = (await ffmpeg.readFile('black.mp4')).length;

  // 0.2s tiny clip for quickly probing encoder preset defaults.
  await ffmpeg.exec([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30:duration=0.2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
    'tiny.mp4',
  ]);

  return { ok: true, noisyBytes, blackBytes };
};

window.runCase = async (passes, outName, cleanupFiles = []) => {
  const results = [];
  for (const args of passes) {
    logLines = [];
    const code = await ffmpeg.exec(args);
    results.push({
      code,
      info: logLines.filter(l =>
        /options:|Lookahead|Rate Control|VBV|CPB|SVT \\[config\\]|VBV maxrate|warn|error|invalid|unknown|fail|Starting second pass/i.test(l)
        && !/^\\s*configuration:/i.test(l),
      ),
    });
    if (code !== 0) break;
  }
  let bytes = 0;
  if (outName) {
    try {
      bytes = (await ffmpeg.readFile(outName)).length;
      await ffmpeg.deleteFile(outName);
    } catch {}
  }
  for (const file of cleanupFiles) {
    try { await ffmpeg.deleteFile(file); } catch {}
  }
  return { bytes, passes: results };
};

window.runRaw = async (args, outName) => {
  logLines = [];
  const code = await ffmpeg.exec(args);
  let bytes = 0;
  if (outName) {
    try {
      bytes = (await ffmpeg.readFile(outName)).length;
      await ffmpeg.deleteFile(outName);
    } catch {}
  }
  return { code, bytes, logs: logLines };
};

window.ready = true;
</script>`;

writeFileSync(join(site, 'index.html'), html);
cpSync(join(repo, 'node_modules/@ffmpeg/ffmpeg/dist/esm'), join(site, 'ffmpeg'), { recursive: true });
cpSync(join(repo, 'node_modules/@ffmpeg/util/dist/esm'), join(site, 'util'), { recursive: true });
cpSync(join(repo, 'vendor/ffmpeg-core/mt'), join(site, 'core'), { recursive: true });

const { url: siteUrl, close } = await serveDirectory(site, { fallbackToIndex: false });

const executablePath = options['executable-path']
  ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
const browser = await chromium.launch(executablePath ? { executablePath } : {});
const page = await browser.newPage();

try {
  await page.goto(`${siteUrl}index.html`);
  await page.waitForFunction(() => window.ready === true);
  const fixtures = await page.evaluate(() => window.initFixtures());
  console.log('Fixtures:', JSON.stringify(fixtures));

  const cases: TestCase[] = [
    // 1. Rate-control cap behavior on 5s noisy clip (video-only, 300k target => 187,500 B raw payload)
    {
      category: 'noisy-rate-control',
      name: 'libx264 capped-crf (300k / 300k buf, default vbv-init 0.75)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-crf', '20', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-maxrate', '300k', '-bufsize', '300k', '-movflags', '+faststart', 'out.mp4']],
      out: 'out.mp4',
    },
    {
      category: 'noisy-rate-control',
      name: 'libx264 silent CBR trap (-b:v 300k -bufsize 600k without -maxrate)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-b:v', '300k', '-bufsize', '600k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', 'out.mp4']],
      out: 'out.mp4',
    },
    {
      category: 'noisy-rate-control',
      name: 'libx264 2pass-abr (300k)',
      passes: [
        ['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-b:v', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-pass', '1', '-passlogfile', 'ffmpeg2pass', '-f', 'null', '-'],
        ['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-b:v', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-pass', '2', '-passlogfile', 'ffmpeg2pass', '-movflags', '+faststart', 'out.mp4'],
      ],
      out: 'out.mp4',
      cleanup: ['ffmpeg2pass-0.log', 'ffmpeg2pass-0.log.mbtree'],
    },
    {
      category: 'noisy-rate-control',
      name: 'libx265 capped-crf via -maxrate/-bufsize (300k / 600k)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx265', '-crf', '24', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-maxrate', '300k', '-bufsize', '600k', '-movflags', '+faststart', 'out.mp4']],
      out: 'out.mp4',
    },
    {
      category: 'noisy-rate-control',
      name: 'libx265 capped-crf with explicit vbv-init 0.9 via -rc_init_occupancy',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx265', '-crf', '24', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-maxrate', '300k', '-bufsize', '600k', '-rc_init_occupancy', '540000', 'out.mp4']],
      out: 'out.mp4',
    },
    {
      category: 'noisy-rate-control',
      name: 'libx265 2pass-abr (300k)',
      passes: [
        ['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx265', '-b:v', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-x265-params', 'pass=1:stats=x265_2pass.log', '-f', 'null', '-'],
        ['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx265', '-b:v', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-x265-params', 'pass=2:stats=x265_2pass.log', '-movflags', '+faststart', 'out.mp4'],
      ],
      out: 'out.mp4',
      cleanup: ['x265_2pass.log', 'x265_2pass.log.cutree', 'x265_2pass.log.temp'],
    },
    {
      category: 'noisy-rate-control',
      name: 'libsvtav1 capped-crf via -maxrate 300k + buf-sz=1000',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libsvtav1', '-crf', '28', '-preset', '12', '-maxrate', '300k', '-svtav1-params', 'lp=1:buf-sz=1000', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libsvtav1 capped-crf with explicit buf-initial-sz=500',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libsvtav1', '-crf', '28', '-preset', '12', '-maxrate', '300k', '-svtav1-params', 'lp=1:buf-sz=1000:buf-initial-sz=500', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libsvtav1 1pass-abr (-b:v 300k + rc=1)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libsvtav1', '-b:v', '300k', '-preset', '12', '-svtav1-params', 'lp=1:rc=1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libsvtav1 strict-cbr (-b:v 300k + rc=2:buf-sz=1000)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libsvtav1', '-b:v', '300k', '-preset', '12', '-svtav1-params', 'lp=1:rc=2:buf-sz=1000', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libvpx-vp9 1pass capped-crf (-crf 24 -b:v 300k -bufsize 300k)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libvpx-vp9', '-crf', '24', '-b:v', '300k', '-bufsize', '300k', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libvpx-vp9 1pass strict-cbr (-b:v/-minrate/-maxrate 300k -bufsize 300k)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libvpx-vp9', '-b:v', '300k', '-minrate', '300k', '-maxrate', '300k', '-bufsize', '300k', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libvpx-vp9 2pass-abr (300k)',
      passes: [
        ['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libvpx-vp9', '-b:v', '300k', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-pass', '1', '-passlogfile', 'ffmpeg2pass', '-f', 'null', '-'],
        ['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libvpx-vp9', '-b:v', '300k', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-pass', '2', '-passlogfile', 'ffmpeg2pass', 'out.webm'],
      ],
      out: 'out.webm',
      cleanup: ['ffmpeg2pass-0.log'],
    },
    {
      category: 'noisy-rate-control',
      name: 'libvpx (VP8) 1pass capped-crf (-crf 10 -b:v 300k -bufsize 300k)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libvpx', '-crf', '10', '-b:v', '300k', '-bufsize', '300k', '-deadline', 'good', '-cpu-used', '5', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libaom-av1 realtime capped-crf (-crf 28 -b:v 300k -bufsize 300k)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libaom-av1', '-usage', 'realtime', '-cpu-used', '8', '-crf', '28', '-b:v', '300k', '-bufsize', '300k', '-row-mt', '1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libaom-av1 realtime strict-cbr (-b:v/-minrate/-maxrate 300k -bufsize 300k)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libaom-av1', '-usage', 'realtime', '-cpu-used', '8', '-b:v', '300k', '-minrate', '300k', '-maxrate', '300k', '-bufsize', '300k', '-row-mt', '1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'noisy-rate-control',
      name: 'libx264 hard-cutoff (-fs 200000 in mp4 — checks trailer overshoot)',
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-crf', '20', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-fs', '200000', 'out.mp4']],
      out: 'out.mp4',
    },

    // 2. Static black clip CBR filler padding verification (300k * 5s = 187,500 B if padded)
    {
      category: 'cbr-filler-padding',
      name: 'BLACK libx264 nal-hrd=cbr mp4',
      passes: [['-i', 'black.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-b:v', '300k', '-minrate', '300k', '-maxrate', '300k', '-bufsize', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-x264-params', 'nal-hrd=cbr', 'out.mp4']],
      out: 'out.mp4',
    },
    {
      category: 'cbr-filler-padding',
      name: 'BLACK libx265 strict-cbr=1 mp4',
      passes: [['-i', 'black.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx265', '-b:v', '300k', '-maxrate', '300k', '-bufsize', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-x265-params', 'strict-cbr=1', 'out.mp4']],
      out: 'out.mp4',
    },
    {
      category: 'cbr-filler-padding',
      name: 'BLACK libvpx-vp9 strict-cbr webm',
      passes: [['-i', 'black.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libvpx-vp9', '-b:v', '300k', '-minrate', '300k', '-maxrate', '300k', '-bufsize', '300k', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'cbr-filler-padding',
      name: 'BLACK libaom-av1 strict-cbr webm',
      passes: [['-i', 'black.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libaom-av1', '-usage', 'realtime', '-cpu-used', '8', '-b:v', '300k', '-minrate', '300k', '-maxrate', '300k', '-bufsize', '300k', '-row-mt', '1', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },
    {
      category: 'cbr-filler-padding',
      name: 'BLACK libsvtav1 rc=2 webm',
      passes: [['-i', 'black.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libsvtav1', '-b:v', '300k', '-preset', '12', '-svtav1-params', 'lp=1:rc=2:buf-sz=1000', '-pix_fmt', 'yuv420p', 'out.webm']],
      out: 'out.webm',
    },

    // 3. Container muxing overhead (libx264 CBR 300k, 5s video-only => 187,500 B raw video)
    ...(['mp4', 'mkv', 'ts', 'flv', 'avi'] as const).map((ext): TestCase => ({
      category: 'container-overhead',
      name: `libx264 CBR 300k 5s in .${ext}`,
      passes: [['-i', 'noisy.mp4', '-threads', '4', '-map', '0:V:0', '-an', '-c:v', 'libx264', '-b:v', '300k', '-minrate', '300k', '-maxrate', '300k', '-bufsize', '300k', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-x264-params', 'nal-hrd=cbr', ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []), `out.${ext}`]],
      out: `out.${ext}`,
    })),
  ];

  const caseResults: CaseResult[] = [];
  for (const testCase of cases) {
    const res = await page.evaluate(
      ([passes, out, cleanup]: [string[][], string | null, string[]]) => window.runCase(passes, out, cleanup),
      [testCase.passes, testCase.out ?? null, testCase.cleanup ?? []] as [string[][], string | null, string[]],
    );
    const entry: CaseResult = {
      category: testCase.category,
      name: testCase.name,
      codes: res.passes.map(p => p.code),
      bytes: res.bytes,
      info: res.passes.flatMap(p => p.info),
    };
    caseResults.push(entry);
    console.log(`[${entry.category}] ${entry.name} => codes=${entry.codes.join(',')} bytes=${entry.bytes}`);
    for (const line of entry.info) console.log(`  ${line}`);
  }

  // 4. Native preset defaults for x264, x265, and SVT-AV1
  const presets = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'];
  const presetDefaults: {
    x264: Record<string, { rcLookahead: number; qcomp: string; keyint: number }>;
    x265: Record<string, { rcLookahead: number; qcomp: string }>;
    svtav1: string[];
  } = { x264: {}, x265: {}, svtav1: [] };

  for (const preset of presets) {
    const r = await page.evaluate(
      (pr: string) => window.runRaw(['-i', 'tiny.mp4', '-threads', '4', '-c:v', 'libx264', '-preset', pr, '-crf', '23', '-pix_fmt', 'yuv420p', 'o.mp4'], 'o.mp4'),
      preset,
    );
    const opt = r.logs.find(l => l.includes('options:')) ?? '';
    presetDefaults.x264[preset] = {
      rcLookahead: Number(opt.match(/rc_lookahead=(\d+)/)?.[1] ?? 0),
      qcomp: opt.match(/qcomp=([0-9.]+)/)?.[1] ?? 'unknown',
      keyint: Number(opt.match(/keyint=(\d+)/)?.[1] ?? 0),
    };
  }
  for (const preset of presets) {
    const r = await page.evaluate(
      (pr: string) => window.runRaw(['-i', 'tiny.mp4', '-threads', '4', '-c:v', 'libx265', '-preset', pr, '-crf', '28', '-pix_fmt', 'yuv420p', 'o.mp4'], 'o.mp4'),
      preset,
    );
    const la = r.logs.find(l => l.includes('Lookahead /')) ?? '';
    const rc = r.logs.find(l => l.includes('Rate Control /')) ?? '';
    presetDefaults.x265[preset] = {
      rcLookahead: Number(la.match(/:\s*(\d+)\s*\//)?.[1] ?? 0),
      qcomp: rc.match(/\/\s*([0-9.]+)/)?.[1] ?? 'unknown',
    };
  }
  {
    const r = await page.evaluate(() =>
      window.runRaw(['-i', 'tiny.mp4', '-threads', '4', '-c:v', 'libsvtav1', '-preset', '12', '-crf', '35', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p', 'o.webm'], 'o.webm'),
    );
    presetDefaults.svtav1 = r.logs.filter(l => l.includes('SVT [config]'));
  }

  console.log('\nPreset defaults:', JSON.stringify(presetDefaults, null, 2));

  if (options.json) {
    writeFileSync(
      resolve(options.json),
      JSON.stringify({ fixtures, caseResults, presetDefaults }, null, 2) + '\n',
    );
    console.log(`Saved JSON results to ${options.json}`);
  }
} finally {
  await browser.close();
  close();
}
