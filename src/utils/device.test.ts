import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMobileDevice } from './device';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isMobileDevice', () => {
  it('returns false on desktop user agents', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      maxTouchPoints: 0,
    });
    expect(isMobileDevice()).toBe(false);
  });

  it('respects navigator.userAgentData.mobile when available', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131.0',
      userAgentData: { mobile: true },
    });
    expect(isMobileDevice()).toBe(true);

    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131.0',
      userAgentData: { mobile: false },
    });
    expect(isMobileDevice()).toBe(false);
  });

  it('detects mobile user agents (iPhone, Android, iPad)', () => {
    for (const userAgent of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    ]) {
      vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5 });
      expect(isMobileDevice()).toBe(true);
    }
  });

  it('detects iPadOS desktop-mode Safari via Macintosh/MacIntel + multi-touch', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    });
    expect(isMobileDevice()).toBe(true);
  });

  it('falls back to coarse-pointer / hover-none media query', () => {
    vi.stubGlobal('navigator', { userAgent: 'CustomBrowser/1.0', maxTouchPoints: 0 });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse) and (hover: none)',
    }));
    expect(isMobileDevice()).toBe(true);
  });
});
