import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../formats';
import { estimateOutputBytes } from './estimateOutputSize';

describe('estimateOutputBytes', () => {
  it('estimates audio sizes from bitrate and trim duration', () => {
    const full = estimateOutputBytes({
      fileSize: 50_000_000,
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'audio', mp3Bitrate: '192' },
      hasVideoStream: false,
      isImageInput: false,
      duration: 100,
    });
    // 192 kbps * 100s / 8 = 2,400,000 bytes
    expect(full).toBe(2_400_000);

    const trimmed = estimateOutputBytes({
      fileSize: 50_000_000,
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'audio', mp3Bitrate: '192' },
      hasVideoStream: false,
      isImageInput: false,
      duration: 100,
      trim: { start: 10, end: 35 },
    });
    expect(trimmed).toBe(600_000);
  });

  it('returns the exact target size in bytes when video target-size mode is selected', () => {
    const est = estimateOutputBytes({
      fileSize: 100_000_000,
      codec: 'MP3',
      settings: {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'libx264',
        videoQualityMode: 'size',
        videoTargetMb: '8',
      },
      hasVideoStream: true,
      isImageInput: false,
      duration: 60,
    });
    expect(est).toBe(8 * 1024 * 1024);
  });

  it('scales video CRF estimates down when resolution, FPS, or CRF decreases quality', () => {
    const base = estimateOutputBytes({
      fileSize: 40_000_000,
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'libx264', x264Crf: '23', videoAudio: 'none' },
      hasVideoStream: true,
      isImageInput: false,
      duration: 60,
      width: 1920,
      height: 1080,
      fps: 60,
    })!;
    const smaller = estimateOutputBytes({
      fileSize: 40_000_000,
      codec: 'MP3',
      settings: {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'libx264',
        x264Crf: '29',
        videoWidth: '50%',
        videoFps: '30',
        videoAudio: 'none',
      },
      hasVideoStream: true,
      isImageInput: false,
      duration: 60,
      width: 1920,
      height: 1080,
      fps: 60,
    })!;
    expect(smaller).toBeLessThan(base / 4);
  });

  it('scales copy remux proportionally to trimmed duration', () => {
    const est = estimateOutputBytes({
      fileSize: 100_000_000,
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'copy' },
      hasVideoStream: true,
      isImageInput: false,
      duration: 100,
      trim: { start: 0, end: 25 },
    });
    expect(est).toBe(25_000_000);
  });

  it('estimates image sizes for PNG, WebP, and JPEG with quality scaling', () => {
    const lowQ = estimateOutputBytes({
      fileSize: 5_000_000,
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'image', imageFormat: 'webp', imageQuality: '30' },
      hasVideoStream: true,
      isImageInput: true,
      width: 1920,
      height: 1080,
    })!;
    const highQ = estimateOutputBytes({
      fileSize: 5_000_000,
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'image', imageFormat: 'webp', imageQuality: '95' },
      hasVideoStream: true,
      isImageInput: true,
      width: 1920,
      height: 1080,
    })!;
    expect(highQ).toBeGreaterThan(lowQ * 2);
  });

  it('returns null when neither file size nor duration is known', () => {
    expect(estimateOutputBytes({
      fileSize: 0,
      codec: 'MP3',
      settings: DEFAULT_SETTINGS,
      hasVideoStream: false,
      isImageInput: false,
    })).toBeNull();
  });
});
