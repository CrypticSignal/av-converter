import { describe, expect, it } from 'vitest';
import { extensionOf, withoutExtension } from './filename';

describe('filename helpers', () => {
  it('extracts lowercase extensions without the leading dot', () => {
    expect(extensionOf('movie.MKV')).toBe('mkv');
    expect(extensionOf('song.final.wav')).toBe('wav');
    expect(extensionOf('README')).toBe('');
    expect(extensionOf('trailing.')).toBe('');
    expect(extensionOf('.recording')).toBe('');
    expect(extensionOf('.hidden.mp4')).toBe('mp4');
  });

  it('strips only the final extension when deriving default output names', () => {
    expect(withoutExtension('song.final.wav')).toBe('song.final');
    expect(withoutExtension('clip.mp4')).toBe('clip');
    expect(withoutExtension('README')).toBe('README');
    expect(withoutExtension('.recording')).toBe('.recording');
    expect(withoutExtension('.hidden.mp4')).toBe('.hidden');
  });
});
