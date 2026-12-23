import { describe, expect, it } from 'vitest';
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
