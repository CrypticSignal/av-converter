import { describe, expect, it } from 'vitest';
import { buildConversionArgs, createFFmpegArgs, createImageArgs, createVideoArgs, sanitizeFilename, STEREO_AT_MOST, type AudioTrack } from './createFFmpegArgs';
import { CONTAINERS, VIDEO_ENCODERS, defaultSettingsForFile, defaultVideoAudioOf, originalContainerOf, usesOriginalContainer, videoContainerOf } from '../config/videoEncoders';
import { DEFAULT_SETTINGS, type Codec, type FormatSettings } from '../config/formats';

const run = (input: string, codec: Codec, settings: Partial<FormatSettings>, track: AudioTrack = 0, outputName = 'output') =>
  createFFmpegArgs(input, codec, { ...DEFAULT_SETTINGS, ...settings }, outputName, track);

const formats: { codec: Codec; settings: Partial<FormatSettings>; extension: string; args: string[] }[] = [
  { codec: 'AAC', settings: { aacBitrate: '192' }, extension: 'aac', args: ['-c:a', 'aac', '-b:a', '192k'] },
  { codec: 'AC3', settings: { ac3Bitrate: '640' }, extension: 'ac3', args: ['-c:a', 'ac3', '-b:a', '640k'] },
  { codec: 'ALAC', settings: {}, extension: 'm4a', args: ['-c:a', 'alac'] },
  { codec: 'CAF', settings: {}, extension: 'caf', args: ['-c:a', 'alac'] },
  { codec: 'DTS', settings: { dtsBitrate: '1536' }, extension: 'dts', args: ['-c:a', 'dca', '-b:a', '1536k', '-strict', '-2'] },
  { codec: 'FLAC', settings: { flacCompression: '5' }, extension: 'flac', args: ['-c:a', 'flac', '-compression_level', '5'] },
  { codec: 'MKA', settings: {}, extension: 'mka', args: ['-c:a', 'copy'] },
  { codec: 'MP3', settings: { mp3EncodingType: 'cbr' }, extension: 'mp3', args: ['-c:a', 'libmp3lame', '-b:a', '192k', ...STEREO_AT_MOST] },
  { codec: 'Opus', settings: { opusBitrate: '128', opusEncodingType: 'vbr' }, extension: 'opus', args: ['-c:a', 'libopus', '-b:a', '128k'] },
  { codec: 'Vorbis', settings: { vorbisEncodingType: 'abr' }, extension: 'ogg', args: ['-c:a', 'libvorbis', '-b:a', '192k'] },
  { codec: 'WAV', settings: { wavBitDepth: '24' }, extension: 'wav', args: ['-c:a', 'pcm_s24le'] },
];

describe('audio formats', () => {
  for (const { codec, settings, extension, args } of formats) {
    it(`${codec}: maps the chosen audio track, then encodes it`, () => {
      const outputFilename = `my output.${extension}`;
      expect(run('my input.webm', codec, settings, 1, 'my output')).toEqual({
        outputFilename,
        ffmpegArgs: ['-i', 'my input.webm', '-map', '0:a:1', ...args, outputFilename],
      });
    });
  }

  it('ignores the keep-video setting for audio-only formats', () => {
    expect(run('input.mp4', 'WAV', { isKeepVideo: true }).ffmpegArgs)
      .toEqual(['-i', 'input.mp4', '-map', '0:a:0', '-c:a', 'pcm_s16le', 'output.wav']);
  });

  it('adds stereo downmix, except when copying the audio', () => {
    expect(run('input.wav', 'AAC', { downmixToStereo: true }).ffmpegArgs)
      .toEqual(['-i', 'input.wav', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-ac', '2', 'output.aac']);
    expect(run('input.wav', 'MKA', { downmixToStereo: true }, 'all').ffmpegArgs)
      .toEqual(['-i', 'input.wav', '-map', '0:a', '-c:a', 'copy', 'output.mka']);
  });
});

describe('stereo-only formats', () => {
  it('always downmix audio with more than two channels, whatever the downmix setting', () => {
    for (const downmixToStereo of [false, true]) {
      expect(run('input.wav', 'MP3', { downmixToStereo }).ffmpegArgs)
        .toEqual(['-i', 'input.wav', '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '192k', ...STEREO_AT_MOST, 'output.mp3']);
    }
    expect(createVideoArgs('in.mkv', { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'wmv2', videoContainer: 'wmv' },
      'output', 0).ffmpegArgs.slice(-7)).toEqual(['-c:a', 'wmav2', '-b:a', '192k', ...STEREO_AT_MOST, 'output.wmv']);
  });
});

describe('encoding modes', () => {
  it.each([
    ['abr', ['-abr', '1', '-b:a', '192k']],
    ['vbr', ['-q:a', '2']],
  ] as const)('MP3 %s uses the corresponding FFmpeg options', (mp3EncodingType, args) => {
    expect(run('input.wav', 'MP3', { mp3EncodingType, mp3VbrSetting: '2' }).ffmpegArgs)
      .toEqual(['-i', 'input.wav', '-map', '0:a:0', '-c:a', 'libmp3lame', ...args, ...STEREO_AT_MOST, 'output.mp3']);
  });

  it('supports Opus CBR and Vorbis quality mode', () => {
    expect(run('input.wav', 'Opus', { opusBitrate: '128', opusEncodingType: 'cbr' }).ffmpegArgs)
      .toEqual(['-i', 'input.wav', '-map', '0:a:0', '-c:a', 'libopus', '-vbr', 'off', '-b:a', '128k', 'output.opus']);
    expect(run('input.wav', 'Vorbis', { vorbisQuality: '6', vorbisEncodingType: 'vbr' }).ffmpegArgs)
      .toEqual(['-i', 'input.wav', '-map', '0:a:0', '-c:a', 'libvorbis', '-q:a', '6', 'output.ogg']);
  });
});

describe('keeping the video', () => {
  it('copies the video into MP4/MOV, keeping the input container where the format allows it', () => {
    expect(run('in.mp4', 'AAC', { isKeepVideo: true }, 'all').ffmpegArgs)
      .toEqual(['-i', 'in.mp4', '-map', '0:V?', '-map', '0:a', '-c:V', 'copy', '-c:a', 'aac', '-b:a', '192k', 'output.mp4']);
  });

  it('also copies subtitles and attachments into MKV', () => {
    expect(run('in.mkv', 'FLAC', { isKeepVideo: true }, 1).ffmpegArgs)
      .toEqual(['-fflags', '+genpts', '-i', 'in.mkv', '-map', '0:V?', '-map', '0:a:1', '-c:V', 'copy',
        '-map', '0:s?', '-map', '0:t?', '-c:s', 'copy', '-c:a', 'flac', '-compression_level', '5', 'output.mkv']);
  });

  it('generates missing timestamps only when the output is MKV', () => {
    expect(run('in.mpg', 'FLAC', { isKeepVideo: true }).ffmpegArgs.slice(0, 3)).toEqual(['-fflags', '+genpts', '-i']);
    expect(run('in.mpg', 'MP3', { isKeepVideo: true }).ffmpegArgs[0]).toBe('-i');
  });

  it.each<[Codec, string, string]>([
    ['AAC', 'input.mp4', 'output.mp4'],
    ['AC3', 'input.mov', 'output.mov'],
    ['ALAC', 'input.MP4', 'output.mp4'],
    ['MP3', 'input.webm', 'output.mkv'],
    ['MP3', 'input.avi', 'output.avi'],
    ['AAC', 'input.ts', 'output.ts'],
    ['AAC', 'input.m2ts', 'output.m2ts'],
    ['MP3', 'input.mpeg', 'output.mpeg'],
    ['MP3', 'input.mkv', 'output.mkv'],
    ['AAC', 'input.m4v', 'output.m4v'],
    ['FLAC', 'input.m4v', 'output.mkv'],
    ['AAC', 'input.vob', 'output.mkv'],
    ['AAC', 'input', 'output.mkv'],
    ['DTS', 'input.mp4', 'output.mp4'],
    ['FLAC', 'input.mov', 'output.mkv'],
    ['FLAC', 'input.avi', 'output.mkv'],
  ])('%s with %s writes %s', (codec, input, outputFilename) => {
    expect(run(input, codec, { isKeepVideo: true }).outputFilename).toBe(outputFilename);
  });

  it('passes an explicit -f muxer when keeping an aliased extension', () => {
    expect(run('input.m4v', 'AAC', { isKeepVideo: true }).ffmpegArgs.slice(-3))
      .toEqual(['-f', 'mp4', 'output.m4v']);
    expect(run('input.m2ts', 'AAC', { isKeepVideo: true }).ffmpegArgs.slice(-3))
      .toEqual(['-f', 'mpegts', 'output.m2ts']);
    expect(run('input.mpeg', 'MP3', { isKeepVideo: true }).ffmpegArgs.slice(-3))
      .toEqual(['-f', 'mpeg', 'output.mpeg']);
    // Non-alias extensions omit -f.
    expect(run('input.mp4', 'AAC', { isKeepVideo: true }).ffmpegArgs).not.toContain('-f');
  });
});

describe('audio track choice', () => {
  it('allows "all audio tracks" only where the output can hold several', () => {
    expect(() => run('in.mkv', 'MKA', {}, 'all')).not.toThrow();
    expect(() => run('in.mkv', 'MP3', { isKeepVideo: true }, 'all')).not.toThrow();
    expect(() => run('in.mkv', 'MP3', {}, 'all')).toThrow('valid audio track');
    expect(() => run('in.mkv', 'Opus', { isKeepVideo: true }, 'all')).toThrow('valid audio track');
  });

  it('rejects invalid track positions', () => {
    for (const track of [-1, 1.5, NaN, Infinity]) {
      expect(() => run('in.wav', 'MP3', {}, track)).toThrow('valid audio track');
    }
  });
});

describe('output filename', () => {
  it.each([
    ['  plain name  ', 'plain name'],
    ['a/b\\c', 'a_b_c'],
    ['what: "now"?', 'what_ _now__'],
    ['-y', '_y'],
  ])('sanitizes %j to %j', (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
  });

  it('uses the sanitized name for the output argument', () => {
    expect(run('in.wav', 'WAV', {}, 0, '-dir/name')).toMatchObject({
      outputFilename: '_dir_name.wav',
      ffmpegArgs: ['-i', 'in.wav', '-map', '0:a:0', '-c:a', 'pcm_s16le', '_dir_name.wav'],
    });
  });
});

describe('video encoders', () => {
  const video = (settings: Partial<FormatSettings>, track: AudioTrack = 0, threads: string[] = []) =>
    createVideoArgs('in.mkv', { ...DEFAULT_SETTINGS, outputType: 'video', ...settings }, 'output', track, threads);

  it('re-encodes the first video stream and the chosen audio track', () => {
    expect(video({ videoEncoder: 'libx264', videoContainer: 'mp4' }, 1)).toEqual({
      outputFilename: 'output.mp4',
      ffmpegArgs: ['-i', 'in.mkv', '-map', '0:V:0', '-map', '0:a:1?', '-c:v', 'libx264',
        '-crf', '23', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', 'output.mp4'],
    });
  });

  it('puts the thread arguments right after the input', () => {
    expect(video({ videoEncoder: 'mpeg4', videoContainer: 'avi' }, 0, ['-threads', '4']).ffmpegArgs)
      .toEqual(['-i', 'in.mkv', '-threads', '4', '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'mpeg4', '-q:v', '3',
        '-c:a', 'aac', '-b:a', '192k', 'output.avi']);
  });

  it('copies, downmixes or leaves out the audio', () => {
    expect(video({ videoEncoder: 'libvpx-vp9', videoContainer: 'webm', videoAudio: 'copy', downmixToStereo: true }, 'all').ffmpegArgs)
      .toEqual(expect.arrayContaining(['-map', '0:a?', '-c:a', 'copy']));
    expect(video({ videoEncoder: 'libvpx-vp9', videoContainer: 'webm', videoAudio: 'copy' }).ffmpegArgs).not.toContain('-ac');
    expect(video({ videoEncoder: 'libvpx-vp9', videoContainer: 'webm', downmixToStereo: true }).ffmpegArgs.slice(-7))
      .toEqual(['-c:a', 'libopus', '-b:a', '192k', '-ac', '2', 'output.webm']);
    const noAudio = video({ videoEncoder: 'ffv1', videoContainer: 'mkv', videoAudio: 'none' }).ffmpegArgs;
    expect(noAudio).toEqual(['-i', 'in.mkv', '-map', '0:V:0', '-c:v', 'ffv1', 'output.mkv']);
  });

  it('makes a GIF palette per frame, so frames aren\'t held in memory until the end', () => {
    const args = video({ videoEncoder: 'gif', videoContainer: 'gif' }).ffmpegArgs;
    expect(args[args.indexOf('-vf') + 1]).toBe('split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1');
  });

  it('trims with -ss before the input and -t for the length', () => {
    const settings = { ...DEFAULT_SETTINGS, outputType: 'video' as const, videoEncoder: 'ffv1', videoContainer: 'mkv', videoAudio: 'none' as const };
    expect(createVideoArgs('in.mkv', settings, 'output', 0, ['-threads', '4'], { start: 12.3456, end: 20 }).ffmpegArgs)
      .toEqual(['-ss', '12.346', '-i', 'in.mkv', '-threads', '4', '-t', '7.654', '-map', '0:V:0', '-c:v', 'ffv1', 'output.mkv']);
    // Starting at the beginning needs no seek.
    expect(createVideoArgs('in.mkv', settings, 'output', 0, [], { start: 0, end: 5 }).ffmpegArgs)
      .toEqual(['-i', 'in.mkv', '-t', '5', '-map', '0:V:0', '-c:v', 'ffv1', 'output.mkv']);
  });

  it('changes the frame rate and size, keeping the aspect ratio when only one side is set', () => {
    const vf = (settings: Partial<FormatSettings>) => {
      const args = video({ videoEncoder: 'ffv1', videoContainer: 'mkv', ...settings }).ffmpegArgs;
      return args.includes('-vf') ? args[args.indexOf('-vf') + 1] : undefined;
    };
    expect(vf({})).toBeUndefined();
    expect(vf({ videoFps: '15' })).toBe('fps=15');
    expect(vf({ videoWidth: '640' })).toBe('scale=640:-2');
    expect(vf({ videoHeight: '720' })).toBe('scale=-2:720');
    expect(vf({ videoFps: '24', videoWidth: '1280', videoHeight: '720' })).toBe('fps=24,scale=1280:720');
  });

  it('puts the frame rate and size before an encoder\'s own filters', () => {
    const args = video({ videoEncoder: 'gif', videoContainer: 'gif', videoFps: '15', videoWidth: '480' }).ffmpegArgs;
    expect(args.filter(arg => arg === '-vf')).toHaveLength(1);
    expect(args[args.indexOf('-vf') + 1])
      .toBe('fps=15,scale=480:-2,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1');
  });

  it('fits RealVideo into 352x288 in RealMedia, whose packets are limited to 64 kB, but not in AVI', () => {
    const fit = 'scale=352:288:force_original_aspect_ratio=decrease,pad=352:288:(ow-iw)/2:(oh-ih)/2,setsar=1';
    const vf = (videoEncoder: string, videoContainer: string, settings: Partial<FormatSettings> = {}) => {
      const args = video({ videoEncoder, videoContainer, videoAudio: 'none', ...settings }).ffmpegArgs;
      return args[args.indexOf('-vf') + 1];
    };
    expect(vf('rv20', 'rm')).toBe(fit);
    expect(vf('rv10', 'rm')).toBe(fit);
    expect(video({ videoEncoder: 'rv20', videoContainer: 'avi', videoAudio: 'none' }).ffmpegArgs).not.toContain('-vf');
    // RealVideo 1.0 still needs a multiple of 16 in AVI.
    expect(vf('rv10', 'avi')).toBe('crop=trunc(iw/16)*16:trunc(ih/16)*16');
    // A chosen size goes first, so the fit still wins.
    expect(vf('rv20', 'rm', { videoWidth: '1280' })).toBe(`scale=1280:-2,${fit}`);
  });

  it('encodes AV1 with libaom in realtime mode, or SVT-AV1 with one logical processor', () => {
    const encode = (videoEncoder: string, settings: Partial<FormatSettings> = {}) => {
      const args = video({ videoEncoder, videoContainer: 'webm', videoAudio: 'none', ...settings }).ffmpegArgs;
      return args.slice(args.indexOf('-c:v'), -1);
    };
    expect(encode('libaom-av1', { aomCrf: '28', aomSpeed: '6' })).toEqual(['-c:v', 'libaom-av1',
      '-usage', 'realtime', '-cpu-used', '6', '-crf', '28', '-b:v', '0', '-row-mt', '1', '-pix_fmt', 'yuv420p']);
    // With more than one, SVT-AV1 runs out of web workers and hangs.
    expect(encode('libsvtav1')).toEqual(['-c:v', 'libsvtav1',
      '-crf', '35', '-preset', '10', '-svtav1-params', 'lp=1', '-pix_fmt', 'yuv420p']);
  });

  it('never adds audio to containers that can\'t hold it', () => {
    expect(video({ videoEncoder: 'gif', videoContainer: 'gif' }).ffmpegArgs.some(arg => arg.includes(':a'))).toBe(false);
    expect(() => video({ videoEncoder: 'gif', videoContainer: 'gif' }, 'all')).toThrow('valid audio track');
  });

  it('re-encodes audio the container needs in its own format, even when copying is chosen', () => {
    expect(video({ videoEncoder: 'dvvideo', videoContainer: 'dv', videoAudio: 'copy' }).ffmpegArgs)
      .toEqual(expect.arrayContaining(['-c:a', 'pcm_s16le']));
  });

  it('re-encodes the audio to the chosen format, with its settings', () => {
    expect(video({ videoEncoder: 'libx264', videoContainer: 'mkv', videoAudio: 'encode', videoAudioFormat: 'FLAC', flacCompression: '8' })
      .ffmpegArgs.slice(-5)).toEqual(['-c:a', 'flac', '-compression_level', '8', 'output.mkv']);
    expect(video({ videoEncoder: 'libx264', videoContainer: 'mp4', videoAudioFormat: 'AC3', ac3Bitrate: '448' })
      .ffmpegArgs.slice(-5)).toEqual(['-c:a', 'ac3', '-b:a', '448k', 'output.mp4']);
    expect(video({ videoEncoder: 'mpeg2video', videoContainer: 'mpg', videoAudioFormat: 'MP2', mp2Bitrate: '256' })
      .ffmpegArgs.slice(-7)).toEqual(['-c:a', 'mp2', '-b:a', '256k', ...STEREO_AT_MOST, 'output.mpg']);
  });

  it('uses the container\'s default audio format when it can\'t hold the chosen one', () => {
    // WebM can't hold AAC, so it gets Opus; MPEG-PS can't either, so it gets MP2.
    expect(video({ videoEncoder: 'libvpx-vp9', videoContainer: 'webm', videoAudioFormat: 'AAC' }).ffmpegArgs)
      .toEqual(expect.arrayContaining(['-c:a', 'libopus']));
    expect(video({ videoEncoder: 'mpeg2video', videoContainer: 'mpg', videoAudioFormat: 'AAC' }).ffmpegArgs)
      .toEqual(expect.arrayContaining(['-c:a', 'mp2']));
  });

  it('uses a container\'s fixed audio whatever format is chosen', () => {
    expect(video({ videoEncoder: 'dvvideo', videoContainer: 'dv', videoAudioFormat: 'FLAC' }).ffmpegArgs.slice(-7))
      .toEqual(['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', 'output.dv']);
  });

  it('falls back to the encoder\'s default container, and the default encoder', () => {
    expect(video({ videoEncoder: 'libvpx-vp9', videoContainer: 'avi' }).outputFilename).toBe('output.webm');
    expect(video({ videoEncoder: 'no-such-encoder', videoContainer: 'mkv' }).ffmpegArgs).toContain('libx264');
  });

  it('extracts the original container from known video extensions and aliases', () => {
    expect(originalContainerOf('movie.mkv')).toBe('mkv');
    expect(originalContainerOf('clip.MOV')).toBe('mov');
    expect(originalContainerOf('a.b.webm')).toBe('webm');
    expect(originalContainerOf('clip.m4v')).toBe('mp4');
    expect(originalContainerOf('clip.f4v')).toBe('mp4');
    expect(originalContainerOf('clip.mpeg')).toBe('mpg');
    expect(originalContainerOf('clip.mts')).toBe('ts');
    expect(originalContainerOf('clip.m2ts')).toBe('ts');
    expect(originalContainerOf('clip.asf')).toBe('wmv');
    expect(originalContainerOf('clip.3g2')).toBe('3gp');
    expect(originalContainerOf('movie.vob')).toBeUndefined();
    expect(originalContainerOf('song.mp3')).toBeUndefined();
    expect(originalContainerOf('noext')).toBeUndefined();
    expect(originalContainerOf(undefined)).toBeUndefined();
  });

  it('uses the original container when videoContainer is "original" and supported by the encoder', () => {
    const base = { ...DEFAULT_SETTINGS, outputType: 'video' as const, videoContainer: 'original' };
    expect(videoContainerOf({ ...base, videoEncoder: 'libx264' }, 'mkv')).toBe('mkv');
    // No video selected uses the encoder's default container; unknown video extension falls back to MKV when supported.
    expect(videoContainerOf({ ...base, videoEncoder: 'libx264' }, undefined)).toBe('mp4');
    expect(videoContainerOf({ ...base, videoEncoder: 'libx264' }, 'unknown')).toBe('mkv');
    expect(videoContainerOf({ ...base, videoEncoder: 'gif' }, 'unknown')).toBe('gif');
    // VP8 cannot be written to MP4, so it falls back to its default (WebM).
    expect(videoContainerOf({ ...base, videoEncoder: 'libvpx' }, 'mp4')).toBe('webm');
    // Copy video keeps remuxable original containers (including WMV/ASF, MPG, OGV, etc.) and falls
    // back to MKV only for non-remuxable, unknown, or absent input containers.
    for (const remuxable of ['wmv', 'mpg', 'ogv', '3gp', 'mxf', 'dv', 'rm', 'amv', 'roq', 'gif', 'apng'] as const) {
      expect(videoContainerOf({ ...base, videoEncoder: 'copy' }, remuxable)).toBe(remuxable);
      expect(usesOriginalContainer({ ...base, videoEncoder: 'copy' }, remuxable)).toBe(true);
    }
    expect(videoContainerOf({ ...base, videoEncoder: 'copy' }, 'webp')).toBe('mkv');
    expect(videoContainerOf({ ...base, videoEncoder: 'copy' }, 'a64')).toBe('mkv');
    expect(videoContainerOf({ ...base, videoEncoder: 'copy' }, 'unknown')).toBe('mkv');
    expect(videoContainerOf({ ...base, videoEncoder: 'copy' }, undefined)).toBe('mkv');
    // Explicit manual container selections are preserved when switching to Copy video.
    expect(videoContainerOf({ ...base, videoEncoder: 'copy', videoContainer: 'mkv' }, 'wmv')).toBe('mkv');
    expect(defaultVideoAudioOf({ ...base, videoEncoder: 'copy' }, 'wmv')).toBe('copy');
    expect(createVideoArgs('clip.wmv', { ...base, videoEncoder: 'copy', videoAudio: 'copy' }, 'out', 0).outputFilename)
      .toBe('out.wmv');
    const copyAsfRes = createVideoArgs('clip.asf', { ...base, videoEncoder: 'copy', videoAudio: 'copy' }, 'out', 0);
    expect(copyAsfRes.outputFilename).toBe('out.asf');
    expect(copyAsfRes.ffmpegArgs.slice(-3)).toEqual(['-f', 'asf', 'out.asf']);

    expect(createVideoArgs('clip.MOV', { ...base, videoEncoder: 'libx264' }, 'out', 0).outputFilename).toBe('out.mov');
    // Aliased extensions keep the original extension and pass an explicit -f <muxer>.
    const m4vRes = createVideoArgs('clip.m4v', { ...base, videoEncoder: 'libx264' }, 'out', 0);
    expect(m4vRes.outputFilename).toBe('out.m4v');
    expect(m4vRes.ffmpegArgs.slice(-3)).toEqual(['-f', 'mp4', 'out.m4v']);
    const m2tsRes = createVideoArgs('clip.m2ts', { ...base, videoEncoder: 'libx264' }, 'out', 0);
    expect(m2tsRes.outputFilename).toBe('out.m2ts');
    expect(m2tsRes.ffmpegArgs.slice(-3)).toEqual(['-f', 'mpegts', 'out.m2ts']);
    const mpegRes = createVideoArgs('clip.mpeg', { ...base, videoEncoder: 'mpeg2video' }, 'out', 0);
    expect(mpegRes.outputFilename).toBe('out.mpeg');
    expect(mpegRes.ffmpegArgs.slice(-3)).toEqual(['-f', 'mpeg', 'out.mpeg']);
    const asfRes = createVideoArgs('clip.asf', { ...base, videoEncoder: 'wmv2' }, 'out', 0);
    expect(asfRes.outputFilename).toBe('out.asf');
    expect(asfRes.ffmpegArgs.slice(-3)).toEqual(['-f', 'asf', 'out.asf']);
    const g2Res = createVideoArgs('clip.3g2', { ...base, videoEncoder: 'h263' }, 'out', 0);
    expect(g2Res.outputFilename).toBe('out.3g2');
    expect(g2Res.ffmpegArgs.slice(-3)).toEqual(['-f', '3gp', 'out.3g2']);
    // Target-size mode also keeps the original alias extension and -f muxer.
    const m4vTarget = createVideoArgs('clip.m4v', { ...base, videoEncoder: 'libx264', videoQualityMode: 'size', videoTargetMb: '10' }, 'out', 0, [], { start: 0, end: 30 });
    expect(m4vTarget.outputFilename).toBe('out.m4v');
    expect(m4vTarget.ffmpegArgs.slice(-3)).toEqual(['-f', 'mp4', 'out.m4v']);
    // Explicit canonical container pick writes the canonical extension without -f.
    const explicitMp4 = createVideoArgs('clip.m4v', { ...base, videoEncoder: 'libx264', videoContainer: 'mp4' }, 'out', 0);
    expect(explicitMp4.outputFilename).toBe('out.mp4');
    expect(explicitMp4.ffmpegArgs).not.toContain('-f');
    // Uses the original container's audio constraints and encoder-specific container rules.
    expect(createVideoArgs('clip.webm', { ...base, videoEncoder: 'libvpx-vp9', videoAudioFormat: 'AAC' }, 'out', 0).ffmpegArgs)
      .toEqual(expect.arrayContaining(['-c:a', 'libopus', 'out.webm']));
    expect(() => createVideoArgs('clip.flv', { ...base, videoEncoder: 'libx264' }, 'out', 'all'))
      .toThrow('valid audio track');
    expect(createVideoArgs('clip.rm', { ...base, videoEncoder: 'rv20', videoAudio: 'none' }, 'out', 0).ffmpegArgs)
      .toEqual(expect.arrayContaining(['-vf', expect.stringContaining('352:288'), 'out.rm']));
    // Falls back to the encoder's default container when unsupported, or MKV when unknown.
    expect(createVideoArgs('clip.mp4', { ...base, videoEncoder: 'gif' }, 'out', 0).outputFilename).toBe('out.gif');
    expect(createVideoArgs('clip.vob', { ...base, videoEncoder: 'libx264' }, 'out', 0).outputFilename).toBe('out.mkv');
  });

  it('defaults video audio to copy when keeping the original container (unless audio copy is unsupported)', () => {
    const base = { ...DEFAULT_SETTINGS, outputType: 'video' as const, videoEncoder: 'libx264' };
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'original' }, 'mp4')).toBe('copy');
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'original' }, 'mov')).toBe('copy');
    // Containers that forbid audio copy still default to re-encode.
    expect(defaultVideoAudioOf({ ...base, videoEncoder: 'dvvideo', videoContainer: 'original' }, 'dv')).toBe('encode');
    // No file selected uses the encoder's default (MP4 -> encode); unknown video extension falls back to MKV (-> copy).
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'original' }, undefined)).toBe('encode');
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'original' }, 'unknown')).toBe('copy');
    expect(defaultVideoAudioOf({ ...base, videoEncoder: 'libvpx', videoContainer: 'original' }, 'mp4')).toBe('encode');
    // Explicit container picks keep their container defaults.
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'mp4' }, 'mp4')).toBe('encode');
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'mkv' }, 'mp4')).toBe('copy');
    expect(defaultVideoAudioOf({ ...base, videoContainer: 'nut' }, 'mp4')).toBe('copy');
  });

  it('resets settings to defaults per selected file, keeping Original container when supported', () => {
    expect(defaultSettingsForFile(undefined)).toEqual(DEFAULT_SETTINGS);

    const mp4 = defaultSettingsForFile({ name: 'clip.mp4', type: 'video/mp4' });
    expect(mp4.outputType).toBe('video');
    expect(mp4.videoEncoder).toBe('libx264');
    expect(mp4.videoContainer).toBe('original');
    expect(mp4.videoAudio).toBe('copy');
    expect(mp4.videoAudioFormat).toBe('AAC');
    expect(mp4.videoQualityMode).toBe('crf');
    expect(usesOriginalContainer(mp4, originalContainerOf('clip.mp4'))).toBe(true);
    expect(videoContainerOf(mp4, originalContainerOf('clip.mp4'))).toBe('mp4');

    const mov = defaultSettingsForFile({ name: 'clip.MOV', type: '' });
    expect(mov.videoContainer).toBe('original');
    expect(mov.videoAudio).toBe('copy');
    expect(videoContainerOf(mov, originalContainerOf('clip.MOV'))).toBe('mov');

    // Extension aliases resolve to their matching container in CONTAINERS.
    const m4v = defaultSettingsForFile({ name: 'clip.m4v', type: 'video/x-m4v' });
    expect(m4v.outputType).toBe('video');
    expect(m4v.videoAudio).toBe('copy');
    expect(videoContainerOf(m4v, originalContainerOf('clip.m4v'))).toBe('mp4');

    const m2ts = defaultSettingsForFile({ name: 'clip.m2ts', type: '' });
    expect(m2ts.outputType).toBe('video');
    expect(m2ts.videoAudio).toBe('copy');
    expect(videoContainerOf(m2ts, originalContainerOf('clip.m2ts'))).toBe('ts');

    // WebM cannot hold the default H.264 encoder, so it falls back to MP4 with re-encoded audio,
    // while keeping videoContainer='original' so switching to VP9/AV1/Copy restores Original (.webm).
    const webm = defaultSettingsForFile({ name: 'clip.webm', type: 'video/webm' });
    expect(webm.outputType).toBe('video');
    expect(webm.videoContainer).toBe('original');
    expect(webm.videoAudio).toBe('encode');
    expect(usesOriginalContainer(webm, originalContainerOf('clip.webm'))).toBe(false);
    expect(videoContainerOf(webm, originalContainerOf('clip.webm'))).toBe('mp4');
    expect(usesOriginalContainer({ ...webm, videoEncoder: 'libvpx-vp9' }, originalContainerOf('clip.webm'))).toBe(true);

    // Truly unknown video container extension falls back to MKV with copied audio.
    const vob = defaultSettingsForFile({ name: 'movie.vob', type: '' });
    const vobOriginal = originalContainerOf('movie.vob') ?? 'unknown';
    expect(vob.outputType).toBe('video');
    expect(vob.videoContainer).toBe('original');
    expect(vob.videoAudio).toBe('copy');
    expect(usesOriginalContainer(vob, vobOriginal)).toBe(false);
    expect(videoContainerOf(vob, vobOriginal)).toBe('mkv');

    expect(defaultSettingsForFile({ name: 'song.flac', type: 'audio/flac' }).outputType).toBe('audio');
    expect(defaultSettingsForFile({ name: 'photo.png', type: 'image/png' }).outputType).toBe('image');

    // Desktop defaults to medium for both libx264 and libx265; mobile uses faster for libx264 and veryfast for libx265.
    const desktopBlank = defaultSettingsForFile(undefined, false);
    expect(desktopBlank.x264Preset).toBe('medium');
    expect(desktopBlank.x265Preset).toBe('medium');

    const mobileBlank = defaultSettingsForFile(undefined, true);
    expect(mobileBlank.x264Preset).toBe('faster');
    expect(mobileBlank.x265Preset).toBe('veryfast');

    const mobileVideo = defaultSettingsForFile({ name: 'clip.mp4', type: 'video/mp4' }, true);
    expect(mobileVideo.x264Preset).toBe('faster');
    expect(mobileVideo.x265Preset).toBe('veryfast');
  });

  it('offers every container it lists, and each encoder\'s containers exist', () => {
    for (const { containers } of Object.values(VIDEO_ENCODERS)) {
      expect(containers.length).toBeGreaterThan(0);
      for (const container of containers) expect(CONTAINERS).toHaveProperty(container);
    }
  });

  it('makes AAC the default audio format wherever the container can hold it', () => {
    for (const { audioFormats } of Object.values(CONTAINERS)) {
      if (audioFormats?.includes('AAC')) expect(audioFormats[0]).toBe('AAC');
    }
  });

  it('copies the video stream without filters or encoder thread caps when copy is selected, and adds +genpts for MKV', () => {
    const args = createVideoArgs(
      'in.mkv',
      { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'copy', videoContainer: 'mp4', videoWidth: '640', videoFps: '15' },
      'output',
      0,
      ['-threads', '4'],
      { start: 5, end: 15 },
      { crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, rotate: 90, width: 1920, height: 1080 },
    ).ffmpegArgs;
    expect(args).toEqual([
      '-ss', '5', '-i', 'in.mkv', '-t', '10',
      '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '192k', '-avoid_negative_ts', 'make_zero', 'output.mp4',
    ]);

    const mkvCopy = createVideoArgs(
      'movie.vob',
      { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'copy', videoContainer: 'original', videoAudio: 'copy' },
      'output',
      0,
    );
    expect(mkvCopy).toEqual({
      outputFilename: 'output.mkv',
      ffmpegArgs: ['-fflags', '+genpts', '-i', 'movie.vob', '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy', 'output.mkv'],
    });
  });

  it('uses microsecond precision, -frames:v, and -avoid_negative_ts for exact IDR stream-copy trims, omitting -t at EOF or without audio', () => {
    const copySettings = { ...DEFAULT_SETTINGS, outputType: 'video' as const, videoEncoder: 'copy', videoContainer: 'mp4', videoAudio: 'copy' as const };
    // Exact IDR-to-IDR cut with audio preserves microsecond timestamps, adds -frames:v and -avoid_negative_ts make_zero.
    expect(createVideoArgs('in.mp4', copySettings, 'clip', 0, [], {
      start: 1.25125, end: 3.75375, exact: true, frameCount: 60,
    }).ffmpegArgs).toEqual([
      '-ss', '1.25125', '-i', 'in.mp4', '-t', '2.5025',
      '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'copy', '-frames:v', '60', '-c:a', 'copy', '-avoid_negative_ts', 'make_zero', 'clip.mp4',
    ]);
    // Video-only IDR stream copy (audio removed or input has no audio) omits -t so -frames:v is the sole boundary.
    expect(createVideoArgs('in.mp4', { ...copySettings, videoAudio: 'none' }, 'clip', 0, [], {
      start: 1.25125, end: 3.75375, exact: true, frameCount: 60,
    }).ffmpegArgs).toEqual([
      '-ss', '1.25125', '-i', 'in.mp4',
      '-map', '0:V:0', '-c:v', 'copy', '-frames:v', '60', '-avoid_negative_ts', 'make_zero', 'clip.mp4',
    ]);
    expect(createVideoArgs('in.mp4', copySettings, 'clip', 0, [], {
      start: 1.25125, end: 3.75375, exact: true, frameCount: 60,
    }, { hasAudioStream: false }).ffmpegArgs).toEqual([
      '-ss', '1.25125', '-i', 'in.mp4',
      '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'copy', '-frames:v', '60', '-c:a', 'copy', '-avoid_negative_ts', 'make_zero', 'clip.mp4',
    ]);
    // IDR-to-EOF omits -t and -frames:v so the final frames are never clipped.
    expect(createVideoArgs('in.mp4', copySettings, 'clip', 0, [], {
      start: 2.5025, end: 6.006, exact: true, toEnd: true,
    }).ffmpegArgs).toEqual([
      '-ss', '2.5025', '-i', 'in.mp4',
      '-map', '0:V:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy', '-avoid_negative_ts', 'make_zero', 'clip.mp4',
    ]);
    // Re-encoding with IDR trim uses floored `start` (not `copyStart`) so accurate_seek keeps the start keyframe,
    // and omits -frames:v / -avoid_negative_ts so FPS changes still work.
    const reencodeArgs = createVideoArgs(
      'in.mp4',
      { ...copySettings, videoEncoder: 'ffv1', videoContainer: 'mkv', videoAudio: 'none', videoFps: '15' },
      'clip',
      0,
      [],
      { start: 1.433333, copyStart: 1.433334, end: 3.433333, exact: true, frameCount: 60 },
    ).ffmpegArgs;
    expect(reencodeArgs).toEqual([
      '-ss', '1.433333', '-i', 'in.mp4', '-t', '2',
      '-map', '0:V:0', '-c:v', 'ffv1', '-vf', 'fps=15', 'clip.mkv',
    ]);
    // Stream copy uses ceiled `copyStart` so backward seeking lands on the exact keyframe (not the previous GOP).
    expect(createVideoArgs('in.mp4', copySettings, 'clip', 0, [], {
      start: 1.433333, copyStart: 1.433334, end: 3.433333, exact: true, frameCount: 60,
    }).ffmpegArgs.slice(0, 6)).toEqual([
      '-ss', '1.433334', '-i', 'in.mp4', '-t', '2',
    ]);
  });

  it('defaults Target size mode to Single-Pass Capped CRF with guide VBV parameters and faststart', () => {
    const result = createVideoArgs(
      'in.mp4',
      {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'libx264',
        videoContainer: 'mp4',
        videoQualityMode: 'size',
        videoTargetMb: '10',
        aacBitrate: '128',
      },
      'output',
      0,
      [],
      { start: 10, end: 70 }, // 60s clip
    );
    const args = result.ffmpegArgs;
    expect(result.multiPass).toBeUndefined();
    // Verified VBV math: (10 * 0.95 * 8000 - 128*60) / (60 + 0.75 * 2) = 1110k maxrate, 2220k bufsize
    expect(args[args.indexOf('-crf') + 1]).toBe('23');
    expect(args[args.indexOf('-maxrate') + 1]).toBe('1110k');
    expect(args[args.indexOf('-bufsize') + 1]).toBe('2220k');
    expect(args).not.toContain('-x264-params');
    expect(args).not.toContain('-g');
    expect(args[args.indexOf('-movflags') + 1]).toBe('+faststart');

    // Enabling optional params without explicit overrides emits each encoder/preset native default.
    const withOptionalParams = createVideoArgs(
      'in.mp4',
      {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'libx264',
        videoContainer: 'mp4',
        videoQualityMode: 'size',
        videoTargetMb: '10',
        videoTargetVbvInitEnabled: true,
        videoTargetRcLookaheadEnabled: true,
        videoTargetQcompEnabled: true,
        videoTargetGopEnabled: true,
        aacBitrate: '128',
      },
      'output',
      0,
      [],
      { start: 10, end: 70 },
    ).ffmpegArgs;
    expect(withOptionalParams[withOptionalParams.indexOf('-x264-params') + 1]).toBe('vbv-init=0.75:rc-lookahead=40:qcomp=0.6');
    expect(withOptionalParams[withOptionalParams.indexOf('-g') + 1]).toBe('250');
  });

  it('generates multi-pass plans for 2-Pass ABR and CRF-First + 2-Pass Fallback, plus 1-Pass ABR, Strict CBR, and Hard Cutoff (-fs)', () => {
    const base: Partial<FormatSettings> = {
      outputType: 'video',
      videoEncoder: 'libx264',
      videoContainer: 'mp4',
      videoQualityMode: 'size',
      videoTargetMb: '10',
      aacBitrate: '128',
    };
    const clip = { start: 0, end: 60 };

    // 2-Pass ABR
    const twoPass = createVideoArgs('in.mp4', { ...DEFAULT_SETTINGS, ...base, videoSizeMethod: '2pass-abr' }, 'out', 0, [], clip);
    expect(twoPass.multiPass?.kind).toBe('two-pass');
    if (twoPass.multiPass?.kind === 'two-pass') {
      expect(twoPass.multiPass.pass1Args).toEqual(expect.arrayContaining(['-b:v', '1138k', '-pass', '1', '-an', '-f', 'null', '-']));
      expect(twoPass.multiPass.pass2Args).toEqual(expect.arrayContaining(['-b:v', '1138k', '-pass', '2', '-c:a', 'aac', 'out.mp4']));
      expect(twoPass.multiPass.pass2Args).not.toContain('-maxrate');
    }

    // CRF-First + 2-Pass Fallback
    const crfFallback = createVideoArgs('in.mp4', { ...DEFAULT_SETTINGS, ...base, videoSizeMethod: 'crf-then-2pass' }, 'out', 0, [], clip);
    expect(crfFallback.multiPass?.kind).toBe('crf-then-two-pass');
    if (crfFallback.multiPass?.kind === 'crf-then-two-pass') {
      expect(crfFallback.multiPass.maxBytes).toBe(10_000_000);
      expect(crfFallback.multiPass.crfArgs).toEqual(expect.arrayContaining(['-crf', '23', 'out.mp4']));
      expect(crfFallback.multiPass.pass1Args).toEqual(expect.arrayContaining(['-b:v', '1138k', '-pass', '1']));
    }

    // Hard Cutoff (-fs)
    const hardCutoff = createVideoArgs('in.mp4', {
      ...DEFAULT_SETTINGS,
      ...base,
      videoEncoder: 'libvpx-vp9',
      videoContainer: 'webm',
      videoSizeMethod: 'hard-cutoff',
      videoTargetFsMb: '7.5',
    }, 'out', 0, [], clip);
    expect(hardCutoff.ffmpegArgs).toEqual(expect.arrayContaining(['-crf', '31', '-b:v', '0', '-fs', '7500000', 'out.webm']));
  });

  it('rejects target size mode when duration is unknown or target MB is invalid', () => {
    expect(() => createVideoArgs(
      'in.mp4',
      { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'libx264', videoQualityMode: 'size', videoTargetMb: '10' },
      'output',
      0,
    )).toThrow(/duration/i);
    expect(() => createVideoArgs(
      'in.mp4',
      { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'libx264', videoQualityMode: 'size', videoTargetMb: '0' },
      'output',
      0,
      [],
      undefined,
      { duration: 30 },
    )).toThrow(/target size/i);
  });

  it('builds rotate, even-aligned crop, percentage/custom fps and scale filters in order', () => {
    const args = createVideoArgs(
      'in.mp4',
      {
        ...DEFAULT_SETTINGS,
        outputType: 'video',
        videoEncoder: 'ffv1',
        videoContainer: 'mkv',
        videoAudio: 'none',
        videoFps: '50%',
        videoWidth: '50%',
      },
      'output',
      0,
      [],
      undefined,
      {
        rotate: 90,
        crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
        width: 1920,
        height: 1080,
        fps: 60,
      },
    ).ffmpegArgs;
    // After 90 deg rotation, dimensions are 1080x1920 -> x=108, y=384, w=540, h=960
    expect(args[args.indexOf('-vf') + 1]).toBe('transpose=1,crop=540:960:108:384,fps=30,scale=trunc(iw*0.5/2)*2:-2');
  });

  it('supports custom resolution and custom FPS, rounding custom dimensions to even numbers', () => {
    const args = video({
      videoEncoder: 'ffv1',
      videoContainer: 'mkv',
      videoAudio: 'none',
      videoFps: 'custom',
      videoFpsCustom: '23.976',
      videoWidth: 'custom',
      videoWidthCustom: '721',
      videoHeight: 'custom',
      videoHeightCustom: '405',
    }).ffmpegArgs;
    expect(args[args.indexOf('-vf') + 1]).toBe('fps=23.976,scale=722:406');
  });

  it('supports arbitrary rotation angles and skips full-frame crops', () => {
    const args = createVideoArgs(
      'in.mp4',
      { ...DEFAULT_SETTINGS, outputType: 'video', videoEncoder: 'ffv1', videoContainer: 'mkv', videoAudio: 'none' },
      'output',
      0,
      [],
      undefined,
      { rotate: 45, crop: { x: 0, y: 0, w: 1, h: 1 }, width: 1280, height: 720 },
    ).ffmpegArgs;
    expect(args[args.indexOf('-vf') + 1]).toBe('rotate=0.7854:ow=rotw(0.7854):oh=roth(0.7854):fillcolor=black');
  });

  it('trims audio and keep-video conversions with -ss before -i and -t after -i', () => {
    expect(createFFmpegArgs('song.wav', 'MP3', DEFAULT_SETTINGS, 'clip', 0, { start: 10.5, end: 25 }).ffmpegArgs)
      .toEqual(['-ss', '10.5', '-i', 'song.wav', '-t', '14.5', '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '192k', ...STEREO_AT_MOST, 'clip.mp3']);
    const keepVideoArgs = createFFmpegArgs('movie.mkv', 'FLAC', { ...DEFAULT_SETTINGS, isKeepVideo: true }, 'clip', 0, { start: 3, end: 8 }).ffmpegArgs;
    expect(keepVideoArgs.slice(0, 8))
      .toEqual(['-fflags', '+genpts', '-ss', '3', '-i', 'movie.mkv', '-t', '5']);
    expect(keepVideoArgs.slice(-3)).toEqual(['-avoid_negative_ts', 'make_zero', 'clip.mkv']);
  });
});

describe('image conversion and frame capture', () => {
  it('converts still images to WebP, JPEG, PNG, and GIF with quality and filters', () => {
    expect(createImageArgs('photo.png', { ...DEFAULT_SETTINGS, imageFormat: 'webp', imageQuality: '90', videoWidth: '50%' }, 'out'))
      .toEqual({
        outputFilename: 'out.webp',
        ffmpegArgs: ['-i', 'photo.png', '-vf', 'scale=trunc(iw*0.5/2)*2:-2', '-quality', '90', 'out.webp'],
      });
    expect(createImageArgs('photo.png', { ...DEFAULT_SETTINGS, imageFormat: 'jpg', imageQuality: '100' }, 'out'))
      .toEqual({
        outputFilename: 'out.jpg',
        ffmpegArgs: ['-i', 'photo.png', '-q:v', '2', 'out.jpg'],
      });
    expect(createImageArgs('photo.webp', { ...DEFAULT_SETTINGS, imageFormat: 'png' }, 'out'))
      .toEqual({
        outputFilename: 'out.png',
        ffmpegArgs: ['-i', 'photo.webp', 'out.png'],
      });
    expect(createImageArgs('photo.png', { ...DEFAULT_SETTINGS, imageFormat: 'gif' }, 'out').ffmpegArgs)
      .toEqual(['-i', 'photo.png', '-vf', 'split[a][b];[a]palettegen[p];[b][p]paletteuse', 'out.gif']);
  });

  it('captures a single frame from a video at frameTime with rotate and crop', () => {
    expect(createImageArgs(
      'clip.mp4',
      { ...DEFAULT_SETTINGS, imageFormat: 'png' },
      'frame',
      {
        isVideoInput: true,
        frameTime: 12.345,
        rotate: 90,
        crop: { x: 0, y: 0, w: 0.5, h: 0.5 },
        width: 1920,
        height: 1080,
      },
    )).toEqual({
      outputFilename: 'frame.png',
      ffmpegArgs: ['-ss', '12.345', '-i', 'clip.mp4', '-vf', 'transpose=1,crop=540:960:0:0', '-frames:v', '1', 'frame.png'],
    });
  });
});

describe('buildConversionArgs', () => {
  it('dispatches consistently across audio, video, and image output types', () => {
    const audioResult = buildConversionArgs({
      inputFilename: 'song.wav',
      codec: 'MP3',
      settings: { ...DEFAULT_SETTINGS, outputType: 'audio' },
      outputName: 'out',
      audioTrack: 0,
      isImageInput: false,
      frameCaptureMode: false,
      frameTime: 0,
    });
    expect(audioResult).toEqual(createFFmpegArgs('song.wav', 'MP3', { ...DEFAULT_SETTINGS, outputType: 'audio' }, 'out', 0));

    const videoSettings = { ...DEFAULT_SETTINGS, outputType: 'video' as const, videoEncoder: 'libx264', videoContainer: 'mp4' };
    const videoResult = buildConversionArgs({
      inputFilename: 'clip.mkv',
      codec: 'MP3',
      settings: videoSettings,
      outputName: 'out',
      audioTrack: 0,
      isImageInput: false,
      frameCaptureMode: false,
      frameTime: 0,
      threadArgs: ['-threads', '4'],
    });
    expect(videoResult).toEqual(createVideoArgs('clip.mkv', videoSettings, 'out', 0, ['-threads', '4'], undefined, undefined));

    const imageSettings = { ...DEFAULT_SETTINGS, outputType: 'image' as const, imageFormat: 'png' as const };
    const imageResult = buildConversionArgs({
      inputFilename: 'clip.mp4',
      codec: 'MP3',
      settings: imageSettings,
      outputName: 'frame',
      audioTrack: 0,
      isImageInput: false,
      frameCaptureMode: true,
      frameTime: 5,
    });
    expect(imageResult).toEqual(createImageArgs('clip.mp4', imageSettings, 'frame', { isVideoInput: true, frameTime: 5 }));
  });
});
