import { describe, expect, it } from 'vitest';
import { fileFromBytes, parseFFmpegDuration, withFallbackMimeType } from './ffmpegFs';

describe('ffmpegFs helpers', () => {
  it('parses FFmpeg Duration log lines into positive seconds', () => {
    expect(parseFFmpegDuration('  Duration: 01:02:03.50, start: 0.000000')).toBe(3723.5);
    expect(parseFFmpegDuration('  Duration: 00:00:00.00, bitrate: N/A')).toBeUndefined();
    expect(parseFFmpegDuration('frame= 120 fps=30')).toBeUndefined();
  });

  it('adds a fallback MIME type only when the stored file lacks one', () => {
    const untyped = new File(['abc'], 'clip.mp4');
    const typed = withFallbackMimeType(untyped, 'clip.mp4', 'video/mp4');
    expect(typed.type).toBe('video/mp4');
    expect(typed.name).toBe('clip.mp4');

    const alreadyTyped = new File(['abc'], 'clip.mp4', { type: 'video/mp4' });
    expect(withFallbackMimeType(alreadyTyped, 'clip.mp4', 'application/octet-stream')).toBe(alreadyTyped);
  });

  it('wraps plain and shared-buffer Uint8Arrays into a File with the given MIME type', () => {
    const plain = fileFromBytes(new Uint8Array([1, 2, 3]), 'out.mp3', 'audio/mpeg');
    expect(plain.name).toBe('out.mp3');
    expect(plain.type).toBe('audio/mpeg');
    expect(plain.size).toBe(3);
  });
});
