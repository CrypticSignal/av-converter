/**
 * FFmpeg's worker, which runs the FFmpeg core. FFmpeg.load() starts this in place of
 * ffmpeg.wasm's own worker (its classWorkerURL option; see convertFile.ts).
 *
 * It's a TypeScript copy of @ffmpeg/ffmpeg's worker (dist/esm/worker.js in version 0.13.0), so
 * it answers the same requests in the same way, with one addition: it can mount a folder whose
 * file is kept on disk, in the browser's private storage, rather than in memory (see
 * diskFileSystem.ts). FFmpeg writes its output there, so a large output doesn't have to fit in
 * memory. ffmpeg.wasm's own worker can only mount the file systems built into the core, and a
 * file there can only be opened for FFmpeg's use from inside the worker, hence our own.
 *
 * The cores' files are always given by URL here, and this runs as a module worker, so unlike
 * the original it imports the core directly rather than trying importScripts and a CDN first,
 * and doesn't guess the other files' URLs from the core's.
 */
import { createDiskFileSystem, DISK_FS, type DiskMountOptions, type EmscriptenFS, type SyncFile } from './diskFileSystem';

/** The parts of the core's Emscripten file system used here, and by the disk file system. */
interface FileSystem extends EmscriptenFS {
  open(path: string, flags: string): { fd: number };
  getStreamChecked(fd: number): unknown;
  read(stream: unknown, buffer: Uint8Array, offset: number, length: number, position?: number): number;
  write(stream: unknown, buffer: Uint8Array, offset: number, length: number, position?: number): number;
  close(stream: unknown): void;
  readFile(path: string, options: { encoding?: string }): Uint8Array | string;
  writeFile(path: string, data: Uint8Array | string): void;
  unlink(path: string): void;
  rename(oldPath: string, newPath: string): void;
  mkdir(path: string): void;
  rmdir(path: string): void;
  readdir(path: string): string[];
  stat(path: string): { mode: number };
  isDir(mode: number): boolean;
  filesystems: Record<string, unknown>;
  mount(type: unknown, options: unknown, mountPoint: string): void;
  unmount(mountPoint: string): void;
}

/** A started FFmpeg core (see vendor/ffmpeg-core). */
interface Core {
  FS: FileSystem;
  ret: number;
  exec(...args: string[]): number | Promise<number>;
  ffprobe(...args: string[]): number | Promise<number>;
  reset(): void;
  setTimeout(timeout: number): void;
  setAbortFlag(flag: Int32Array): void;
  setThreads(threads: number): void;
  setLogger(logger: (data: unknown) => void): void;
  setProgress(handler: (data: unknown) => void): void;
}

type CreateCore = (options: { mainScriptUrlOrBlob: string }) => Promise<Core>;

/** The worker's side of its messages. The DOM's Worker type has the same two members. */
const scope = self as unknown as Pick<Worker, 'postMessage' | 'onmessage'>;

let ffmpeg: Core | undefined;
let queue: Promise<void> = Promise.resolve();

/** Starts the core. convertFile.ts always gives coreURL and wasmURL (0.13 has no separate thread worker file). */
const load = async ({ coreURL, wasmURL, threads }: { coreURL: string; wasmURL: string; threads?: number }) => {
  // A second core would leak the first one's memory and threads; terminate() and load() again to switch.
  if (ffmpeg) return false;
  const createCore: CreateCore = (await import(/* @vite-ignore */ coreURL)).default;
  if (!createCore) throw new Error('failed to import ffmpeg-core.js');
  try {
    ffmpeg = await createCore({
      // As in ffmpeg.wasm: the core finds its .wasm file from this, encoded in the URL hash
      // (the multi-threaded core's threads also start from coreURL).
      mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL }))}`,
    });
  } catch (error) {
    if (error instanceof WebAssembly.CompileError || /magic/i.test(String(error))) {
      throw new Error(`${wasmURL} is not a WebAssembly file (${String(error)})`, { cause: error });
    }
    if (String(error).includes('not cross-origin isolated')) {
      throw new Error(
        '@ffmpeg/core-mt needs SharedArrayBuffer: serve the page with the headers '
        + 'Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp '
        + '(or credentialless), or use the single-threaded @ffmpeg/core',
        { cause: error },
      );
    }
    throw error;
  }
  if (threads !== undefined) ffmpeg.setThreads(threads);
  ffmpeg.setLogger(data => scope.postMessage({ type: 'LOG', data }));
  ffmpeg.setProgress(data => scope.postMessage({ type: 'PROGRESS', data }));
  return true;
};

const run = async (
  core: Core,
  command: 'exec' | 'ffprobe',
  { args, timeout = -1, abortFlag }: { args: string[]; timeout?: number; abortFlag?: Int32Array },
) => {
  core.setTimeout(timeout);
  if (abortFlag) core.setAbortFlag(abortFlag);
  try {
    await core[command](...args);
    return core.ret;
  } finally {
    core.reset();
  }
};

/**
 * The files on disk that are open for a mounted folder, by the folder's path. They stay open
 * (and locked against everything else, including the page) until the folder is unmounted.
 */
const diskFiles = new Map<string, SyncFile>();

/**
 * Mounts a folder at `mountPoint` holding one empty file, `name`, kept on disk in `folder` of
 * the browser's private storage (see diskFileSystem.ts for why and how).
 *
 * Returns false if the browser can't do this (no private storage, as in some private windows, or
 * a name it won't store). Nothing is mounted then, and the caller writes to memory instead.
 */
const mountDisk = async (fs: FileSystem, { folder, name }: DiskMountOptions, mountPoint: string) => {
  let file: SyncFile | undefined;
  try {
    // Walk down from the private storage's root, creating the folders on the way.
    let directory = await navigator.storage.getDirectory();
    for (const part of folder) directory = await directory.getDirectoryHandle(part, { create: true });
    const handle = await directory.getFileHandle(name, { create: true });
    // Synchronous access is what FFmpeg needs: its reads and writes can't wait for a promise.
    // Only a worker may open a file this way, and only one at a time.
    file = await (handle as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncFile> }).createSyncAccessHandle();
    file.truncate(0); // Empty, in case a file of this name was left there.
    fs.mount(createDiskFileSystem(fs), { files: [{ name, file }] }, mountPoint);
  } catch (error) {
    file?.close();
    console.warn('The converted file can\'t be kept on disk here, so it will be held in memory.', error);
    return false;
  }
  diskFiles.set(mountPoint, file);
  return true;
};

/** Unmounts a folder. If its file is on disk, closes it, so the page can then read or delete it. */
const unmount = (fs: FileSystem, mountPoint: string) => {
  fs.unmount(mountPoint);
  const file = diskFiles.get(mountPoint);
  if (!file) return;
  diskFiles.delete(mountPoint);
  try {
    file.flush(); // Make sure everything written is on disk first.
  } finally {
    file.close();
  }
};

// Emscripten's FS throws ErrnoError objects, which aren't Errors and only carry an errno.
const ERRNO: Record<number, string> = {
  2: 'EACCES: permission denied',
  8: 'EBADF: bad file descriptor',
  10: 'EBUSY: resource busy',
  20: 'EEXIST: file already exists',
  28: 'EINVAL: invalid argument',
  31: 'EISDIR: is a directory',
  44: 'ENOENT: no such file or directory',
  54: 'ENOTDIR: not a directory',
  55: 'ENOTEMPTY: directory not empty',
  63: 'EPERM: operation not permitted',
};

const toError = (error: unknown): Error => {
  const errno = (error as { errno?: number })?.errno;
  if (errno !== undefined) return new Error(`ErrnoError: ${ERRNO[errno] ?? `errno ${errno}`}`);
  if (error instanceof Error) {
    // Structured clone resets custom Error names like WebAssembly.RuntimeError to "Error" in
    // browsers, so preserve the RuntimeError prefix in message for @ffmpeg/ffmpeg's crash check.
    if (error.name === 'RuntimeError') return new Error(`RuntimeError: ${error.message}`);
    return error;
  }
  return new Error(String(error));
};

// Only transfer standalone ArrayBuffers: transferring a subarray detaches the parent buffer,
// and SharedArrayBuffers aren't transferable.
const toTransferList = (data: unknown): Transferable[] =>
  data instanceof Uint8Array
  && data.buffer instanceof ArrayBuffer
  && data.byteOffset === 0
  && data.byteLength === data.buffer.byteLength
    ? [data.buffer]
    : [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each request has its own data
type Request = { id: number; type: string; data: any };

const handle = async ({ type, data }: Request): Promise<unknown> => {
  if (type === 'LOAD') return load(data);
  if (!ffmpeg) throw new Error('ffmpeg is not loaded, call `await ffmpeg.load()` first');
  const fs = ffmpeg.FS;
  switch (type) {
    case 'EXEC': return run(ffmpeg, 'exec', data);
    case 'FFPROBE': return run(ffmpeg, 'ffprobe', data);
    case 'OPEN': return fs.open(data.path, data.flags).fd;
    case 'READ': {
      const buffer = new Uint8Array(data.length);
      const count = fs.read(fs.getStreamChecked(data.fd), buffer, 0, data.length, data.position);
      return count < data.length ? buffer.slice(0, count) : buffer;
    }
    case 'WRITE': return fs.write(fs.getStreamChecked(data.fd), data.data, 0, data.data.length, data.position);
    case 'CLOSE': fs.close(fs.getStreamChecked(data.fd)); return true;
    case 'WRITE_FILE': fs.writeFile(data.path, data.data); return true;
    case 'READ_FILE': return fs.readFile(data.path, { encoding: data.encoding });
    case 'DELETE_FILE': fs.unlink(data.path); return true;
    case 'RENAME': fs.rename(data.oldPath, data.newPath); return true;
    case 'CREATE_DIR': fs.mkdir(data.path); return true;
    case 'LIST_DIR': return fs.readdir(data.path).map(name => ({
      name, isDir: fs.isDir(fs.stat(`${data.path}/${name}`).mode),
    }));
    case 'DELETE_DIR': fs.rmdir(data.path); return true;
    case 'MOUNT': {
      // Our own file system, which isn't one of the core's (see diskFileSystem.ts).
      if (data.fsType === DISK_FS) return mountDisk(fs, data.options, data.mountPoint);
      if (!Object.hasOwn(fs.filesystems, data.fsType)) return false;
      fs.mount(fs.filesystems[data.fsType], data.options, data.mountPoint);
      return true;
    }
    case 'UNMOUNT': unmount(fs, data.mountPoint); return true;
    default: throw new Error('unknown message type');
  }
};

const handleMessage = async ({ data: request }: MessageEvent<Request>): Promise<void> => {
  let result: unknown;
  try {
    result = await handle(request);
  } catch (error) {
    const wrapped = toError(error);
    try {
      scope.postMessage({ id: request.id, type: 'ERROR', data: wrapped });
    } catch {
      scope.postMessage({ id: request.id, type: 'ERROR', data: wrapped.message || wrapped.toString() });
    }
    return;
  }
  scope.postMessage({ id: request.id, type: request.type, data: result }, toTransferList(result));
};

// Serialize messages so async exec()/ffprobe() calls can't interleave with FS calls.
scope.onmessage = (event: MessageEvent<Request>) => {
  queue = queue.then(() => handleMessage(event)).catch(() => {});
};
