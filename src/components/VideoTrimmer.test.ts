import { describe, expect, it } from 'vitest';
import { formatTime, parseTime } from './VideoTrimmer';

describe('formatTime & parseTime', () => {
  it('formats seconds as M:SS.ss or H:MM:SS.ss', () => {
    expect(formatTime(0)).toBe('0:00.00');
    expect(formatTime(75.25)).toBe('1:15.25');
    expect(formatTime(3725)).toBe('1:02:05.00');
  });

  it('parses raw seconds, MM:SS.d, and HH:MM:SS.d', () => {
    expect(parseTime('12.5')).toBe(12.5);
    expect(parseTime('1:15.25')).toBe(75.25);
    expect(parseTime('01:02:05')).toBe(3725);
    expect(parseTime('')).toBeNull();
    expect(parseTime('abc')).toBeNull();
    expect(parseTime('1:2:3:4')).toBeNull();
    expect(parseTime('-5')).toBeNull();
  });
});
