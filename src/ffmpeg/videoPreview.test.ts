import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import {
  AUTO_PREVIEW_MAX_BYTES,
  AUTO_PREVIEW_MAX_DURATION_SEC,
  AUTO_REMUX_MAX_BYTES,
  buildVideoPreviewArgs,
  canRemuxForPreview,
  generateVideoPreview,
  PREVIEW_SCALE_FILTER,
  PREVIEW_STALL_TIMEOUT_MS,
  shouldAutoGeneratePreview,
} from './videoPreview';
import { discardOutput, prepareOutputFolder, storedOutput } from './outputStorage';
import { loadFFmpeg, switchToSingleThread, usesThreads } from './convertFile';

vi.mock('./convertFile', () => ({
  loadFFmpeg: vi.fn(async (ffmpeg: { loaded: boolean }) => { ffmpeg.loaded = true; }),
  canUseThreads: vi.fn(() => false),
  usesThreads: vi.fn(() => false),
  switchToSingleThread: vi.fn(async (ffmpeg: { loaded: boolean }) => { ffmpeg.loaded = true; }),
}));

vi.mock('./outputStorage', () => ({
  prepareOutputFolder: vi.fn(async () => undefined),
  storedOutput: vi.fn(),
  discardOutput: vi.fn(async () => {}),
}));

class FakeFFmpeg {
  loaded = false;
  terminations = 0;
  execs: string[][] = [];
  mounts: [string, unknown, string][] = [];
  unmounts: string[] = [];
  deleted: string[] = [];
  private rejectExec?: (error: Error) => void;
  private progressListeners = new Set<(event: { progress: number; time?: number }) => void>();
  private logListeners = new Set<(event: { message: string }) => void>();

  constructor(private execImpl?: (args: string[], options?: { signal?: AbortSignal }) => Promise<number>) {}

  terminate = () => {
    this.terminations++;
    this.loaded = false;
    this.rejectExec?.(new Error('called FFmpeg.terminate()'));
  };
  hang = () => new Promise<number>((_, reject) => { this.rejectExec = reject; });
  on = (event: string, listener: (...args: never[]) => void) => {
    if (event === 'progress') this.progressListeners.add(listener as (event: { progress: number; time?: number }) => void);
    if (event === 'log') this.logListeners.add(listener as (event: { message: string }) => void);
  };
  off = (event: string, listener: (...args: never[]) => void) => {
    if (event === 'progress') this.progressListeners.delete(listener as (event: { progress: number; time?: number }) => void);
    if (event === 'log') this.logListeners.delete(listener as (event: { message: string }) => void);
  };
  emitProgress = (time: number) => this.progressListeners.forEach(fn => fn({ progress: 0, time }));
  emitLog = (message: string) => this.logListeners.forEach(fn => fn({ message }));
  createDir = async () => true;
  deleteFile = async (path: string) => { this.deleted.push(path); return true; };
  mount = async (type: string, options: unknown, mountPoint: string) => {
    this.mounts.push([type, options, mountPoint]);
    return true;
  };
  unmount = async (mountPoint: string) => { this.unmounts.push(mountPoint); return true; };
  exec = async (args: string[], _timeout?: number, options?: { signal?: AbortSignal }) => {
    this.execs.push(args);
    return this.execImpl ? this.execImpl(args, options) : 0;
  };
  readFile = vi.fn(async () => new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
}

const asFFmpeg = (fake: FakeFFmpeg) => fake as unknown as FFmpeg;

beforeEach(() => {
  vi.mocked(loadFFmpeg).mockClear();
  vi.mocked(usesThreads).mockReset().mockReturnValue(false);
  vi.mocked(switchToSingleThread).mockClear();
  vi.mocked(prepareOutputFolder).mockReset().mockResolvedValue(undefined);
  vi.mocked(storedOutput).mockReset();
  vi.mocked(discardOutput).mockClear();
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-url');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('canRemuxForPreview & shouldAutoGeneratePreview', () => {
  it('only allows remuxing for browser-compatible MP4 video codecs, not WMV', () => {
    expect(canRemuxForPreview('h264')).toBe(true);
    expect(canRemuxForPreview('H264')).toBe(true);
    expect(canRemuxForPreview('wmv1')).toBe(false);
    expect(canRemuxForPreview('wmv2')).toBe(false);
    expect(canRemuxForPreview('wmv3')).toBe(false);
    expect(canRemuxForPreview('vc1')).toBe(false);
    expect(canRemuxForPreview(undefined)).toBe(false);
  });

  it('auto-generates previews for short WMVs and prompts for very long ones', () => {
    const wmvInfo = (duration?: number) => ({
      duration,
      streams: [
        { index: 0, type: 'video', codec: 'wmv2', details: ['1280x720'] },
        { index: 1, type: 'audio', codec: 'wmav2', details: ['44100 Hz', 'stereo'] },
      ],
    });
    expect(shouldAutoGeneratePreview({ size: 20_000_000 }, wmvInfo(120))).toBe(true);
    expect(shouldAutoGeneratePreview({ size: 20_000_000 }, wmvInfo(AUTO_PREVIEW_MAX_DURATION_SEC))).toBe(true);
    expect(shouldAutoGeneratePreview({ size: 20_000_000 }, wmvInfo(AUTO_PREVIEW_MAX_DURATION_SEC + 1))).toBe(false);
    // Without duration, falls back to file size cap.
    expect(shouldAutoGeneratePreview({ size: AUTO_PREVIEW_MAX_BYTES }, wmvInfo(undefined))).toBe(true);
    expect(shouldAutoGeneratePreview({ size: AUTO_PREVIEW_MAX_BYTES + 1 }, wmvInfo(undefined))).toBe(false);
  });

  it('allows larger files when fast video remuxing is possible', () => {
    const h264Mkv = {
      duration: 3600,
      streams: [{ index: 0, type: 'video', codec: 'h264', details: ['1920x1080'] }],
    };
    expect(shouldAutoGeneratePreview({ size: AUTO_REMUX_MAX_BYTES }, h264Mkv)).toBe(true);
    expect(shouldAutoGeneratePreview({ size: AUTO_REMUX_MAX_BYTES + 1 }, h264Mkv)).toBe(false);
  });
});

describe('buildVideoPreviewArgs', () => {
  it('builds ultrafast 8-bit H.264 + AAC preview args with VFR passthrough for WMV transcoding', () => {
    const args = buildVideoPreviewArgs('/preview-in/clip.wmv', '/preview-out/preview.mp4', 'transcode', ['-threads', '4']);
    expect(args).toEqual([
      '-i', '/preview-in/clip.wmv',
      '-threads', '4',
      '-map', '0:V:0',
      '-map', '0:a:0?',
      '-vf', PREVIEW_SCALE_FILTER,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '28',
      '-g', '30',
      '-pix_fmt', 'yuv420p',
      '-fps_mode', 'vfr',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100',
      '-max_muxing_queue_size', '1024',
      '-movflags', '+faststart',
      '/preview-out/preview.mp4',
    ]);
  });

  it('builds fast stream-copy video + AAC audio args for remux mode', () => {
    const args = buildVideoPreviewArgs('/preview-in/clip.mkv', 'preview.mp4', 'remux');
    expect(args).toEqual([
      '-i', '/preview-in/clip.mkv',
      '-map', '0:V:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100',
      '-max_muxing_queue_size', '1024',
      '-movflags', '+faststart',
      'preview.mp4',
    ]);
  });
});

describe('generateVideoPreview', () => {
  it('transcodes WMV to a playable MP4 preview with progress and cleans up mounts', async () => {
    const progressEvents: { mode: string; percent?: number }[] = [];
    const fake = new FakeFFmpeg(async () => {
      fake.emitProgress(5_000_000);
      return 0;
    });
    const file = new File(['wmv-bytes'], 'clip.wmv', { type: 'video/x-ms-wmv' });

    const preview = await generateVideoPreview(asFFmpeg(fake), {
      file,
      duration: 10,
      videoCodec: 'wmv2',
      isActive: () => true,
      onProgress: event => progressEvents.push(event),
    });

    expect(preview.mode).toBe('transcode');
    expect(preview.url).toBe('blob:preview-url');
    expect(preview.file.type).toBe('video/mp4');
    expect(preview.storageFolder).toBeUndefined();
    expect(fake.execs).toHaveLength(1);
    expect(fake.execs[0]).toContain('libx264');
    expect(fake.execs[0]).toContain('aac');
    expect(progressEvents).toEqual([
      { mode: 'transcode' },
      { mode: 'transcode', percent: 50 },
    ]);
    expect(fake.unmounts).toEqual(['/preview-in']);
  });

  it('stores the generated preview on disk in OPFS when available', async () => {
    const folder = ['converted-files', 'tab', '1'];
    vi.mocked(prepareOutputFolder).mockResolvedValue(folder);
    vi.mocked(storedOutput).mockResolvedValue(new File(['mp4-bytes'], 'preview.mp4'));
    const fake = new FakeFFmpeg();
    const file = new File(['wmv-bytes'], 'clip.wmv');

    const preview = await generateVideoPreview(asFFmpeg(fake), {
      file,
      videoCodec: 'wmv3',
      isActive: () => true,
    });

    expect(preview.storageFolder).toEqual(folder);
    expect(preview.file.type).toBe('video/mp4');
    expect(fake.execs[0].at(-1)).toBe('/preview-out/preview.mp4');
    expect(fake.unmounts).toEqual(['/preview-out', '/preview-in']);
    expect(discardOutput).not.toHaveBeenCalled();
  });

  it('falls back from remux to transcode when remuxing H.264 fails', async () => {
    let attempt = 0;
    const fake = new FakeFFmpeg(async () => (++attempt === 1 ? 1 : 0));
    const file = new File(['mkv-bytes'], 'clip.mkv');

    const preview = await generateVideoPreview(asFFmpeg(fake), {
      file,
      videoCodec: 'h264',
      isActive: () => true,
    });

    expect(preview.mode).toBe('transcode');
    expect(fake.execs).toHaveLength(2);
    expect(fake.execs[0]).toContain('copy');
    expect(fake.execs[1]).toContain('libx264');
  });

  it('discards the OPFS folder and does not retry when cancelled via AbortSignal', async () => {
    const folder = ['converted-files', 'tab', '2'];
    vi.mocked(prepareOutputFolder).mockResolvedValue(folder);
    const controller = new AbortController();
    const fake = new FakeFFmpeg(async () => {
      controller.abort();
      throw new Error('aborted');
    });
    const file = new File(['mkv-bytes'], 'clip.mkv');

    await expect(generateVideoPreview(asFFmpeg(fake), {
      file,
      videoCodec: 'h264',
      signal: controller.signal,
      isActive: () => true,
    })).rejects.toThrow('aborted');

    expect(fake.execs).toHaveLength(1);
    expect(discardOutput).toHaveBeenCalledWith(folder);
    expect(fake.unmounts).toEqual(['/preview-in', '/preview-out']);
  });

  it('retries in memory when OPFS storage fills up during preview generation', async () => {
    const folder = ['converted-files', 'tab', '3'];
    vi.mocked(prepareOutputFolder).mockResolvedValue(folder);
    let attempt = 0;
    const fake = new FakeFFmpeg(async () => {
      attempt++;
      if (attempt === 1) {
        fake.emitLog('Error writing trailer of /preview-out/preview.mp4: No space left on device');
        return 1;
      }
      return 0;
    });
    const file = new File(['wmv-bytes'], 'clip.wmv');

    const preview = await generateVideoPreview(asFFmpeg(fake), {
      file,
      videoCodec: 'wmv2',
      isActive: () => true,
    });

    expect(preview.storageFolder).toBeUndefined();
    expect(fake.execs).toHaveLength(2);
    expect(fake.execs[0].at(-1)).toBe('/preview-out/preview.mp4');
    expect(fake.execs[1].at(-1)).toBe('preview.mp4');
    expect(discardOutput).toHaveBeenCalledWith(folder);
    expect(fake.readFile).toHaveBeenCalledOnce();
  });

  it('terminates a stalled multi-threaded preview and retries single-threaded', async () => {
    vi.useFakeTimers();
    try {
      let threaded = true;
      vi.mocked(usesThreads).mockImplementation(() => threaded);
      vi.mocked(switchToSingleThread).mockImplementation(async (ffmpeg: { loaded: boolean }) => {
        threaded = false;
        ffmpeg.loaded = true;
      });
      const fake = new FakeFFmpeg(async () => (threaded ? fake.hang() : 0));
      const file = new File(['wmv-bytes'], 'clip.wmv');

      const previewPromise = generateVideoPreview(asFFmpeg(fake), {
        file,
        videoCodec: 'wmv2',
        isActive: () => true,
      });
      await vi.advanceTimersByTimeAsync(PREVIEW_STALL_TIMEOUT_MS + 1000);
      const preview = await previewPromise;

      expect(fake.terminations).toBe(1);
      expect(switchToSingleThread).toHaveBeenCalledOnce();
      expect(fake.execs).toHaveLength(2);
      expect(preview.mode).toBe('transcode');
    } finally {
      vi.useRealTimers();
    }
  });
});
