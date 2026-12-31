import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { downloadFile } from '../utils/downloadFile';
import { discardOutput, prepareOutputFolder, storedOutput } from './outputStorage';

vi.mock('../utils/downloadFile', () => ({ downloadFile: vi.fn() }));
// The browser's private storage, where converted files are kept on disk. Unavailable unless a
// test says otherwise (see keepOnDisk), so the converted file is held in memory.
vi.mock('./outputStorage', () => ({
  prepareOutputFolder: vi.fn(async () => undefined),
  storedOutput: vi.fn(),
  discardOutput: vi.fn(async () => {}),
}));

type Core = 'mt' | 'jspi' | 'st';
const coreOf = (coreURL: string): Core =>
  /\/mt\//.test(coreURL) ? 'mt' : /\/jspi\//.test(coreURL) ? 'jspi' : 'st';

/** Stub WebAssembly.Suspending on or off to simulate JSPI browser support. */
const stubJspi = (supported: boolean) => {
  vi.stubGlobal('WebAssembly', supported
    ? { ...WebAssembly, Suspending: function Suspending() {} }
    : { ...WebAssembly, Suspending: undefined });
};

/** Just enough of FFmpeg for loadFFmpeg and convertFile, recording which cores it loaded. */
class FakeFFmpeg {
  loaded = false;
  core?: Core;
  loads: Core[] = [];
  loadedURLs: { coreURL: string; wasmURL: string; threads?: number }[] = [];
  terminations = 0;
  constructor(private behaviour: {
    failToStart?: Core[];
    failFetchOnce?: boolean;
    exec?: (core: Core, options?: { signal?: AbortSignal }) => Promise<number>;
  } = {}) {}
  load = async ({ coreURL, wasmURL, threads }: { coreURL: string; wasmURL: string; threads?: number }) => {
    this.loadedURLs.push({ coreURL, wasmURL, threads });
    if (this.behaviour.failFetchOnce) {
      this.behaviour.failFetchOnce = false;
      throw new Error('Failed to fetch');
    }
    const core = coreOf(coreURL);
    this.loads.push(core);
    if (this.behaviour.failToStart?.includes(core)) throw new Error(`${core} core failed to start`);
    this.core = core;
    this.loaded = true;
    return true;
  };
  /** Rejects a pending exec, as terminating ffmpeg.wasm's worker does. */
  private rejectExec?: (error: Error) => void;
  private logListeners = new Set<(event: { message: string }) => void>();
  terminate = () => {
    this.terminations++;
    this.loaded = false;
    this.core = undefined;
    this.rejectExec?.(new Error('called FFmpeg.terminate()'));
  };
  /** An exec that never finishes by itself, like a hung core. */
  hang = () => new Promise<number>((_, reject) => { this.rejectExec = reject; });
  log = (message: string) => this.logListeners.forEach(listener => listener({ message }));
  on = (event: string, listener: (event: { message: string }) => void) => {
    if (event === 'log') this.logListeners.add(listener);
  };
  off = (event: string, listener: (event: { message: string }) => void) => {
    if (event === 'log') this.logListeners.delete(listener);
  };
  deletedFiles: string[] = [];
  deleteFile = async (name: string) => {
    this.deletedFiles.push(name);
    return true;
  };
  createDir = async () => true;
  /** Every mount, as [file system, options, folder]. */
  mounts: [string, unknown, string][] = [];
  /** Every folder unmounted. */
  unmounts: string[] = [];
  /** The arguments of every exec. */
  execs: string[][] = [];
  /** Whether the worker can keep a file on disk (mounting our own file system, 'OPFS'). */
  canMountDisk = true;
  mount = async (type: string, options: unknown, mountPoint: string) => {
    this.mounts.push([type, options, mountPoint]);
    return type !== 'OPFS' || this.canMountDisk;
  };
  unmount = async (mountPoint: string) => {
    this.unmounts.push(mountPoint);
    return true;
  };
  exec = async (args: string[], _timeout?: number, options?: { signal?: AbortSignal }) => {
    this.execs.push(args);
    return this.behaviour.exec ? this.behaviour.exec(this.core!, options) : 0;
  };
  /** The converted file's bytes, when it's held in FFmpeg's memory. */
  readFile = vi.fn(async () => new Uint8Array([1, 2, 3]));
}

/** The folder in the browser's private storage that a test's converted file is kept in. */
const FOLDER = ['converted-files', 'tab', '1'];
/** Make the browser's private storage available, holding the converted file. */
const keepOnDisk = () => {
  vi.mocked(prepareOutputFolder).mockResolvedValue(FOLDER);
  vi.mocked(storedOutput).mockResolvedValue(new File(['converted'], 'out.mp3'));
};
const asFFmpeg = (fake: FakeFFmpeg) => fake as unknown as FFmpeg;

/** A fresh copy of the module, as its record of failed threads lasts for the page's lifetime. */
const importFresh = async () => {
  vi.resetModules();
  return import('./convertFile');
};

// Prime Vite's ?url/?worker transform for the three vendored WASM cores (~109 MB total) once
// before any test runs. Under parallel Vitest workers this cold transform takes ~5s, which can
// exceed Vitest's default 5s per-test timeout on the first test; 15s gives headroom on slower CI.
beforeAll(async () => {
  await import('./convertFile');
}, 15_000);

beforeEach(() => {
  vi.stubGlobal('crossOriginIsolated', true);
  stubJspi(false);
  vi.mocked(downloadFile).mockClear();
  vi.mocked(discardOutput).mockClear();
  vi.mocked(storedOutput).mockReset();
  vi.mocked(prepareOutputFolder).mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loadFFmpeg', () => {
  it('uses the multi-threaded core directly via same-origin URLs on a cross-origin isolated page', async () => {
    const { loadFFmpeg, usesThreads, canUseThreads, loadedCoreKind, MT_MAX_THREADS } = await importFresh();
    const ffmpeg = new FakeFFmpeg();
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt']);
    expect(ffmpeg.loadedURLs[0].coreURL).not.toMatch(/^blob:/);
    expect(ffmpeg.loadedURLs[0].wasmURL).not.toMatch(/^blob:/);
    expect(ffmpeg.loadedURLs[0].threads).toBe(MT_MAX_THREADS);
    expect(MT_MAX_THREADS).toBe(10);
    expect(usesThreads(asFFmpeg(ffmpeg))).toBe(true);
    expect(loadedCoreKind(asFFmpeg(ffmpeg))).toBe('mt');
    expect(canUseThreads()).toBe(true);
  });

  it('uses the JSPI single-threaded core without cross-origin isolation when supported', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    stubJspi(true);
    const { loadFFmpeg, usesThreads, canUseJspi, loadedCoreKind } = await importFresh();
    const ffmpeg = new FakeFFmpeg();
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(canUseJspi()).toBe(true);
    expect(ffmpeg.loads).toEqual(['jspi']);
    expect(ffmpeg.loadedURLs[0].threads).toBeUndefined();
    expect(usesThreads(asFFmpeg(ffmpeg))).toBe(false);
    expect(loadedCoreKind(asFFmpeg(ffmpeg))).toBe('jspi');
  });

  it('uses the Asyncify single-threaded core without cross-origin isolation or JSPI', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    const { loadFFmpeg, usesThreads, loadedCoreKind } = await importFresh();
    const ffmpeg = new FakeFFmpeg();
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['st']);
    expect(ffmpeg.loadedURLs[0].threads).toBeUndefined();
    expect(usesThreads(asFFmpeg(ffmpeg))).toBe(false);
    expect(loadedCoreKind(asFFmpeg(ffmpeg))).toBe('st');
  });

  it('falls back MT → JSPI → ST when earlier cores fail to start', async () => {
    stubJspi(true);
    const { loadFFmpeg, usesThreads, canUseThreads, canUseJspi, loadedCoreKind } = await importFresh();
    const ffmpeg = new FakeFFmpeg({ failToStart: ['mt', 'jspi'] });
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt', 'jspi', 'st']);
    expect(ffmpeg.terminations).toBe(2);
    expect(usesThreads(asFFmpeg(ffmpeg))).toBe(false);
    expect(loadedCoreKind(asFFmpeg(ffmpeg))).toBe('st');
    expect(canUseThreads()).toBe(false);
    expect(canUseJspi()).toBe(false);
    const next = new FakeFFmpeg();
    await loadFFmpeg(asFFmpeg(next));
    expect(next.loads).toEqual(['st']);
  });

  it('falls back from MT to JSPI when MT fails to start and JSPI is supported', async () => {
    stubJspi(true);
    const { loadFFmpeg, usesThreads, canUseThreads, loadedCoreKind } = await importFresh();
    const ffmpeg = new FakeFFmpeg({ failToStart: ['mt'] });
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt', 'jspi']);
    expect(ffmpeg.terminations).toBe(1);
    expect(usesThreads(asFFmpeg(ffmpeg))).toBe(false);
    expect(loadedCoreKind(asFFmpeg(ffmpeg))).toBe('jspi');
    expect(canUseThreads()).toBe(false);
  });

  it('falls back to the single-threaded core when the multi-threaded one fails to start, from then on', async () => {
    const { loadFFmpeg, usesThreads, canUseThreads } = await importFresh();
    const ffmpeg = new FakeFFmpeg({ failToStart: ['mt'] });
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt', 'st']);
    expect(ffmpeg.terminations).toBe(1); // The failed worker is discarded first.
    expect(usesThreads(asFFmpeg(ffmpeg))).toBe(false);
    // Later instances (e.g. after a cancel) skip the multi-threaded core.
    expect(canUseThreads()).toBe(false);
    const next = new FakeFFmpeg();
    await loadFFmpeg(asFFmpeg(next));
    expect(next.loads).toEqual(['st']);
  });

  it('does not blame threads for a failed download', async () => {
    const { loadFFmpeg, canUseThreads } = await importFresh();
    const ffmpeg = new FakeFFmpeg({ failFetchOnce: true });
    await expect(loadFFmpeg(asFFmpeg(ffmpeg))).rejects.toThrow('Failed to fetch');
    expect(ffmpeg.loads).toEqual([]);
    expect(canUseThreads()).toBe(true);
    // Retrying works, still with threads.
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt']);
  });

  it('does not fall back when the load was cancelled', async () => {
    const { loadFFmpeg, canUseThreads } = await importFresh();
    let active = true;
    const ffmpeg = new FakeFFmpeg();
    // Cancelling terminates the worker, which fails the load in progress.
    ffmpeg.load = async () => { active = false; throw new Error('called FFmpeg.terminate()'); };
    await expect(loadFFmpeg(asFFmpeg(ffmpeg), () => active)).rejects.toThrow('terminate');
    expect(canUseThreads()).toBe(true);
  });

  it('reports an error when neither core starts', async () => {
    const { loadFFmpeg } = await importFresh();
    const ffmpeg = new FakeFFmpeg({ failToStart: ['mt', 'st'] });
    await expect(loadFFmpeg(asFFmpeg(ffmpeg))).rejects.toThrow('st core failed to start');
  });

  it('reuses a load, but loads again once the worker has been terminated', async () => {
    const { loadFFmpeg } = await importFresh();
    const ffmpeg = new FakeFFmpeg();
    await loadFFmpeg(asFFmpeg(ffmpeg));
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt']);
    // E.g. the worker stopped responding and was stopped.
    ffmpeg.terminate();
    await loadFFmpeg(asFFmpeg(ffmpeg));
    expect(ffmpeg.loads).toEqual(['mt', 'mt']);
  });
});

describe('convertFile', () => {
  const run = async (ffmpeg: FakeFFmpeg, signal?: AbortSignal) => {
    const { convertFile } = await importFresh();
    const alerts: [string, string][] = [];
    const statuses: string[] = [];
    const onOutput = vi.fn();
    await convertFile(asFFmpeg(ffmpeg), {
      file: new File(['input'], 'in.wav'),
      ffmpegArgs: ['-i', 'in.wav', 'out.mp3'],
      outputFilename: 'out.mp3',
      knownTimeline: true,
      signal,
      isActive: () => !signal?.aborted,
      onAlert: (severity, message) => alerts.push([severity, message]),
      onStatus: ({ stage }) => statuses.push(stage),
      onLog: () => {},
      onOutput,
    });
    return { alerts, statuses, onOutput };
  };
  // How ffmpeg.wasm reports the multi-threaded core running out of memory: the core throws
  // the string 'unwind', and ffmpeg.wasm then fails reading its message.
  const CRASH = "TypeError: Cannot read properties of undefined (reading 'startsWith')";
  const crashWith = (failing: Core) => async (core: Core) => {
    if (core === failing) throw CRASH;
    return 0;
  };

  it('retries single-threaded when the multi-threaded core crashes', async () => {
    const ffmpeg = new FakeFFmpeg({ exec: crashWith('mt') });
    const { alerts, statuses, onOutput } = await run(ffmpeg);
    expect(ffmpeg.loads).toEqual(['mt', 'st']);
    expect(onOutput).toHaveBeenCalledOnce();
    expect(alerts.some(([severity, message]) => severity === 'warning' && /trying again without multi-threading/.test(message))).toBe(true);
    expect(alerts.at(-1)?.[0]).toBe('success');
    expect(statuses).not.toContain('Conversion failed');
    expect(statuses.at(-1)).toBe('Conversion complete');
  });

  it('retries only once', async () => {
    const ffmpeg = new FakeFFmpeg({ exec: async () => { throw new Error('Aborted(OOM)'); } });
    const { alerts, statuses, onOutput } = await run(ffmpeg);
    expect(ffmpeg.loads).toEqual(['mt', 'st']);
    expect(onOutput).not.toHaveBeenCalled();
    expect(alerts.at(-1)).toEqual(['error', expect.stringMatching(/ran out of memory/)]);
    expect(statuses.at(-1)).toBe('Conversion failed');
  });

  it('says when the multi-threaded core failed to start', async () => {
    const ffmpeg = new FakeFFmpeg({ failToStart: ['mt'] });
    const { alerts, onOutput } = await run(ffmpeg);
    expect(onOutput).toHaveBeenCalledOnce();
    expect(alerts).toContainEqual(['info', expect.stringMatching(/failed to start in this browser/)]);
  });

  it('does not retry when already single-threaded', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    const ffmpeg = new FakeFFmpeg({ exec: async () => { throw new Error('Aborted(OOM)'); } });
    const { alerts } = await run(ffmpeg);
    expect(ffmpeg.loads).toEqual(['st']);
    expect(alerts.at(-1)).toEqual(['error', expect.stringMatching(/ran out of memory/)]);
  });

  it('does not retry running out of memory for files, which both cores hold the same way', async () => {
    const ffmpeg = new FakeFFmpeg();
    ffmpeg.readFile.mockRejectedValue(new Error('Array buffer allocation failed'));
    const { alerts } = await run(ffmpeg);
    expect(ffmpeg.loads).toEqual(['mt']);
    expect(alerts.at(-1)).toEqual(['error', expect.stringMatching(/ran out of memory/)]);
  });

  describe('when FFmpeg stops responding', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('stops the multi-threaded core and retries single-threaded', async () => {
      const { STALL_TIMEOUT_MS } = await importFresh();
      const ffmpeg = new FakeFFmpeg();
      ffmpeg.exec = async () => (ffmpeg.core === 'mt' ? ffmpeg.hang() : 0);
      const conversion = run(ffmpeg);
      await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 1000);
      const { alerts, statuses, onOutput } = await conversion;
      expect(ffmpeg.loads).toEqual(['mt', 'st']);
      expect(onOutput).toHaveBeenCalledOnce();
      expect(alerts).toContainEqual(['warning', expect.stringMatching(/stopped responding, so trying again without multi-threading/)]);
      expect(statuses.at(-1)).toBe('Conversion complete');
    });

    it('waits while FFmpeg keeps logging, however long the conversion takes', async () => {
      const { STALL_TIMEOUT_MS } = await importFresh();
      const ffmpeg = new FakeFFmpeg();
      let finish!: (code: number) => void;
      ffmpeg.exec = () => new Promise<number>(resolve => { finish = resolve; });
      const conversion = run(ffmpeg);
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS - 1000);
        ffmpeg.log('frame=    1 fps=0.0 q=0.0 size=       0kB time=00:00:00.00 bitrate=N/A speed=   0x');
      }
      finish(0);
      const { statuses } = await conversion;
      expect(ffmpeg.loads).toEqual(['mt']);
      expect(ffmpeg.terminations).toBe(0);
      expect(statuses.at(-1)).toBe('Conversion complete');
    });

    it('does not stop the single-threaded core', async () => {
      vi.stubGlobal('crossOriginIsolated', false);
      const { STALL_TIMEOUT_MS } = await importFresh();
      const ffmpeg = new FakeFFmpeg();
      let finish!: (code: number) => void;
      ffmpeg.exec = () => new Promise<number>(resolve => { finish = resolve; });
      const conversion = run(ffmpeg);
      await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS * 3);
      finish(0);
      const { statuses } = await conversion;
      expect(ffmpeg.terminations).toBe(0);
      expect(statuses.at(-1)).toBe('Conversion complete');
    });
  });

  describe('keeping the converted file on disk', () => {
    it('has FFmpeg write the output to the browser\'s private storage, hands it to onOutput, and downloads it from there', async () => {
      keepOnDisk();
      const ffmpeg = new FakeFFmpeg();
      const { alerts, statuses, onOutput } = await run(ffmpeg);
      // Our worker mounts a folder holding the file on disk, and FFmpeg writes there.
      expect(ffmpeg.mounts).toContainEqual(['OPFS', { folder: FOLDER, name: 'out.mp3' }, '/output']);
      expect(ffmpeg.execs).toEqual([['-i', '/input/in.wav', '/output/out.mp3']]);
      // The folder is unmounted, which closes the file, before the page reads it.
      expect(ffmpeg.unmounts).toContain('/output');
      expect(storedOutput).toHaveBeenCalledWith(FOLDER, 'out.mp3');
      // It's never copied out of FFmpeg's worker.
      expect(ffmpeg.readFile).not.toHaveBeenCalled();
      expect(downloadFile).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), 'out.mp3');
      // The page receives the disk-backed File and its OPFS folder so it can preview, re-download,
      // or chain it as the next input, and owns deleting the folder once done.
      expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({
        url: expect.stringMatching(/^blob:/),
        filename: 'out.mp3',
        size: 'converted'.length,
        inputSize: 'input'.length,
        storageFolder: FOLDER,
        file: expect.any(File),
      }));
      expect(onOutput.mock.calls[0][0].file.type).toBe('audio/mpeg');
      expect(discardOutput).not.toHaveBeenCalled();
      expect(alerts.at(-1)?.[0]).toBe('success');
      expect(statuses.at(-1)).toBe('Conversion complete');
    });

    it('holds the output in memory where the browser has no private storage', async () => {
      const ffmpeg = new FakeFFmpeg();
      const { onOutput } = await run(ffmpeg);
      expect(ffmpeg.mounts.map(([type]) => type)).toEqual(['WORKERFS']);
      expect(ffmpeg.execs).toEqual([['-i', '/input/in.wav', 'out.mp3']]);
      expect(ffmpeg.readFile).toHaveBeenCalledOnce();
      expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'out.mp3',
        size: 3,
        inputSize: 'input'.length,
        file: expect.any(File),
      }));
      expect(onOutput.mock.calls[0][0].storageFolder).toBeUndefined();
      expect(onOutput.mock.calls[0][0].file.type).toBe('audio/mpeg');
    });

    it('holds the output in memory when the worker can\'t open the file on disk', async () => {
      keepOnDisk();
      const ffmpeg = new FakeFFmpeg();
      ffmpeg.canMountDisk = false;
      const { onOutput } = await run(ffmpeg);
      expect(ffmpeg.execs).toEqual([['-i', '/input/in.wav', 'out.mp3']]);
      expect(ffmpeg.readFile).toHaveBeenCalledOnce();
      expect(onOutput).toHaveBeenCalledOnce();
      // Whatever the worker made on disk is deleted.
      expect(discardOutput).toHaveBeenCalledWith(FOLDER);
    });

    it('deletes the file on disk when the conversion fails', async () => {
      keepOnDisk();
      const ffmpeg = new FakeFFmpeg({ exec: async () => 1 });
      const { alerts, onOutput } = await run(ffmpeg);
      expect(ffmpeg.unmounts).toContain('/output');
      expect(discardOutput).toHaveBeenCalledWith(FOLDER);
      expect(onOutput).not.toHaveBeenCalled();
      expect(alerts.at(-1)).toEqual(['error', expect.stringMatching(/exited with code 1/)]);
    });

    it('tries again in memory when the browser\'s storage fills up', async () => {
      keepOnDisk();
      // FFmpeg fails with this when a write to disk is refused for lack of space.
      const ffmpeg: FakeFFmpeg = new FakeFFmpeg({
        exec: async () => {
          if (ffmpeg.execs.length > 1) return 0;
          ffmpeg.log('Error writing trailer of /output/out.mp3: No space left on device');
          return 1;
        },
      });
      const { alerts, statuses, onOutput } = await run(ffmpeg);
      expect(ffmpeg.execs).toEqual([['-i', '/input/in.wav', '/output/out.mp3'], ['-i', '/input/in.wav', 'out.mp3']]);
      // The incomplete file on disk is deleted, and the second attempt's is read from memory.
      expect(discardOutput).toHaveBeenCalledWith(FOLDER);
      expect(ffmpeg.readFile).toHaveBeenCalledOnce();
      expect(onOutput).toHaveBeenCalledOnce();
      expect(alerts).toContainEqual(['warning', expect.stringMatching(/storage for this site filled up/)]);
      expect(alerts.at(-1)?.[0]).toBe('success');
      expect(statuses).not.toContain('Conversion failed');
    });

    it('keeps the output on disk after retrying single-threaded', async () => {
      keepOnDisk();
      const ffmpeg = new FakeFFmpeg({ exec: crashWith('mt') });
      const { alerts } = await run(ffmpeg);
      expect(ffmpeg.loads).toEqual(['mt', 'st']);
      // The crashed attempt's file is deleted at once, and the retry's is downloaded from disk.
      expect(discardOutput).toHaveBeenCalledOnce();
      expect(ffmpeg.readFile).not.toHaveBeenCalled();
      expect(downloadFile).toHaveBeenCalledOnce();
      expect(alerts.at(-1)?.[0]).toBe('success');
    });
  });

  it('does not retry errors FFmpeg reports', async () => {
    const ffmpeg = new FakeFFmpeg({ exec: async () => 1 });
    const { alerts } = await run(ffmpeg);
    expect(ffmpeg.loads).toEqual(['mt']);
    expect(alerts.at(-1)).toEqual(['error', expect.stringMatching(/exited with code 1/)]);
  });

  it('cancels cooperatively via AbortSignal without terminating the worker or retrying single-threaded', async () => {
    keepOnDisk();
    const controller = new AbortController();
    const ffmpeg = new FakeFFmpeg({
      exec: (_core, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
        controller.abort();
      }),
    });
    const { alerts, statuses, onOutput } = await run(ffmpeg, controller.signal);
    expect(ffmpeg.loads).toEqual(['mt']);
    expect(ffmpeg.terminations).toBe(0);
    expect(ffmpeg.loaded).toBe(true);
    // Worker stayed alive, so both mounts were cleanly released and the partial OPFS folder discarded.
    expect(ffmpeg.unmounts).toContain('/input');
    expect(ffmpeg.unmounts).toContain('/output');
    expect(discardOutput).toHaveBeenCalledWith(FOLDER);
    expect(onOutput).not.toHaveBeenCalled();
    expect(statuses).not.toContain('Conversion failed');
    expect(alerts.some(([severity]) => severity === 'error')).toBe(false);
  });

  it('ignores logs emitted before input mounting completes', async () => {
    const { convertFile } = await importFresh();
    const ffmpeg = new FakeFFmpeg();
    const originalMount = ffmpeg.mount;
    ffmpeg.mount = async (type, options, mountPoint) => {
      // Simulate a previous probe emitting an error/trace log while draining in the worker queue.
      ffmpeg.log('[trace_headers @ 0x1] error from earlier probe');
      return originalMount(type, options, mountPoint);
    };
    const capturedLogs: string[] = [];
    const alerts: [string, string][] = [];
    await convertFile(asFFmpeg(ffmpeg), {
      file: new File(['input'], 'in.wav'),
      ffmpegArgs: ['-i', 'in.wav', 'out.mp3'],
      outputFilename: 'out.mp3',
      knownTimeline: true,
      isActive: () => true,
      onAlert: (severity, message) => alerts.push([severity, message]),
      onStatus: () => {},
      onLog: message => capturedLogs.push(message),
      onOutput: vi.fn(),
    });
    expect(capturedLogs).toEqual([]);
    expect(alerts.at(-1)?.[0]).toBe('success');
  });

  describe('multi-pass target-size plans', () => {
    it('executes Pass 1 then Pass 2 for 2-Pass ABR and deletes pass log files afterward', async () => {
      const { convertFile } = await importFresh();
      const ffmpeg = new FakeFFmpeg();
      const onOutput = vi.fn();
      const statuses: string[] = [];
      await convertFile(asFFmpeg(ffmpeg), {
        file: new File(['input'], 'in.mp4'),
        ffmpegArgs: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '1000k', '-pass', '2', 'out.mp4'],
        multiPass: {
          kind: 'two-pass',
          pass1Args: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '1000k', '-pass', '1', '-an', '-f', 'null', '-'],
          pass2Args: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '1000k', '-pass', '2', 'out.mp4'],
          passLogFiles: ['ffmpeg2pass-0.log', 'ffmpeg2pass-0.log.mbtree'],
        },
        outputFilename: 'out.mp4',
        knownTimeline: true,
        isActive: () => true,
        onAlert: () => {},
        onStatus: ({ stage }) => statuses.push(stage),
        onLog: () => {},
        onOutput,
      });
      expect(ffmpeg.execs).toEqual([
        ['-i', '/input/in.mp4', '-c:v', 'libx264', '-b:v', '1000k', '-pass', '1', '-an', '-f', 'null', '-'],
        ['-i', '/input/in.mp4', '-c:v', 'libx264', '-b:v', '1000k', '-pass', '2', 'out.mp4'],
      ]);
      expect(statuses).toContain('Converting (Pass 1/2)');
      expect(statuses).toContain('Converting (Pass 2/2)');
      expect(ffmpeg.deletedFiles).toContain('ffmpeg2pass-0.log');
      expect(ffmpeg.deletedFiles).toContain('ffmpeg2pass-0.log.mbtree');
      expect(onOutput).toHaveBeenCalledOnce();
    });

    it('keeps the Pass 1 CRF output in CRF-First + 2-Pass Fallback when it fits within maxBytes', async () => {
      const { convertFile } = await importFresh();
      const ffmpeg = new FakeFFmpeg();
      ffmpeg.readFile.mockResolvedValue(new Uint8Array(500)); // 500 B <= 1000 B cap
      const onOutput = vi.fn();
      await convertFile(asFFmpeg(ffmpeg), {
        file: new File(['input'], 'in.mp4'),
        ffmpegArgs: ['-i', 'in.mp4', '-c:v', 'libx264', '-crf', '23', 'out.mp4'],
        multiPass: {
          kind: 'crf-then-two-pass',
          crfArgs: ['-i', 'in.mp4', '-c:v', 'libx264', '-crf', '23', 'out.mp4'],
          pass1Args: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '500k', '-pass', '1', '-an', '-f', 'null', '-'],
          pass2Args: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '500k', '-pass', '2', 'out.mp4'],
          maxBytes: 1000,
          passLogFiles: ['ffmpeg2pass-0.log'],
        },
        outputFilename: 'out.mp4',
        knownTimeline: true,
        isActive: () => true,
        onAlert: () => {},
        onStatus: () => {},
        onLog: () => {},
        onOutput,
      });
      expect(ffmpeg.execs).toHaveLength(1);
      expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ size: 500 }));
    });

    it('falls back to 2-Pass ABR when CRF Pass 1 exceeds maxBytes', async () => {
      const { convertFile } = await importFresh();
      const ffmpeg = new FakeFFmpeg();
      ffmpeg.readFile
        .mockResolvedValueOnce(new Uint8Array(2000)) // CRF output exceeds 1000 B cap
        .mockResolvedValueOnce(new Uint8Array(900)); // Fallback 2-pass output fits
      const onOutput = vi.fn();
      const statuses: string[] = [];
      await convertFile(asFFmpeg(ffmpeg), {
        file: new File(['input'], 'in.mp4'),
        ffmpegArgs: ['-i', 'in.mp4', '-c:v', 'libx264', '-crf', '23', 'out.mp4'],
        multiPass: {
          kind: 'crf-then-two-pass',
          crfArgs: ['-i', 'in.mp4', '-c:v', 'libx264', '-crf', '23', 'out.mp4'],
          pass1Args: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '500k', '-pass', '1', '-an', '-f', 'null', '-'],
          pass2Args: ['-i', 'in.mp4', '-c:v', 'libx264', '-b:v', '500k', '-pass', '2', 'out.mp4'],
          maxBytes: 1000,
          passLogFiles: ['ffmpeg2pass-0.log'],
        },
        outputFilename: 'out.mp4',
        knownTimeline: true,
        isActive: () => true,
        onAlert: () => {},
        onStatus: ({ stage }) => statuses.push(stage),
        onLog: () => {},
        onOutput,
      });
      expect(ffmpeg.execs).toHaveLength(3);
      expect(statuses).toContain('Converting (CRF pass)');
      expect(statuses).toContain('Converting (Fallback Pass 1/2)');
      expect(statuses).toContain('Converting (Fallback Pass 2/2)');
      expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ size: 900 }));
    });
  });
});
