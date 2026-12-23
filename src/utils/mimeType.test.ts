import { describe, expect, it } from 'vitest';
import { mimeTypeFor, previewKindFor } from './mimeType';

describe('mimeTypeFor', () => {
  it('maps common video, audio, and image extensions case-insensitively', () => {
    expect(mimeTypeFor('clip.MP4')).toBe('video/mp4');
    expect(mimeTypeFor('song.mp3')).toBe('audio/mpeg');
    expect(mimeTypeFor('anim.gif')).toBe('image/gif');
    expect(mimeTypeFor('photo.webp')).toBe('image/webp');
    expect(mimeTypeFor('archive.unknown')).toBe('');
    expect(mimeTypeFor('noext')).toBe('');
  });
});

describe('previewKindFor', () => {
  it('detects preview kind from MIME type or filename extension', () => {
    expect(previewKindFor('clip.mp4')).toBe('video');
    expect(previewKindFor('song.flac')).toBe('audio');
    expect(previewKindFor('anim.apng')).toBe('image');
    expect(previewKindFor('video.nut')).toBe('other');
    expect(previewKindFor('custom.bin', 'video/webm')).toBe('video');
  });
});
