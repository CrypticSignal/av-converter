import { describe, expect, it } from 'vitest';
import { applyCropDrag, MIN_CROP_SIZE, type CropHandle } from './CropOverlay';

describe('applyCropDrag', () => {
  const origin = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };

  it('clamps move operations within [0, 1]', () => {
    expect(applyCropDrag(origin, 'move', -0.5, -0.5, null, 1)).toEqual({ x: 0, y: 0, w: 0.5, h: 0.5 });
    expect(applyCropDrag(origin, 'move', 0.9, 0.9, null, 1)).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  });

  it('keeps the opposite corner anchored and respects locked aspect ratio when hitting frame edges', () => {
    const containerRatio = 16 / 9;
    const aspectRatio = 1; // square in pixels -> targetNormRatio = 9 / 16
    const targetNormRatio = aspectRatio / containerRatio;
    const squareOrigin = { x: 0.25, y: 0.2, w: 0.4 * targetNormRatio, h: 0.4 };

    const cases: { handle: CropHandle; dx: number; dy: number }[] = [
      { handle: 'nw', dx: -1, dy: -1 },
      { handle: 'ne', dx: 1, dy: -1 },
      { handle: 'sw', dx: -1, dy: 1 },
      { handle: 'se', dx: 1, dy: 1 },
    ];

    for (const { handle, dx, dy } of cases) {
      const next = applyCropDrag(squareOrigin, handle, dx, dy, aspectRatio, containerRatio);
      expect(next.x).toBeGreaterThanOrEqual(-1e-9);
      expect(next.y).toBeGreaterThanOrEqual(-1e-9);
      expect(next.x + next.w).toBeLessThanOrEqual(1 + 1e-9);
      expect(next.y + next.h).toBeLessThanOrEqual(1 + 1e-9);
      expect(next.w / next.h).toBeCloseTo(targetNormRatio, 6);

      if (handle.includes('w')) expect(next.x + next.w).toBeCloseTo(squareOrigin.x + squareOrigin.w, 6);
      else expect(next.x).toBeCloseTo(squareOrigin.x, 6);

      if (handle.includes('n')) expect(next.y + next.h).toBeCloseTo(squareOrigin.y + squareOrigin.h, 6);
      else expect(next.y).toBeCloseTo(squareOrigin.y, 6);
    }
  });

  it('preserves locked aspect ratio and bounds when shrinking past MIN_CROP_SIZE', () => {
    const containerRatio = 16 / 9;
    const aspectRatio = 4 / 3;
    const targetNormRatio = aspectRatio / containerRatio;
    const start = { x: 0.2, y: 0.2, w: 0.4 * targetNormRatio, h: 0.4 };

    const shrunk = applyCropDrag(start, 'nw', 1, 1, aspectRatio, containerRatio);
    expect(shrunk.w).toBeGreaterThanOrEqual(MIN_CROP_SIZE - 1e-9);
    expect(shrunk.h).toBeGreaterThanOrEqual(MIN_CROP_SIZE - 1e-9);
    expect(shrunk.w / shrunk.h).toBeCloseTo(targetNormRatio, 6);
    expect(shrunk.x + shrunk.w).toBeCloseTo(start.x + start.w, 6);
    expect(shrunk.y + shrunk.h).toBeCloseTo(start.y + start.h, 6);
  });
});
