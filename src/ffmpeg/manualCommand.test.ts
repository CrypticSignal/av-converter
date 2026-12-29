import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractManualTail, manualCommandArgs, videoThreadArgs } from './manualCommand';

const LIMITS = ['-filter_threads', '4', '-filter_complex_threads', '4'];

beforeEach(() => {
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/131.0' });
});
afterEach(() => vi.unstubAllGlobals());

describe('videoThreadArgs', () => {
  it('limits filter threads (leaving encoder and decoder uncapped) with the multi-threaded core, including in Firefox', () => {
    expect(videoThreadArgs()).toEqual(LIMITS);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Firefox/133.0' });
    expect(videoThreadArgs()).toEqual(LIMITS);
  });

  it('adds nothing without multi-threading', () => {
    vi.stubGlobal('crossOriginIsolated', false);
    expect(videoThreadArgs()).toEqual([]);
  });
});

describe('manualCommandArgs', () => {
  it('puts the limits right after the input when the command encodes video', () => {
    expect(manualCommandArgs('in.mp4', '-c:v libx264 out.mp4').ffmpegArgs)
      .toEqual(['-i', 'in.mp4', ...LIMITS, '-c:v', 'libx264', 'out.mp4']);
    expect(manualCommandArgs('in.mp4', '-c:a libopus out.opus').ffmpegArgs)
      .toEqual(['-i', 'in.mp4', '-c:a', 'libopus', 'out.opus']);
  });

  it('puts the user\'s own thread options after the limits, so FFmpeg uses theirs', () => {
    const args = manualCommandArgs('in.mp4', '-filter_threads 2 -c:v libx264 out.mp4').ffmpegArgs;
    expect(args.lastIndexOf('-filter_threads')).toBeGreaterThan(args.indexOf('-filter_threads'));
    expect(args[args.lastIndexOf('-filter_threads') + 1]).toBe('2');
  });
});

describe('extractManualTail', () => {
  it('strips auto thread flags and carries pre-input -ss into the manual command tail', () => {
    expect(extractManualTail(
      ['-ss', '12.5', '-i', 'my clip.mp4', ...LIMITS, '-t', '5', '-c:v', 'libx264', 'out file.mp4'],
      'my clip.mp4',
    )).toBe("-ss 12.5 -t 5 -c:v libx264 'out file.mp4'");
  });

  it('drops -fflags +genpts and keeps remaining args intact', () => {
    expect(extractManualTail(
      ['-fflags', '+genpts', '-i', 'in.mkv', '-map', '0:V?', '-c:V', 'copy', '-c:a', 'flac', 'out.mkv'],
      'in.mkv',
    )).toBe("-map '0:V?' -c:V copy -c:a flac out.mkv");
  });

  it('strips 2-pass flags so 2-Pass ABR commands remain runnable in manual mode', () => {
    expect(extractManualTail(
      ['-i', 'in.mp4', ...LIMITS, '-map', '0:V:0', '-c:v', 'libx264', '-b:v', '1200k', '-pass', '2', '-passlogfile', 'ffmpeg2pass', 'out.mp4'],
      'in.mp4',
    )).toBe('-map 0:V:0 -c:v libx264 -b:v 1200k out.mp4');
  });

  it('strips x265 2-pass params while keeping other -x265-params entries', () => {
    expect(extractManualTail(
      ['-i', 'in.mp4', '-c:v', 'libx265', '-b:v', '1000k', '-x265-params', 'pass=2:stats=x265_2pass.log', 'out.mp4'],
      'in.mp4',
    )).toBe('-c:v libx265 -b:v 1000k out.mp4');

    expect(extractManualTail(
      ['-i', 'in.mp4', '-c:v', 'libx265', '-b:v', '1000k', '-x265-params', 'rc-lookahead=30:pass=2:stats=x265_2pass.log:qcomp=0.7', 'out.mp4'],
      'in.mp4',
    )).toBe('-c:v libx265 -b:v 1000k -x265-params rc-lookahead=30:qcomp=0.7 out.mp4');
  });
});
