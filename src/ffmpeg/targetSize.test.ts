import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type FormatSettings } from '../config/formats';
import type { Container } from '../config/videoEncoders';
import {
  applyTargetSizeToEncoderArgs,
  estimateTargetSizeBytes,
  resolveSizeMethod,
  resolveTargetSizeParams,
  SIZE_CONSTRAINING_METHODS,
  vbvMaxVideoBytes,
} from './targetSize';

const makeSettings = (overrides: Partial<FormatSettings> = {}): FormatSettings => ({
  ...DEFAULT_SETTINGS,
  outputType: 'video',
  videoQualityMode: 'size',
  videoTargetMb: '10',
  ...overrides,
});

describe('targetSize defaults & verified FFmpeg math', () => {
  it('computes exact VBV-safe defaults for a 60s video targeting 10 decimal MB with 5% headroom and 128k audio', () => {
    const capped = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf', videoTargetUnit: 'decimal' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
      fps: 30,
    })!;
    // Usable budget = 10 * 0.95 * 8000 = 76,000 kb; audio = 7,680 kb -> video = 68,320 kb.
    // FFmpeg defaults rc_initial_buffer_occupancy = 0.75 * bufsize (libavcodec/encode.c).
    // Capped CRF (B=2s, vbvInit=0.75): reserve = 1.5s -> floor(68320 / 61.5) = 1110 kbps, bufsize = 2220 kb.
    // 2-pass ABR: floor(68320 / 60) = 1138 kbps.
    expect(capped.headroom).toBe(5);
    expect(capped.bufferWindowSec).toBe(2);
    expect(capped.defaultMaxrateKbps).toBe(1110);
    expect(capped.defaultBufsizeKb).toBe(2220);
    expect(capped.defaultVideoBitrateKbps).toBe(1138);
    expect(capped.vbvInitEnabled).toBe(false);
    expect(capped.vbvInit).toBeUndefined();
    expect(capped.defaultVbvInit).toBe(0.75);
    expect(capped.effectiveVbvInit).toBe(0.75);
    expect(capped.rcLookaheadEnabled).toBe(false);
    expect(capped.rcLookahead).toBeUndefined();
    expect(capped.defaultRcLookahead).toBe(10); // libx264 default preset is veryfast -> 10 frames
    expect(capped.qcompEnabled).toBe(false);
    expect(capped.qcomp).toBeUndefined();
    expect(capped.defaultQcomp).toBe(0.6);
    expect(capped.gopEnabled).toBe(false);
    expect(capped.gop).toBeUndefined();
    expect(capped.defaultGop).toBe(250);
    expect(capped.maxBytes).toBe(10_000_000);
  });

  it('uses binary MiB multiplier (8388.608) when binary unit is chosen', () => {
    const bin = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: '2pass-abr', videoTargetUnit: 'binary' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(bin.maxBytes).toBe(10 * 1_048_576);
    // (10 * 0.95 * 8388.608 - 7680) / 60 = 1200 kbps
    expect(bin.defaultVideoBitrateKbps).toBe(1200);
  });

  it('adapts defaults for MPEG-TS & AVI overhead, clip duration buffer windows, and encoder vbv-init', () => {
    const shortTs = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libx264',
      container: 'ts',
      clipDurationSec: 10,
      audioKbps: 128,
    })!;
    expect(shortTs.defaultHeadroom).toBe(15);
    expect(shortTs.bufferWindowSec).toBe(1);

    const avi = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libx264',
      container: 'avi',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(avi.defaultHeadroom).toBe(6);

    const longVp9 = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libvpx-vp9',
      container: 'webm',
      clipDurationSec: 900,
      audioKbps: 96,
    })!;
    expect(longVp9.bufferWindowSec).toBe(3);
    expect(longVp9.defaultVbvInit).toBe(0.75);
    expect(longVp9.defaultGop).toBe(128);

    const svt = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libsvtav1',
      container: 'webm',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(svt.usesBufsize).toBe(true);
    expect(svt.defaultVbvInit).toBe(0.9);
  });

  it('guarantees default rate-control parameters stay at or under target size across all encoders, methods, and containers', () => {
    const encoders = ['libx264', 'libx265', 'libvpx-vp9', 'libvpx', 'libaom-av1', 'libsvtav1'];
    const containers: Container[] = ['mp4', 'mkv', 'webm', 'ts', 'avi', 'flv'];
    const targets = ['2', '8', '25'];
    const durations = [5, 30, 120];

    for (const encoderName of encoders) {
      for (const container of containers) {
        for (const methodInfo of SIZE_CONSTRAINING_METHODS) {
          for (const targetMb of targets) {
            for (const clipDurationSec of durations) {
              const audioKbps = 64;
              const params = resolveTargetSizeParams({
                settings: makeSettings({
                  videoEncoder: encoderName,
                  videoContainer: container,
                  videoSizeMethod: methodInfo.id,
                  videoTargetMb: targetMb,
                }),
                encoderName,
                container,
                clipDurationSec,
                audioKbps,
                fps: 30,
              })!;
              if (params.audioExceedsBudget) continue;
              const audioBytes = Math.round((audioKbps * 1000 * clipDurationSec) / 8);
              const estBytes = estimateTargetSizeBytes(params, clipDurationSec, audioBytes, container);
              expect(estBytes).toBeLessThanOrEqual(params.maxBytes);
            }
          }
        }
      }
    }
  });

  it('omits -g, vbv-init, rc-lookahead, and qcomp by default and uses encoder/preset native defaults when enabled', () => {
    const encoders: [string, number, number | undefined][] = [
      ['libx264', 250, 30],
      ['libx265', 250, 60],
      ['libvpx-vp9', 128, 30],
      ['libvpx', 128, 30],
      ['libsvtav1', 120, 24],
      ['libsvtav1', 150, undefined],
      ['libaom-av1', 9999, 30],
    ];
    for (const [encoderName, expectedDefault, fps] of encoders) {
      const disabled = resolveTargetSizeParams({
        settings: makeSettings({ videoTargetGopEnabled: false }),
        encoderName,
        container: 'mkv',
        clipDurationSec: 60,
        audioKbps: 128,
        fps,
      })!;
      expect(disabled.gop).toBeUndefined();
      expect(disabled.defaultGop).toBe(expectedDefault);
      const disabledArgs = applyTargetSizeToEncoderArgs(encoderName, ['-crf', '23'], disabled, 'capped-crf');
      expect(disabledArgs).not.toContain('-g');
      expect(disabledArgs).not.toContain('-rc_init_occupancy');
      expect(disabledArgs).not.toContain('-x264-params');
      expect(disabledArgs).not.toContain('-x265-params');

      const enabled = resolveTargetSizeParams({
        settings: makeSettings({ videoTargetGopEnabled: true }),
        encoderName,
        container: 'mkv',
        clipDurationSec: 60,
        audioKbps: 128,
        fps,
      })!;
      expect(enabled.gop).toBe(expectedDefault);
      const enabledArgs = applyTargetSizeToEncoderArgs(encoderName, ['-crf', '23'], enabled, 'capped-crf');
      expect(enabledArgs[enabledArgs.indexOf('-g') + 1]).toBe(String(expectedDefault));
    }

    // Preset-aware rc-lookahead + FFmpeg default vbv-init (0.75) and qcomp (0.6) for libx264 (slow -> 50) and libx265 (slow -> 25).
    const x264Slow = resolveTargetSizeParams({
      settings: makeSettings({
        x264Preset: 'slow',
        videoTargetVbvInitEnabled: true,
        videoTargetRcLookaheadEnabled: true,
        videoTargetQcompEnabled: true,
      }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(x264Slow.vbvInit).toBe(0.75);
    expect(x264Slow.rcLookahead).toBe(50);
    expect(x264Slow.qcomp).toBe(0.6);
    const x264Args = applyTargetSizeToEncoderArgs('libx264', ['-crf', '23'], x264Slow, 'capped-crf');
    expect(x264Args[x264Args.indexOf('-x264-params') + 1]).toBe('vbv-init=0.75:rc-lookahead=50:qcomp=0.6');

    const x265Slow = resolveTargetSizeParams({
      settings: makeSettings({
        x265Preset: 'slow',
        videoTargetVbvInitEnabled: true,
        videoTargetRcLookaheadEnabled: true,
        videoTargetQcompEnabled: true,
      }),
      encoderName: 'libx265',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(x265Slow.rcLookahead).toBe(25);
    const x265Args = applyTargetSizeToEncoderArgs('libx265', ['-crf', '28'], x265Slow, 'capped-crf');
    expect(x265Args).toContain('-maxrate');
    expect(x265Args).toContain('-bufsize');
    expect(x265Args).toContain('-rc_init_occupancy');
    expect(x265Args[x265Args.indexOf('-x265-params') + 1]).toBe('rc-lookahead=25:qcomp=0.6');

    // VP9 emits -rc_init_occupancy only when vbv-init is enabled, and omits no-op -maxrate in 1-pass CQ.
    const vp9Enabled = resolveTargetSizeParams({
      settings: makeSettings({ videoTargetVbvInitEnabled: true }),
      encoderName: 'libvpx-vp9',
      container: 'webm',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(vp9Enabled.vbvInit).toBe(0.75);
    const vp9Args = applyTargetSizeToEncoderArgs('libvpx-vp9', ['-crf', '31', '-b:v', '0'], vp9Enabled, 'capped-crf');
    expect(vp9Args).toContain('-rc_init_occupancy');
    expect(vp9Args).toContain('-b:v');
    expect(vp9Args).toContain('-bufsize');
    expect(vp9Args).not.toContain('-maxrate');
  });

  it('lets user overrides control -maxrate, -bufsize, vbv-init, rc-lookahead, qcomp, and -g, with bufsize auto-tracking maxrate', () => {
    const maxrateOnly = resolveTargetSizeParams({
      settings: makeSettings({ videoTargetMaxrate: '1500' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(maxrateOnly.maxrateKbps).toBe(1500);
    expect(maxrateOnly.bufsizeKb).toBe(3000); // auto-tracked 2x edited maxrate
    expect(maxrateOnly.hasCustomOverrides).toBe(true);

    const fullCustom = resolveTargetSizeParams({
      settings: makeSettings({
        videoTargetHeadroom: '3',
        videoTargetMaxrate: '1500',
        videoTargetBufsize: '4500',
        videoTargetVbvInitEnabled: true,
        videoTargetVbvInit: '0.85',
        videoTargetRcLookaheadEnabled: true,
        videoTargetRcLookahead: '50',
        videoTargetQcompEnabled: true,
        videoTargetQcomp: '0.7',
        videoTargetGopEnabled: true,
        videoTargetGop: '300',
      }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(fullCustom.headroom).toBe(3);
    expect(fullCustom.maxrateKbps).toBe(1500);
    expect(fullCustom.bufsizeKb).toBe(4500);
    expect(fullCustom.vbvInit).toBe(0.85);
    expect(fullCustom.rcLookahead).toBe(50);
    expect(fullCustom.qcomp).toBe(0.7);
    expect(fullCustom.gop).toBe(300);
  });

  it('falls back from 2-pass methods to capped-crf on single-pass-only WASM encoders', () => {
    expect(resolveSizeMethod('2pass-abr', 'libx264')).toBe('2pass-abr');
    expect(resolveSizeMethod('crf-then-2pass', 'libx265')).toBe('crf-then-2pass');
    expect(resolveSizeMethod('2pass-abr', 'libvpx-vp9')).toBe('2pass-abr');
    expect(resolveSizeMethod('2pass-abr', 'libaom-av1')).toBe('capped-crf');
    expect(resolveSizeMethod('crf-then-2pass', 'libsvtav1')).toBe('capped-crf');
  });

  it('builds verified encoder-specific flags cleanly without tripping the silent x264 CBR trap or dropping SVT-AV1 lp=1', () => {
    const x264Base = ['-crf', '23', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
    const abrParams = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: '1pass-abr' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    const abrArgs = applyTargetSizeToEncoderArgs('libx264', x264Base, abrParams, '1pass-abr');
    expect(abrArgs).toContain('-b:v');
    expect(abrArgs).not.toContain('-crf');
    expect(abrArgs).not.toContain('-maxrate');
    expect(abrArgs).not.toContain('-bufsize');
    expect(abrArgs).not.toContain('-x264-params');

    const cbrParams = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'strict-cbr' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    const cbrArgs = applyTargetSizeToEncoderArgs('libx264', x264Base, cbrParams, 'strict-cbr');
    expect(cbrArgs).toContain('-minrate');
    expect(cbrArgs).toContain('-maxrate');
    expect(cbrArgs).toContain('-bufsize');
    expect(cbrArgs[cbrArgs.indexOf('-x264-params') + 1]).toBe('nal-hrd=cbr');

    const x265Base = ['-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'];
    const x265Params = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libx265',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    const x265Args = applyTargetSizeToEncoderArgs('libx265', x265Base, x265Params, 'capped-crf');
    expect(x265Args[x265Args.indexOf('-maxrate') + 1]).toBe('1110k');
    expect(x265Args[x265Args.indexOf('-bufsize') + 1]).toBe('2220k');
    expect(x265Args).not.toContain('-x265-params');

    const svtBase = ['-crf', '35', '-preset', '10', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p'];
    const svtParams = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libsvtav1',
      container: 'webm',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    // SVT-AV1 uses vbvInit=0.9, B=2s -> reserve=1.8s -> floor(68320 / 61.8) = 1105 kbps, bufsize=2210 kb (2000 ms).
    const svtArgs = applyTargetSizeToEncoderArgs('libsvtav1', svtBase, svtParams, 'capped-crf');
    expect(svtArgs[svtArgs.indexOf('-maxrate') + 1]).toBe('1105k');
    expect(svtArgs[svtArgs.indexOf('-svtav1-params') + 1]).toBe('lp=1:buf-sz=2000');
  });

  it('reserves container trailer margin in default -fs so Hard Cutoff stays under target size', () => {
    const mp4Fs = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'hard-cutoff', videoTargetMb: '10' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    expect(mp4Fs.defaultFsMb).toBeLessThan(10);
    expect(estimateTargetSizeBytes(mp4Fs, 60, 0, 'mp4')).toBeLessThanOrEqual(mp4Fs.maxBytes);
  });

  it('computes VBV max video bytes from vbv-init, bufsize, and maxrate', () => {
    const lowInit = vbvMaxVideoBytes(1000, 2000, 0.5, 60, true);
    const highInit = vbvMaxVideoBytes(1000, 2000, 0.9, 60, true);
    const largerBuf = vbvMaxVideoBytes(1000, 4000, 0.9, 60, true);
    expect(highInit).toBeGreaterThan(lowInit);
    expect(largerBuf).toBeGreaterThan(highInit);
  });
});
