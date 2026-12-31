import { describe, expect, it } from 'vitest';
import {
  classifyStreamBitrateMode,
  detectMp3HeaderBitrateMode,
  detectX26xBitrateMode,
  estimateBitrateFromPackets,
  parsePacketsCompact,
  type PacketSample,
} from './bitrateMode';
import {
  applyBitrateMode,
  parseIdrFlagsFromTrace,
  parseKeyframesOutput,
  parseProbeOutput,
} from './probeFile';

const PROBE_JSON = JSON.stringify({
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, bit_rate: '4000000', avg_frame_rate: '30000/1001' },
    { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 6, channel_layout: '5.1', bit_rate: '384000' },
    { index: 2, codec_type: 'audio', codec_name: 'opus', sample_rate: '48000', channels: 2 },
    { codec_type: 'subtitle' },
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', format_long_name: 'QuickTime / MOV', duration: '125.5' },
});

describe('parseProbeOutput', () => {
  it('includes track language and title when present and ignores malformed tags', () => {
    const info = parseProbeOutput(JSON.stringify({ streams: [
      { codec_type: 'audio', tags: { language: 'fra', title: 'Commentary' } },
      { codec_type: 'audio', tags: { language: 123, title: '' } },
    ] }));
    expect(info.streams.map(stream => stream.details)).toEqual([['fra', 'Commentary'], []]);
  });
  it('summarises the format, duration and each stream including video framerate', () => {
    expect(parseProbeOutput(PROBE_JSON)).toEqual({
      duration: 125.5,
      format: 'QuickTime / MOV',
      streams: [
        { index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, fps: 29.97, bitrate: 4000000, details: ['1920x1080', '29.97 fps', '4000 kbps'] },
        { index: 1, type: 'audio', codec: 'aac', bitrate: 384000, details: ['48000 Hz', '5.1', '384 kbps'] },
        { index: 2, type: 'audio', codec: 'opus', details: ['48000 Hz', '2 channels'] },
        { index: 3, type: 'subtitle', codec: undefined, details: [] },
      ],
    });
  });
  it('estimates average stream bitrate from packet samples', () => {
    const packets: PacketSample[] = Array.from({ length: 10 }, (_, i) => ({
      size: 1000,
      durationTime: 0.025,
      ptsTime: i * 0.025,
    }));
    // 10 * 1000 bytes * 8 / (10 * 0.025s) = 320,000 bps
    expect(estimateBitrateFromPackets(packets)).toBe(320_000);
    expect(estimateBitrateFromPackets([{ size: 1000, durationTime: 0.025 }])).toBeUndefined();
  });
  it('falls back from invalid avg_frame_rate to r_frame_rate and ignores 0/0', () => {
    const info = parseProbeOutput(JSON.stringify({ streams: [
      { codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '60/1' },
      { codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '0/0' },
    ] }));
    expect(info.streams.map(stream => stream.fps)).toEqual([60, undefined]);
    expect(info.streams.map(stream => stream.details)).toEqual([['60 fps'], []]);
  });
  it('omits framerate for still images and attached cover art', () => {
    const pngInfo = parseProbeOutput(JSON.stringify({
      format: { format_name: 'png_pipe' },
      streams: [{ codec_type: 'video', codec_name: 'png', width: 800, height: 600, avg_frame_rate: '0/0', r_frame_rate: '25/1' }],
    }));
    expect(pngInfo.streams[0]).toEqual({ index: 0, type: 'video', codec: 'png', width: 800, height: 600, details: ['800x600'] });

    const coverArtInfo = parseProbeOutput(JSON.stringify({
      format: { format_name: 'mp3' },
      streams: [
        { index: 0, codec_type: 'audio', codec_name: 'mp3', sample_rate: '44100', channels: 2 },
        { index: 1, codec_type: 'video', codec_name: 'mjpeg', width: 500, height: 500, r_frame_rate: '90000/1', disposition: { attached_pic: 1 } },
      ],
    }));
    expect(coverArtInfo.streams[1]).toEqual({ index: 1, type: 'video', codec: 'mjpeg', width: 500, height: 500, details: ['500x500'] });
  });
  it('infers deterministic CBR/VBR modes from inherent codec properties', () => {
    const info = parseProbeOutput(JSON.stringify({
      streams: [
        { index: 0, codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '48000', channels: 2, bit_rate: '1536000' },
        { index: 1, codec_type: 'audio', codec_name: 'ac3', sample_rate: '48000', channel_layout: '5.1', bit_rate: '640000' },
        { index: 2, codec_type: 'audio', codec_name: 'flac', sample_rate: '48000', channels: 2 },
        { index: 3, codec_type: 'video', codec_name: 'ffv1', width: 1280, height: 720, avg_frame_rate: '30/1' },
      ],
    }));
    expect(info.streams.map(s => [s.bitrateMode, s.details])).toEqual([
      ['CBR', ['48000 Hz', '2 channels', '1536 kbps (CBR)']],
      ['CBR', ['48000 Hz', '5.1', '640 kbps (CBR)']],
      ['VBR', ['48000 Hz', '2 channels', 'VBR']],
      ['VBR', ['1280x720', '30 fps', 'VBR']],
    ]);
  });
  it('tolerates missing sections and unknown durations', () => {
    expect(parseProbeOutput(JSON.stringify({ format: { duration: 'N/A', format_name: 'wav' } })))
      .toEqual({ duration: undefined, format: 'wav', streams: [] });
  });
});

describe('applyBitrateMode', () => {
  it('appends mode in parentheses to an existing bitrate detail or standalone when absent', () => {
    const withBitrate = applyBitrateMode({ index: 0, type: 'video', details: ['1920x1080', '29.97 fps', '4000 kbps'] }, 'VBR');
    expect(withBitrate.bitrateMode).toBe('VBR');
    expect(withBitrate.details).toEqual(['1920x1080', '29.97 fps', '4000 kbps (VBR)']);

    const withoutBitrate = applyBitrateMode({ index: 1, type: 'audio', details: ['48000 Hz', 'stereo'] }, 'ABR');
    expect(withoutBitrate.bitrateMode).toBe('ABR');
    expect(withoutBitrate.details).toEqual(['48000 Hz', 'stereo', 'ABR']);
  });
});

describe('detectMp3HeaderBitrateMode', () => {
  const buildLameHeader = (tag: 'Xing' | 'Info', vbrMethod: number) => {
    const buf = new Uint8Array(200);
    const enc = new TextEncoder();
    buf.set(enc.encode(tag), 36);
    buf.set(enc.encode('LAME3.100'), 36 + 120);
    buf[36 + 120 + 9] = vbrMethod;
    return buf;
  };

  it('reads CBR, ABR, and VBR from LAME VBR method byte', () => {
    expect(detectMp3HeaderBitrateMode(buildLameHeader('Info', 1))).toBe('CBR');
    expect(detectMp3HeaderBitrateMode(buildLameHeader('Xing', 2))).toBe('ABR');
    expect(detectMp3HeaderBitrateMode(buildLameHeader('Xing', 4))).toBe('VBR');
    expect(detectMp3HeaderBitrateMode(buildLameHeader('Xing', 9))).toBe('ABR');
  });

  it('falls back to Info=CBR, Xing=VBR, and VBRI=VBR without a LAME tag', () => {
    const enc = new TextEncoder();
    expect(detectMp3HeaderBitrateMode(enc.encode('....Info....'))).toBe('CBR');
    expect(detectMp3HeaderBitrateMode(enc.encode('....Xing....'))).toBe('VBR');
    expect(detectMp3HeaderBitrateMode(enc.encode('....VBRI....'))).toBe('VBR');
    expect(detectMp3HeaderBitrateMode(enc.encode('no header here'))).toBeUndefined();
  });
});

describe('detectX26xBitrateMode', () => {
  const enc = new TextEncoder();

  it('detects CRF, ABR, and CBR from x264 and x265 SEI strings', () => {
    expect(detectX26xBitrateMode(enc.encode('x264 - core 164 r3108 - options: cabac=1 rc=crf crf=23.0'))).toBe('VBR');
    expect(detectX26xBitrateMode(enc.encode('x264 - core 164 r3108 - options: cabac=1 rc=abr bitrate=2000'))).toBe('ABR');
    expect(detectX26xBitrateMode(enc.encode('x264 - core 164 r3108 - options: cabac=1 rc=cbr bitrate=2000'))).toBe('CBR');
    expect(detectX26xBitrateMode(enc.encode('x264 - core 164 r3108 - options: nal_hrd=cbr rc=2pass'))).toBe('CBR');
    expect(detectX26xBitrateMode(enc.encode('x265 (build 199): rc=crf crf=28.0'))).toBe('VBR');
    expect(detectX26xBitrateMode(enc.encode('x265 (build 199): rc=abr bitrate=3000'))).toBe('ABR');
    expect(detectX26xBitrateMode(enc.encode('random binary payload'))).toBeUndefined();
  });
});

describe('parsePacketsCompact and classifyStreamBitrateMode', () => {
  it('parses ffprobe compact packet lines by stream_index', () => {
    const output = [
      'packet|stream_index=0|pts_time=0.000000|dts_time=0.000000|duration_time=0.033333|size=12000',
      'packet|stream_index=1|pts_time=0.000000|dts_time=0.000000|duration_time=0.021333|size=512',
      'packet|stream_index=0|pts_time=0.033333|dts_time=0.033333|duration_time=0.033333|size=4000',
    ].join('\n');
    const parsed = parsePacketsCompact(output);
    expect(parsed.get(0)).toHaveLength(2);
    expect(parsed.get(1)).toEqual([{ size: 512, durationTime: 0.021333, ptsTime: 0, dtsTime: 0 }]);
  });

  it('classifies audio packets as CBR, ABR, or VBR', () => {
    // CBR MP3: alternating 417 / 418 bytes (1-byte padding slot).
    const cbrAudio: PacketSample[] = Array.from({ length: 150 }, (_, i) => ({
      size: i % 2 === 0 ? 417 : 418,
      durationTime: 0.026122,
      ptsTime: i * 0.026122,
    }));
    expect(classifyStreamBitrateMode('audio', cbrAudio)).toBe('CBR');

    // ABR AAC: individual packets fluctuate moderately, but 1-second windows stay near target.
    const abrAudio: PacketSample[] = Array.from({ length: 200 }, (_, i) => ({
      size: 460 + ((i * 37) % 100), // 460..559 bytes per packet, steady 1s average
      durationTime: 0.021333,
      ptsTime: i * 0.021333,
    }));
    expect(classifyStreamBitrateMode('audio', abrAudio)).toBe('ABR');

    // VBR audio: 1-second windows swing widely between quiet and dense sections.
    const vbrAudio: PacketSample[] = Array.from({ length: 200 }, (_, i) => {
      const sec = Math.floor((i * 0.021333));
      const base = [180, 520, 900, 260, 740][sec % 5];
      return { size: base + ((i * 13) % 40), durationTime: 0.021333, ptsTime: i * 0.021333 };
    });
    expect(classifyStreamBitrateMode('audio', vbrAudio)).toBe('VBR');
  });

  it('classifies video packets as CBR, ABR, or VBR over 1-second windows despite I/P/B frame variance', () => {
    const makeVideoPackets = (perSecMultiplier: number[]): PacketSample[] => {
      const packets: PacketSample[] = [];
      const fps = 30;
      for (let sec = 0; sec < perSecMultiplier.length; sec++) {
        for (let f = 0; f < fps; f++) {
          const isKeyframe = f === 0;
          const baseSize = isKeyframe ? 40_000 : 8_000;
          packets.push({
            size: Math.round(baseSize * perSecMultiplier[sec]),
            durationTime: 1 / fps,
            dtsTime: sec + f / fps,
          });
        }
      }
      return packets;
    };

    expect(classifyStreamBitrateMode('video', makeVideoPackets([1.0, 1.01, 0.99, 1.0, 1.02]), 30)).toBe('CBR');
    expect(classifyStreamBitrateMode('video', makeVideoPackets([0.9, 1.12, 0.95, 1.08, 0.92]), 30)).toBe('ABR');
    expect(classifyStreamBitrateMode('video', makeVideoPackets([0.4, 1.8, 0.6, 1.5, 0.7]), 30)).toBe('VBR');
    // Too short (< 3 full seconds) and inter-frame: returns undefined rather than guessing.
    expect(classifyStreamBitrateMode('video', makeVideoPackets([1.0, 1.0]), 30)).toBeUndefined();
  });
});

describe('parseKeyframesOutput', () => {
  it('extracts keyframes with packet indices, normalizes by format start_time, and reads stream codec', () => {
    const csv = [
      'packet,132000,1.466667,126000,1.400000,K__,MPEGTS Stream ID,224',
      'packet,135000,1.500000,129000,1.433333,___,MPEGTS Stream ID,224',
      'packet,138000,1.533333,132000,1.466667,___,MPEGTS Stream ID,224',
      'packet,222000,2.466667,216000,2.400000,K__,MPEGTS Stream ID,224',
      'packet,N/A,N/A,312000,3.466667,K__',
      'stream,h264,1/90000',
      'format,1.466667',
    ].join('\n');

    // 222000/90000 = 2.466666666...s; subtracting format.start_time (1.466667s) yields 0.999999666...s,
    // so re-encoding floors to 0.999999 (start_time + ss = 2.466666 <= PTS) and stream copy ceils to 1 (>= PTS).
    expect(parseKeyframesOutput(csv)).toEqual({
      codec: 'h264',
      totalPackets: 5,
      keyframes: [
        { time: 0, packetIndex: 0 },
        { time: 0.999999, copySeekTime: 1, packetIndex: 3 },
        { time: 1.999999, copySeekTime: 2, packetIndex: 4 },
      ],
    });
  });

  it('computes exact floor time (for re-encoding) and ceil copySeekTime (for stream copy) from rational pts * time_base', () => {
    // 43/30 = 1.433333333...s -> time floors to 1.433333 (<= true PTS) and copySeekTime ceils to 1.433334 (>= true PTS).
    const repeatingCsv = [
      'packet,0,0.000000,0,0.000000,K__',
      'packet,129000,1.433333,129000,1.433333,K__',
      'stream,h264,1/90000',
      'format,0.000000',
    ].join('\n');
    expect(parseKeyframesOutput(repeatingCsv).keyframes).toEqual([
      { time: 0, packetIndex: 0 },
      { time: 1.433333, copySeekTime: 1.433334, packetIndex: 1 },
    ]);

    // 30030/24000 = 1.25125s is an exact microsecond: floor === ceil, so copySeekTime is omitted.
    const exactCsv = [
      'packet,0,0.000000,0,0.000000,K__',
      'packet,30030,1.251250,28028,1.167833,K__',
      'stream,h264,1/24000',
      'format,0.000000',
    ].join('\n');
    expect(parseKeyframesOutput(exactCsv).keyframes).toEqual([
      { time: 0, packetIndex: 0 },
      { time: 1.25125, packetIndex: 1 },
    ]);

    // When format.start_time (1.433333) was truncated down from 129000/90000, packet 1's copySeekTime
    // (1.000001) ensures start_time + ss (2.433334) >= true PTS (219000/90000 = 2.4333333...) for stream copy,
    // while time (1) keeps start_time + ss (2.433333) <= true PTS for re-encoding.
    const offsetCsv = [
      'packet,129000,1.433333,129000,1.433333,K__',
      'packet,219000,2.433333,219000,2.433333,K__',
      'stream,h264,1/90000',
      'format,1.433333',
    ].join('\n');
    expect(parseKeyframesOutput(offsetCsv).keyframes).toEqual([
      { time: 0, copySeekTime: 0.000001, packetIndex: 0 },
      { time: 1, copySeekTime: 1.000001, packetIndex: 1 },
    ]);
  });

  it('deduplicates identical keyframe timestamps, ignores malformed rows, and falls back to pts_time without time_base', () => {
    const csv = [
      'packet,0,0.000000,0,0.000000,K__',
      'packet,0,0.000000,0,0.000000,K__',
      'packet,N/A,N/A,N/A,N/A,K__',
      'packet,N/A,1.251250,N/A,1.167833,K__',
      'format,N/A',
    ].join('\n');

    expect(parseKeyframesOutput(csv)).toEqual({
      totalPackets: 4,
      keyframes: [
        { time: 0, packetIndex: 0 },
        { time: 1.25125, packetIndex: 3 },
      ],
    });
  });

  it('filters strict IDR flags in raw packet order before timestamp sorting and deduplication', () => {
    const csv = [
      'packet,180000,2.000000,171000,1.900000,K__', // pkt 0: IDR, out-of-order timestamp
      'packet,90000,1.000000,81000,0.900000,K__',   // pkt 1: non-IDR, duplicate timestamp with pkt 2
      'packet,90000,1.000000,85500,0.950000,K__',   // pkt 2: IDR, same timestamp as pkt 1
      'packet,N/A,N/A,N/A,N/A,K__',                 // pkt 3: malformed timestamp, non-IDR
      'packet,270000,3.000000,261000,2.900000,K__', // pkt 4: non-IDR
      'stream,h264,1/90000',
      'format,0.000000',
    ].join('\n');

    expect(parseKeyframesOutput(csv, [true, false, true, false, false])).toEqual({
      codec: 'h264',
      totalPackets: 5,
      keyframes: [
        { time: 1, packetIndex: 2 },
        { time: 2, packetIndex: 0 },
      ],
    });
  });
});

describe('parseIdrFlagsFromTrace', () => {
  it('distinguishes strict H.264 IDR frames (nal_unit_type 5) from open-GOP non-IDR I-frames (nal_unit_type 1)', () => {
    const logs = [
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00111 = 7',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           01000 = 8',
      '[trace_headers @ 0x1] Packet: 2835 bytes, key frame, pts 0, dts -1024, duration 512.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00110 = 6',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00101 = 5',
      '[trace_headers @ 0x1] Packet: 744 bytes, pts 1536, dts -512, duration 512.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00001 = 1',
      '[trace_headers @ 0x1] Packet: 3000 bytes, key frame, pts 15360, dts 13312, duration 512.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00110 = 6',
      '[trace_headers @ 0x1] Recovery Point',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00001 = 1',
      '[trace_headers @ 0x1] Packet: 3018 bytes, key frame, pts 30720, dts 29696, duration 512.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00101 = 5',
    ];
    expect(parseIdrFlagsFromTrace(logs, 'h264')).toEqual([true, false, true]);
  });

  it('distinguishes strict HEVC IDR frames (19, 20) from CRA open-GOP keyframes (21)', () => {
    const logs = [
      '[trace_headers @ 0x1] Packet: 1000 bytes, key frame, pts 0.',
      '[trace_headers @ 0x1] 1           nal_unit_type                                          010011 = 19',
      '[trace_headers @ 0x1] Packet: 1200 bytes, key frame, pts 3000.',
      '[trace_headers @ 0x1] 1           nal_unit_type                                          010101 = 21',
      '[trace_headers @ 0x1] Packet: 1100 bytes, key frame, pts 6000.',
      '[trace_headers @ 0x1] 1           nal_unit_type                                          010100 = 20',
    ];
    expect(parseIdrFlagsFromTrace(logs, 'hevc')).toEqual([true, false, true]);
  });

  it('returns empty array for codecs without IDR NAL unit types', () => {
    expect(parseIdrFlagsFromTrace(['[trace_headers @ 0x1] Packet: 500 bytes, key frame, pts 0.'], 'vp9')).toEqual([]);
  });
});

describe('probeKeyframes AbortSignal handling', () => {
  it('forwards AbortSignal to ffprobe and cleans up when aborted', async () => {
    const { probeKeyframes } = await import('./probeFile');
    const controller = new AbortController();
    const receivedSignals: (AbortSignal | undefined)[] = [];
    const unmounts: string[] = [];
    const fakeFFmpeg = {
      loaded: true,
      load: async () => true,
      createDir: async () => true,
      deleteFile: async () => true,
      mount: async () => true,
      unmount: async (dir: string) => { unmounts.push(dir); return true; },
      ffprobe: async (_args: string[], _timeout?: number, options?: { signal?: AbortSignal }) => {
        receivedSignals.push(options?.signal);
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
      exec: async () => 0,
      readFile: async () => '',
      on: () => {},
      off: () => {},
    };

    await expect(
      probeKeyframes(
        fakeFFmpeg as unknown as import('@ffmpeg/ffmpeg').FFmpeg,
        new File(['video'], 'clip.mp4'),
        'h264',
        () => true,
        undefined,
        controller.signal,
      ),
    ).rejects.toThrow('Aborted');

    expect(receivedSignals).toEqual([controller.signal]);
    expect(unmounts).toEqual(['/probe-keyframes']);
  });

  it('applies trace_headers IDR flags in raw packet order before deduplicating or sorting', async () => {
    const { probeKeyframes } = await import('./probeFile');
    const csv = [
      'packet,180000,2.000000,171000,1.900000,K__', // pkt 0: IDR (nal_unit_type 5)
      'packet,90000,1.000000,81000,0.900000,K__',   // pkt 1: non-IDR (nal_unit_type 1), duplicate timestamp
      'packet,90000,1.000000,85500,0.950000,K__',   // pkt 2: IDR (nal_unit_type 5), duplicate timestamp
      'packet,270000,3.000000,261000,2.900000,K__', // pkt 3: non-IDR (nal_unit_type 1)
      'stream,h264,1/90000',
      'format,0.000000',
    ].join('\n');
    const traceLogs = [
      '[trace_headers @ 0x1] Packet: 1000 bytes, key frame, pts 2000.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00101 = 5',
      '[trace_headers @ 0x1] Packet: 1000 bytes, key frame, pts 1000.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00001 = 1',
      '[trace_headers @ 0x1] Packet: 1000 bytes, key frame, pts 1000.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00101 = 5',
      '[trace_headers @ 0x1] Packet: 1000 bytes, key frame, pts 3000.',
      '[trace_headers @ 0x1] 3           nal_unit_type                                           00001 = 1',
    ];
    let logListener: ((entry: { message: string }) => void) | undefined;
    const fakeFFmpeg = {
      loaded: true,
      load: async () => true,
      createDir: async () => true,
      deleteFile: async () => true,
      mount: async () => true,
      unmount: async () => true,
      ffprobe: async () => 0,
      exec: async () => {
        for (const message of traceLogs) logListener?.({ message });
        return 0;
      },
      readFile: async () => csv,
      on: (_event: string, listener: (entry: { message: string }) => void) => { logListener = listener; },
      off: () => { logListener = undefined; },
    };

    const result = await probeKeyframes(
      fakeFFmpeg as unknown as import('@ffmpeg/ffmpeg').FFmpeg,
      new File(['video'], 'clip.mp4'),
      'h264',
      () => true,
    );

    expect(result).toEqual({
      keyframes: [
        { time: 1, packetIndex: 2 },
        { time: 2, packetIndex: 0 },
      ],
      totalPackets: 4,
      strictIdrChecked: true,
      excludedNonIdrCount: 2,
    });
  });
});
