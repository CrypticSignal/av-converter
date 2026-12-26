import { describe, expect, it } from 'vitest';
import { isImageFile, isVideoFile } from './fileType';

describe('isVideoFile', () => {
  it('uses the MIME type when there is one', () => {
    expect(isVideoFile({ name: 'clip.mp4', type: 'video/mp4' })).toBe(true);
    expect(isVideoFile({ name: 'anim.gif', type: 'image/gif' })).toBe(true);
    expect(isVideoFile({ name: 'photo.png', type: 'image/png' })).toBe(false);
    expect(isVideoFile({ name: 'song.mp3', type: 'audio/mpeg' })).toBe(false);
    expect(isVideoFile({ name: 'song.m4a', type: 'audio/mp4' })).toBe(false);
  });

  it('falls back to the extension without a MIME type', () => {
    expect(isVideoFile({ name: 'movie.MKV', type: '' })).toBe(true);
    expect(isVideoFile({ name: 'clip.mxf', type: '' })).toBe(true);
    expect(isVideoFile({ name: 'clip.nut', type: '' })).toBe(true);
    expect(isVideoFile({ name: 'clip.dv', type: '' })).toBe(true);
    expect(isVideoFile({ name: 'anim.apng', type: '' })).toBe(true);
    expect(isVideoFile({ name: 'track.flac', type: '' })).toBe(false);
    expect(isVideoFile({ name: 'photo.webp', type: '' })).toBe(false);
    expect(isVideoFile({ name: 'noextension', type: '' })).toBe(false);
  });
});

describe('isImageFile', () => {
  it('identifies still images by MIME type or extension while excluding GIF', () => {
    expect(isImageFile({ name: 'photo.png', type: 'image/png' })).toBe(true);
    expect(isImageFile({ name: 'photo.HEIC', type: '' })).toBe(true);
    expect(isImageFile({ name: 'photo.avif', type: '' })).toBe(true);
    expect(isImageFile({ name: 'anim.gif', type: 'image/gif' })).toBe(false);
    expect(isImageFile({ name: 'clip.mp4', type: 'video/mp4' })).toBe(false);
    expect(isImageFile({ name: 'song.wav', type: 'audio/wav' })).toBe(false);
  });
});
