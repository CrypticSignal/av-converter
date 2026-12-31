import { describe, expect, it } from 'vitest';
import {
  buildCutPoints,
  formatTime,
  nearestCutPointIndex,
  parseTime,
  selectVisibleCutPointMarks,
  snapTrimToCutPoints,
  stepCutPoint,
} from './trimUtils';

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

describe('IDR cut points & snapping', () => {
  const keyframes = [
    { time: 0, packetIndex: 0 },
    { time: 1.25125, packetIndex: 30 },
    { time: 2.5025, packetIndex: 60 },
    { time: 3.75375, packetIndex: 90 },
    { time: 5.005, packetIndex: 120 },
  ];
  const duration = 6.006;

  it('builds cut points from IDR frames plus end-of-file', () => {
    const points = buildCutPoints(keyframes, duration);
    expect(points).toEqual([
      { time: 0, packetIndex: 0 },
      { time: 1.25125, packetIndex: 30 },
      { time: 2.5025, packetIndex: 60 },
      { time: 3.75375, packetIndex: 90 },
      { time: 5.005, packetIndex: 120 },
      { time: 6.006, isEnd: true },
    ]);
  });

  it('snaps free-form trim ranges to nearest IDR cut points with exact frame counts', () => {
    const points = buildCutPoints(keyframes, duration);
    // Start ~1.4 -> KF 1 (1.25125, pkt 30), End ~3.6 -> KF 3 (3.75375, pkt 90) => 60 frames
    expect(snapTrimToCutPoints(points, 1.4, 3.6)).toEqual({
      start: 1.25125,
      end: 3.75375,
      exact: true,
      frameCount: 60,
    });
    // Start ~2.6 -> KF 2 (2.5025), End ~5.9 -> EOF (6.006) => toEnd: true, no frameCount
    expect(snapTrimToCutPoints(points, 2.6, 5.9)).toEqual({
      start: 2.5025,
      end: 6.006,
      exact: true,
      toEnd: true,
    });
    // Full range [0, EOF] collapses to null (no trim).
    expect(snapTrimToCutPoints(points, 0.1, 5.95)).toBeNull();
  });

  it('propagates copySeekTime to copyStart for interior cuts and omits it when starting at file start', () => {
    const rationalPoints = buildCutPoints([
      { time: 0.000001, copySeekTime: 0.000002, packetIndex: 0 },
      { time: 1.433333, copySeekTime: 1.433334, packetIndex: 43 },
      { time: 2.866666, copySeekTime: 2.866667, packetIndex: 86 },
    ], 4);
    // Starting at packet 0 normalizes start to 0 and drops copyStart so FFmpeg omits -ss.
    expect(snapTrimToCutPoints(rationalPoints, 0, 1.433333)).toEqual({
      start: 0,
      end: 1.433333,
      exact: true,
      frameCount: 43,
    });
    // Starting at an interior keyframe carries copySeekTime into copyStart.
    expect(snapTrimToCutPoints(rationalPoints, 1.433333, 2.866666)).toEqual({
      start: 1.433333,
      copyStart: 1.433334,
      end: 2.866666,
      exact: true,
      frameCount: 43,
    });
  });

  it('prevents start from meeting or passing end when dragging a handle', () => {
    const points = buildCutPoints(keyframes, duration);
    // End is at KF 2 (2.5025); dragging start to 3.0 clamps start to KF 1 (1.25125).
    expect(snapTrimToCutPoints(points, 3.0, 2.5025, 'start')).toEqual({
      start: 1.25125,
      end: 2.5025,
      exact: true,
      frameCount: 30,
    });
    // Start is at KF 3 (3.75375); dragging end to 2.0 clamps end to KF 4 (5.005).
    expect(snapTrimToCutPoints(points, 3.75375, 2.0, 'end')).toEqual({
      start: 3.75375,
      end: 5.005,
      exact: true,
      frameCount: 30,
    });
  });

  it('steps start and end one IDR frame at a time and stops at valid limits', () => {
    const points = buildCutPoints(keyframes, duration);
    expect(stepCutPoint(points, 0, duration, 'start', -1)).toBeNull();
    expect(stepCutPoint(points, 0, duration, 'end', 1)).toBeNull();
    expect(stepCutPoint(points, 0, duration, 'start', 1)).toEqual({
      trim: { start: 1.25125, end: 6.006, exact: true, toEnd: true },
      targetTime: 1.25125,
    });
    expect(stepCutPoint(points, 1.25125, 2.5025, 'start', 1)).toBeNull();
    expect(stepCutPoint(points, 1.25125, 2.5025, 'end', -1)).toBeNull();
    expect(stepCutPoint(points, 1.25125, 6.006, 'end', -1)).toEqual({
      trim: { start: 1.25125, end: 5.005, exact: true, frameCount: 90 },
      targetTime: 5.005,
    });
  });

  it('handles single-IDR videos cleanly by always keeping the full range', () => {
    const single = buildCutPoints([{ time: 0, packetIndex: 0 }], 3.5);
    expect(single).toHaveLength(2);
    expect(nearestCutPointIndex(single, 1.5, 0, 0)).toBe(0);
    expect(snapTrimToCutPoints(single, 1.5, 2.5)).toBeNull();
    expect(stepCutPoint(single, 0, 3.5, 'start', 1)).toBeNull();
    expect(stepCutPoint(single, 0, 3.5, 'end', -1)).toBeNull();
  });

  it('keeps all cut-point marks when they fit within spacing limits', () => {
    const points = buildCutPoints(keyframes, duration);
    expect(selectVisibleCutPointMarks(points, duration, 60)).toEqual({
      marks: points.map(p => p.time),
      isThinned: false,
    });
  });

  it('thins dense cut points to well-spaced real keyframe timestamps while preserving endpoints', () => {
    const denseKeyframes = Array.from({ length: 200 }, (_, i) => ({ time: i * 0.2, packetIndex: i * 5 }));
    const points = buildCutPoints(denseKeyframes, 40);
    const { marks, isThinned } = selectVisibleCutPointMarks(points, 40, 60);
    const pointTimes = new Set(points.map(p => p.time));

    expect(isThinned).toBe(true);
    expect(marks.length).toBeGreaterThanOrEqual(40);
    expect(marks.length).toBeLessThanOrEqual(61);
    expect(marks[0]).toBe(0);
    expect(marks[marks.length - 1]).toBe(40);
    for (const mark of marks) expect(pointTimes.has(mark)).toBe(true);
    for (let i = 1; i < marks.length; i++) {
      expect(marks[i] - marks[i - 1]).toBeGreaterThanOrEqual(40 / 60 - 1e-9);
    }
  });

  it('returns empty marks for invalid duration, empty points, or maxMarks < 2', () => {
    const points = buildCutPoints(keyframes, duration);
    expect(selectVisibleCutPointMarks([], duration, 60)).toEqual({ marks: [], isThinned: false });
    expect(selectVisibleCutPointMarks(points, 0, 60)).toEqual({ marks: [], isThinned: true });
    expect(selectVisibleCutPointMarks(points, duration, 1)).toEqual({ marks: [], isThinned: true });
  });
});
