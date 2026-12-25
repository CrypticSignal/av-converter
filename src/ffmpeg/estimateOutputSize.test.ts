import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../config/formats';
import { estimateOutputBytes, estimateUnconstrainedCrfBytes } from './estimateOutputSize';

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

  it('updates target-size estimates dynamically for constraining methods and edited -maxrate, -bufsize, vbv-init, -b:v, and -fs', () => {
    const common = {
      fileSize: 4_000_000, // Small input (< 10 MB target): VBV / bitrate edits must still update the estimated size.
      codec: 'MP3' as const,
      hasVideoStream: true,
      isImageInput: false,
      duration: 60,
    };
    const baseSettings = {
      ...DEFAULT_SETTINGS,
      outputType: 'video' as const,
      videoEncoder: 'libx264',
      videoContainer: 'mp4',
      videoQualityMode: 'size' as const,
      videoTargetMb: '10',
      aacBitrate: '128',
    };

    // Default Single-Pass Capped CRF reflects VBV max cap safely under 10 MB decimal cap.
    const cappedDefault = estimateOutputBytes({ ...common, settings: { ...baseSettings, videoSizeMethod: 'capped-crf' } })!;
    expect(cappedDefault).toBeGreaterThan(9_000_000);
    expect(cappedDefault).toBeLessThanOrEqual(10_000_000);

    // Raising -maxrate, -bufsize, or lowering vbv-init immediately updates the estimated size even on small inputs.
    const higherMaxrate = estimateOutputBytes({
      ...common,
      settings: { ...baseSettings, videoSizeMethod: 'capped-crf', videoTargetMaxrate: '1600' },
    })!;
    expect(higherMaxrate).toBeGreaterThan(cappedDefault);

    const largerBuf = estimateOutputBytes({
      ...common,
      settings: { ...baseSettings, videoSizeMethod: 'capped-crf', videoTargetBufsize: '6000' },
    })!;
    expect(largerBuf).toBeGreaterThan(cappedDefault);

    const lowerVbvInit = estimateOutputBytes({
      ...common,
      settings: {
        ...baseSettings,
        videoSizeMethod: 'capped-crf',
        videoTargetVbvInitEnabled: true,
        videoTargetVbvInit: '0.4',
      },
    })!;
    expect(lowerVbvInit).toBeLessThan(cappedDefault);

    // Strict CBR reflects edited CBR bitrate and stays under cap on short clips (no double-counted VBV overshoot).
    const cbrDefault = estimateOutputBytes({ ...common, duration: 10, settings: { ...baseSettings, videoSizeMethod: 'strict-cbr' } })!;
    expect(cbrDefault).toBeLessThanOrEqual(10_000_000);
    const cbrHigherRate = estimateOutputBytes({
      ...common,
      duration: 10,
      settings: { ...baseSettings, videoSizeMethod: 'strict-cbr', videoTargetMaxrate: '9000' },
    })!;
    expect(cbrHigherRate).toBeGreaterThan(cbrDefault);

    // Secondary unconstrained CRF estimate stays below cap on simple clips.
    const crfEst = estimateUnconstrainedCrfBytes({
      ...common,
      settings: { ...baseSettings, videoSizeMethod: 'capped-crf' },
    })!;
    expect(crfEst).toBeLessThan(6_000_000);

    // Editing -b:v in 2-Pass ABR and CRF-First + 2-Pass Fallback updates the estimate.
    const defaultAbr = estimateOutputBytes({ ...common, settings: { ...baseSettings, videoSizeMethod: '2pass-abr' } })!;
    const higherAbr = estimateOutputBytes({
      ...common,
      settings: { ...baseSettings, videoSizeMethod: '2pass-abr', videoTargetBitrate: '1800' },
    })!;
    expect(higherAbr).toBeGreaterThan(defaultAbr);

    const higherFallback = estimateOutputBytes({
      ...common,
      settings: { ...baseSettings, videoSizeMethod: 'crf-then-2pass', videoTargetBitrate: '1800' },
    })!;
    expect(higherFallback).toBe(higherAbr);

    // Hard Cutoff (-fs) respects edited -fs cap in decimal MB even when source is smaller.
    const fsCut = estimateOutputBytes({
      ...common,
      settings: { ...baseSettings, videoSizeMethod: 'hard-cutoff', videoTargetFsMb: '6' },
    })!;
    expect(fsCut).toBe(6_000_000);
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
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'copy', videoAudio: 'copy' },
      hasVideoStream: true,
      isImageInput: false,
      duration: 100,
      trim: { start: 0, end: 25 },
    });
    expect(est).toBe(25_000_000);
  });

  it('accounts for original, chosen, and zero audio bitrates when copying video', () => {
    // 100s file = 100 MB total; original audio is 1536 kbps (19,200,000 bytes) -> video is 80,800,000 bytes.
    const common = {
      fileSize: 100_000_000,
      codec: 'MP3' as const,
      hasVideoStream: true,
      isImageInput: false,
      originalContainer: 'mp4' as const,
      hasAudioStream: true,
      audioBitrate: 1_536_000,
      inputAudioBitrate: 1_536_000,
      duration: 100,
    };

    const copyAudio = estimateOutputBytes({
      ...common,
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'copy', videoAudio: 'copy' },
    });
    expect(copyAudio).toBe(100_000_000);

    // Re-encoding audio to 128 kbps AAC = 1,600,000 bytes -> 80,800,000 + 1,600,000 = 82,400,000.
    const reencodeAudio = estimateOutputBytes({
      ...common,
      settings: {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'copy',
        videoAudio: 'encode',
        videoAudioFormat: 'AAC',
        aacBitrate: '128',
      },
    });
    expect(reencodeAudio).toBe(82_400_000);

    // Removing audio treats audio bitrate as 0 -> 80,800,000.
    const noAudio = estimateOutputBytes({
      ...common,
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'copy', videoAudio: 'none' },
    });
    expect(noAudio).toBe(80_800_000);
  });

  it('accounts for original, chosen, and zero audio bitrates when re-encoding video', () => {
    // 100s file = 50 MB total; original audio is 640 kbps (8,000,000 bytes) -> video base is 42,000,000 bytes.
    const common = {
      fileSize: 50_000_000,
      codec: 'MP3' as const,
      hasVideoStream: true,
      isImageInput: false,
      originalContainer: 'mp4' as const,
      hasAudioStream: true,
      audioBitrate: 640_000,
      inputAudioBitrate: 640_000,
      duration: 100,
    };

    const noAudio = estimateOutputBytes({
      ...common,
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'libx264', x264Crf: '23', videoAudio: 'none' },
    })!;
    expect(noAudio).toBe(42_000_000);

    // "Do not re-encode" adds original 640 kbps audio = 8,000,000 bytes.
    const copyAudio = estimateOutputBytes({
      ...common,
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'libx264', x264Crf: '23', videoAudio: 'copy' },
    })!;
    expect(copyAudio - noAudio).toBe(8_000_000);

    // "Re-encode" adds chosen 256 kbps AAC = 3,200,000 bytes.
    const reencodeAudio = estimateOutputBytes({
      ...common,
      settings: {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'libx264',
        x264Crf: '23',
        videoAudio: 'encode',
        videoAudioFormat: 'AAC',
        aacBitrate: '256',
      },
    })!;
    expect(reencodeAudio - noAudio).toBe(3_200_000);

    // Input with no audio stream adds 0 bytes even if videoAudio is 'copy' or 'encode'.
    const mutedInput = estimateOutputBytes({
      ...common,
      hasAudioStream: false,
      audioBitrate: undefined,
      inputAudioBitrate: undefined,
      settings: { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'libx264', x264Crf: '23', videoAudio: 'copy' },
    })!;
    expect(mutedInput).toBe(50_000_000);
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
