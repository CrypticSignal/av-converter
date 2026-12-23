import { describe, expect, it } from 'vitest';
import { parseIdrFlagsFromTrace, parseKeyframesOutput, parseProbeOutput } from './probeFile';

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
  it('summarises the format, duration and each stream', () => {
    expect(parseProbeOutput(PROBE_JSON)).toEqual({
      duration: 125.5,
      format: 'QuickTime / MOV',
      streams: [
        { index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, fps: 29.97, details: ['1920x1080', '4000 kbps'] },
        { index: 1, type: 'audio', codec: 'aac', details: ['48000 Hz', '5.1', '384 kbps'] },
        { index: 2, type: 'audio', codec: 'opus', details: ['48000 Hz', '2 channels'] },
        { index: 3, type: 'subtitle', codec: undefined, details: [] },
      ],
    });
  });
  it('falls back from invalid avg_frame_rate to r_frame_rate and ignores 0/0', () => {
    const info = parseProbeOutput(JSON.stringify({ streams: [
      { codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '60/1' },
      { codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '0/0' },
    ] }));
    expect(info.streams.map(stream => stream.fps)).toEqual([60, undefined]);
  });
  it('tolerates missing sections and unknown durations', () => {
    expect(parseProbeOutput(JSON.stringify({ format: { duration: 'N/A', format_name: 'wav' } })))
      .toEqual({ duration: undefined, format: 'wav', streams: [] });
  });
});

describe('parseKeyframesOutput', () => {
  it('extracts keyframes with packet indices, normalizes by format start_time, and reads stream codec', () => {
    const csv = [
      'packet,1.466667,1.400000,K__,MPEGTS Stream ID,224',
      'packet,1.500000,1.433333,___,MPEGTS Stream ID,224',
      'packet,1.533333,1.466667,___,MPEGTS Stream ID,224',
      'packet,2.466667,2.400000,K__,MPEGTS Stream ID,224',
      'packet,N/A,3.466667,K__',
      'stream,h264',
      'format,1.466667',
    ].join('\n');

    expect(parseKeyframesOutput(csv)).toEqual({
      codec: 'h264',
      totalPackets: 5,
      keyframes: [
        { time: 0, packetIndex: 0 },
        { time: 1, packetIndex: 3 },
        { time: 2, packetIndex: 4 },
      ],
    });
  });

  it('deduplicates identical keyframe timestamps and ignores malformed rows', () => {
    const csv = [
      'packet,0.000000,0.000000,K__',
      'packet,0.000000,0.000000,K__',
      'packet,N/A,N/A,K__',
      'packet,1.251250,1.167833,K__',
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
