import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLikelyAutomatedBrowser, isTrackableRoute, logConversion, startHumanVisitTracking } from './logVisit';

const REAL_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

type ListenerMap = Record<string, Set<(event: Event) => void>>;

const createMockBrowserEnv = (overrides?: {
  userAgent?: string;
  webdriver?: boolean;
  visibilityState?: DocumentVisibilityState;
  outerWidth?: number;
  outerHeight?: number;
  languages?: string[];
  deviceModel?: string;
  sessionLogged?: boolean;
}) => {
  const windowListeners: ListenerMap = {};
  const documentListeners: ListenerMap = {};
  const storage = new Map<string, string>();
  if (overrides?.sessionLogged) storage.set('av_visit_logged', '1');

  const doc = {
    visibilityState: overrides?.visibilityState ?? 'visible',
    addEventListener: (type: string, fn: (event: Event) => void) => {
      (documentListeners[type] ??= new Set()).add(fn);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      documentListeners[type]?.delete(fn);
    },
  };

  const win = {
    outerWidth: overrides?.outerWidth ?? 1440,
    outerHeight: overrides?.outerHeight ?? 900,
    addEventListener: (type: string, fn: (event: Event) => void) => {
      (windowListeners[type] ??= new Set()).add(fn);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      windowListeners[type]?.delete(fn);
    },
  };

  const nav = {
    webdriver: overrides?.webdriver ?? false,
    userAgent: overrides?.userAgent ?? REAL_CHROME_UA,
    languages: overrides?.languages ?? ['en-GB', 'en'],
    maxTouchPoints: 0,
    userAgentData: overrides?.deviceModel
      ? {
          brands: [{ brand: 'Google Chrome', version: '131' }],
          getHighEntropyValues: vi.fn().mockResolvedValue({ model: overrides.deviceModel }),
        }
      : undefined,
  };

  const fetchMock = vi.fn().mockResolvedValue({ ok: true });

  vi.stubGlobal('navigator', nav);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  });

  const dispatchWindow = (type: string, isTrusted = true) => {
    for (const fn of [...(windowListeners[type] ?? [])]) {
      fn({ type, isTrusted } as Event);
    }
  };

  const setVisibility = (state: DocumentVisibilityState) => {
    doc.visibilityState = state;
    for (const fn of [...(documentListeners.visibilitychange ?? [])]) {
      fn({ type: 'visibilitychange', isTrusted: true } as Event);
    }
  };

  return { fetchMock, dispatchWindow, setVisibility, storage };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('isTrackableRoute', () => {
  it('allows real app routes and rejects unknown 404 probe paths', () => {
    expect(isTrackableRoute('/')).toBe(true);
    expect(isTrackableRoute('/download')).toBe(true);
    expect(isTrackableRoute('/wp-login.php')).toBe(false);
    expect(isTrackableRoute('/.env')).toBe(false);
  });
});

describe('isLikelyAutomatedBrowser', () => {
  it('returns false for a normal visible desktop browser', () => {
    createMockBrowserEnv();
    expect(isLikelyAutomatedBrowser()).toBe(false);
  });

  it('flags webdriver, bot user agents, empty languages and 0x0 visible windows', () => {
    createMockBrowserEnv({ webdriver: true });
    expect(isLikelyAutomatedBrowser()).toBe(true);

    createMockBrowserEnv({ userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    expect(isLikelyAutomatedBrowser()).toBe(true);

    createMockBrowserEnv({ languages: [] });
    expect(isLikelyAutomatedBrowser()).toBe(true);

    createMockBrowserEnv({ outerWidth: 0, outerHeight: 0, visibilityState: 'visible' });
    expect(isLikelyAutomatedBrowser()).toBe(true);
  });
});

describe('startHumanVisitTracking', () => {
  it('waits for visible trusted human interaction, logs once, heartbeats, and sends leave on hide', async () => {
    vi.useFakeTimers();
    const { fetchMock, dispatchWindow, setVisibility } = createMockBrowserEnv({ deviceModel: 'Pixel 9' });

    const cleanup = startHumanVisitTracking();

    // Nothing sent on mount or untrusted script events.
    expect(fetchMock).not.toHaveBeenCalled();
    dispatchWindow('pointermove', false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Real trusted human interaction logs the visit.
    dispatchWindow('pointerdown', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/logging/visit',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
      }),
    );
    const visitBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(visitBody.deviceModel).toBe('Pixel 9');
    expect(typeof visitBody.presenceId).toBe('string');

    // Heartbeat fires after 25s while visible.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/logging/heartbeat');

    // Hiding the tab sends leave immediately and pauses heartbeats.
    setVisibility('hidden');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe('/logging/leave');

    await vi.advanceTimersByTimeAsync(50_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Returning to the tab sends an immediate heartbeat.
    setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3][0]).toBe('/logging/heartbeat');

    cleanup();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[4][0]).toBe('/logging/leave');
  });

  it('sends only presence heartbeat when visit was already logged in the same tab session', () => {
    const { fetchMock, dispatchWindow } = createMockBrowserEnv({ sessionLogged: true });
    const cleanup = startHumanVisitTracking();

    dispatchWindow('keydown', true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/logging/heartbeat');

    cleanup();
  });
});

describe('logConversion', () => {
  it('posts completed FFmpeg commands with deviceModel for real browsers and skips automated ones', async () => {
    const { fetchMock } = createMockBrowserEnv({ deviceModel: 'Pixel 9' });
    await logConversion('ffmpeg -i input.mp4 -c:v libx264 output.mp4');
    expect(fetchMock).toHaveBeenCalledWith(
      '/logging/conversion',
      expect.objectContaining({ method: 'POST', keepalive: true }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.ffmpegCommand).toBe('ffmpeg -i input.mp4 -c:v libx264 output.mp4');
    expect(body.deviceModel).toBe('Pixel 9');

    const botEnv = createMockBrowserEnv({ webdriver: true });
    await logConversion('ffmpeg -i input.mp4 output.mp4');
    expect(botEnv.fetchMock).not.toHaveBeenCalled();
  });
});
