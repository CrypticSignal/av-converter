/**
 * Lazy-loads libheif-js only when a user picks a .heic/.heif image, keeping the initial
 * bundle free of the HEIF decoder while staying strictly same-origin under the site's CSP.
 */
import { extensionOf } from './filename';

interface HeifImage {
  get_width(): number;
  get_height(): number;
  display(imageData: ImageData, callback: (displayData: ImageData | null) => void): void;
  free?(): void;
}

interface LibHeifModule {
  HeifDecoder: new () => { decode(data: Uint8Array): HeifImage[] };
}

const MAX_DIM = 16384;
const MAX_PIXELS = 100_000_000;

let modulePromise: Promise<LibHeifModule> | null = null;

const loadLibHeif = (): Promise<LibHeifModule> => {
  if (!modulePromise) {
    const load = import('libheif-js/libheif-wasm/libheif-bundle.mjs').then(async mod => {
      const exported = mod.default ?? mod;
      return typeof exported === 'function' ? await exported() : exported;
    });
    modulePromise = load;
    // Allow retrying after transient network or load failures instead of caching the rejection.
    void load.catch(() => {
      if (modulePromise === load) modulePromise = null;
    });
  }
  return modulePromise;
};

/** Whether `file` is a HEIC/HEIF image by extension or MIME type. */
export const isHeifFile = (file: Pick<File, 'name' | 'type'>): boolean => {
  const ext = extensionOf(file.name);
  const type = file.type.toLowerCase();
  return ext === 'heic' || ext === 'heif' || type === 'image/heic' || type === 'image/heif';
};

/** Decode the first frame of a HEIC/HEIF image into a PNG File that FFmpeg and the browser can read. */
export const decodeHeifToPng = async (file: File): Promise<File> => {
  const libheif = await loadLibHeif();
  const decoder = new libheif.HeifDecoder();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const images = decoder.decode(bytes);
  try {
    const img = images?.[0];
    if (!img) throw new Error('No image frames found in HEIF file.');
    const width = img.get_width();
    const height = img.get_height();
    if (
      !Number.isInteger(width)
      || !Number.isInteger(height)
      || width <= 0
      || height <= 0
      || width > MAX_DIM
      || height > MAX_DIM
      || width * height > MAX_PIXELS
    ) {
      throw new Error(`HEIF dimensions out of supported bounds (${width}x${height}).`);
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    const imageData = ctx.createImageData(width, height);
    await new Promise<void>((resolve, reject) => {
      img.display(imageData, displayData => {
        if (!displayData) reject(new Error('Failed to decode HEIF image data.'));
        else {
          ctx.putImageData(displayData, 0, 0);
          resolve();
        }
      });
    });
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Failed to encode decoded HEIF image as PNG.');
    const stem = file.name.replace(/\.(heic|heif)$/i, '') || 'image';
    return new File([blob], `${stem}.png`, { type: 'image/png' });
  } finally {
    for (const frame of images ?? []) frame.free?.();
  }
};
