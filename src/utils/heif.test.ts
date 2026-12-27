import { describe, expect, it, vi } from 'vitest';
import { isHeifFile } from './heif';

describe('isHeifFile', () => {
  it('detects HEIC and HEIF files by extension or MIME type', () => {
    expect(isHeifFile({ name: 'photo.HEIC', type: '' })).toBe(true);
    expect(isHeifFile({ name: 'photo.heif', type: '' })).toBe(true);
    expect(isHeifFile({ name: 'upload.bin', type: 'image/heic' })).toBe(true);
    expect(isHeifFile({ name: 'upload.bin', type: 'image/heif' })).toBe(true);
    expect(isHeifFile({ name: 'photo.jpg', type: 'image/jpeg' })).toBe(false);
    expect(isHeifFile({ name: 'clip.mp4', type: 'video/mp4' })).toBe(false);
  });
});

describe('decodeHeifToPng', () => {
  it('retries loading libheif-js after a transient load failure', async () => {
    vi.resetModules();
    let attempts = 0;
    vi.doMock('libheif-js/libheif-wasm/libheif-bundle.mjs', () => ({
      default: async () => {
        attempts++;
        if (attempts === 1) throw new Error('Network error');
        return { HeifDecoder: class { decode() { return []; } } };
      },
    }));
    const { decodeHeifToPng } = await import('./heif');
    const file = new File([new Uint8Array([0])], 'photo.heic', { type: 'image/heic' });
    await expect(decodeHeifToPng(file)).rejects.toThrow('Network error');
    await expect(decodeHeifToPng(file)).rejects.toThrow('No image frames found in HEIF file.');
    expect(attempts).toBe(2);
    vi.doUnmock('libheif-js/libheif-wasm/libheif-bundle.mjs');
  });
});
