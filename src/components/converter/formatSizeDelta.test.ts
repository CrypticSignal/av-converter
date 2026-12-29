import { describe, expect, it } from 'vitest';
import { formatSizeDelta } from './formatSizeDelta';

describe('formatSizeDelta', () => {
  it('returns null when input size is zero or negative', () => {
    expect(formatSizeDelta(0, 100)).toBeNull();
    expect(formatSizeDelta(-10, 100)).toBeNull();
  });

  it('formats reductions, increases, and unchanged sizes', () => {
    expect(formatSizeDelta(1000, 240)?.label).toBe('-76%');
    expect(formatSizeDelta(1000, 1120)?.label).toBe('+12%');
    expect(formatSizeDelta(1000, 1000)?.label).toBe('0%');
  });
});
