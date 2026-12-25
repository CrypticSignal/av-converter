import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type FormatSettings } from '../config/formats';
import {
  applyTargetSizeToEncoderArgs,
  resolveSizeMethod,
  resolveTargetSizeParams,
  vbvMaxVideoBytes,
} from './targetSize';

const makeSettings = (overrides: Partial<FormatSettings> = {}): FormatSettings => ({
  ...DEFAULT_SETTINGS,
  outputType: 'video',
  videoQualityMode: 'size',
  videoTargetMb: '10',
  ...overrides,
});

describe('targetSize defaults & guide math', () => {
  it('matches Section 7 guide math for a 60s video targeting 10 decimal MB with 5% headroom and 128k audio', () => {
    const capped = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf', videoTargetUnit: 'decimal' }),
      encoderName: 'libx264',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
      fps: 30,
    })!;
    // Usable budget = 10 * 0.95 * 8000 = 76,000 kb; audio = 7,680 kb -> video = 68,320 kb.
    // Capped CRF (B=2s): floor(68320 / 62) = 1101 kbps, bufsize = 2202 kb.
    // 2-pass ABR: floor(68320 / 60) = 1138 kbps.
    expect(capped.headroom).toBe(5);
    expect(capped.bufferWindowSec).toBe(2);
    expect(capped.defaultMaxrateKbps).toBe(1101);
    expect(capped.defaultBufsizeKb).toBe(2202);
    expect(capped.defaultVideoBitrateKbps).toBe(1138);
    expect(capped.defaultVbvInit).toBe(0.9);
    expect(capped.defaultRcLookahead).toBe(40);
    expect(capped.defaultQcomp).toBe(0.6);
    expect(capped.gopEnabled).toBe(false);
    expect(capped.gop).toBeUndefined();
    expect(capped.defaultGop).toBe(250);
    expect(capped.maxBytes).toBe(10_000_000);
  });

  it('uses binary MiB multiplier (8388.6) when binary unit is chosen', () => {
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

  it('adapts defaults for MPEG-TS overhead, clip duration buffer windows, and VP9 vbv-init', () => {
    const shortTs = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libx264',
      container: 'ts',
      clipDurationSec: 10,
      audioKbps: 128,
    })!;
    expect(shortTs.defaultHeadroom).toBe(10);
    expect(shortTs.bufferWindowSec).toBe(1);

    const longVp9 = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libvpx-vp9',
      container: 'webm',
      clipDurationSec: 900,
      audioKbps: 96,
    })!;
    expect(longVp9.bufferWindowSec).toBe(3);
    expect(longVp9.defaultVbvInit).toBe(0.67);
    expect(longVp9.defaultGop).toBe(128);
  });

  it('omits -g by default and defaults to each encoder\'s native GOP when enabled', () => {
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
        videoTargetVbvInit: '0.75',
        videoTargetRcLookahead: '50',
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
    expect(fullCustom.vbvInit).toBe(0.75);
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

  it('builds encoder-specific flags cleanly without tripping the silent x264 CBR trap or dropping SVT-AV1 lp=1', () => {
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
    expect(cbrArgs[cbrArgs.indexOf('-x264-params') + 1]).toContain('nal-hrd=cbr');

    const x265Base = ['-crf', '28', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'];
    const x265Params = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libx265',
      container: 'mp4',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    const x265Args = applyTargetSizeToEncoderArgs('libx265', x265Base, x265Params, 'capped-crf');
    expect(x265Args[x265Args.indexOf('-x265-params') + 1]).toContain('vbv-maxrate=1101:vbv-bufsize=2202:vbv-init=0.9');

    const svtBase = ['-crf', '35', '-preset', '10', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p'];
    const svtParams = resolveTargetSizeParams({
      settings: makeSettings({ videoSizeMethod: 'capped-crf' }),
      encoderName: 'libsvtav1',
      container: 'webm',
      clipDurationSec: 60,
      audioKbps: 128,
    })!;
    const svtArgs = applyTargetSizeToEncoderArgs('libsvtav1', svtBase, svtParams, 'capped-crf');
    expect(svtArgs[svtArgs.indexOf('-svtav1-params') + 1]).toBe('lp=1:mbr=1101');
  });

  it('computes VBV max video bytes from vbv-init, bufsize, and maxrate', () => {
    const lowInit = vbvMaxVideoBytes(1000, 2000, 0.5, 60, true);
    const highInit = vbvMaxVideoBytes(1000, 2000, 0.9, 60, true);
    const largerBuf = vbvMaxVideoBytes(1000, 4000, 0.9, 60, true);
    expect(highInit).toBeGreaterThan(lowInit);
    expect(largerBuf).toBeGreaterThan(highInit);
  });
});
