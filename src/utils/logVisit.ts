/** The parts of the User-Agent Client Hints API used here. Only Chromium browsers have it. */
interface UserAgentData {
  brands?: Array<{ brand: string; version: string }>;
  getHighEntropyValues(hints: string[]): Promise<{ model?: string }>;
}

interface AutomationWindow extends Window {
  _phantom?: unknown;
  __nightmare?: unknown;
  callPhantom?: unknown;
  domAutomation?: unknown;
  domAutomationController?: unknown;
}

/**
 * User agents of crawlers, AI fetchers, page-speed tools, HTTP clients and headless browsers.
 * The logging service enforces a fuller server-side check as well.
 */
const BOT_USER_AGENT =
  /bot\b|crawl|spider|slurp|headless|lighthouse|pagespeed|prerender|preview|scrape|fetch|curl\/|wget\/|python|java\/|go-http|axios|node-fetch|phantomjs|selenium|webdriver|puppeteer|playwright|cypress|facebookexternalhit|embedly|bingpreview|whatsapp|slackbot|discordbot|telegrambot|gptbot|claudebot|anthropic-ai|perplexity|bytespider|applebot/i;

const SESSION_LOGGED_KEY = 'av_visit_logged';
const HEARTBEAT_INTERVAL_MS = 25_000;
const INTERACTION_EVENTS = ['pointerdown', 'pointermove', 'touchstart', 'keydown', 'scroll'] as const;
const TRACKABLE_ROUTES = new Set(['/', '/download']);

/** Only real app pages are tracked; 404/scanner paths like /wp-login.php are ignored. */
export function isTrackableRoute(pathname: string): boolean {
  return TRACKABLE_ROUTES.has(pathname);
}

/**
 * Client-side screening for automated or headless browsers.
 * Checked both at startup and again once the page is visible.
 */
export function isLikelyAutomatedBrowser(
  nav: Navigator = navigator,
  win: Window = window,
  doc: Document = document,
): boolean {
  if (nav.webdriver) return true;
  if (!nav.userAgent || BOT_USER_AGENT.test(nav.userAgent)) return true;

  const uaData = (nav as Navigator & { userAgentData?: UserAgentData }).userAgentData;
  if (uaData?.brands?.some((b) => /headless/i.test(b.brand))) return true;

  if (Array.isArray(nav.languages) && nav.languages.length === 0) return true;

  const autoWin = win as AutomationWindow;
  if (
    autoWin._phantom ||
    autoWin.__nightmare ||
    autoWin.callPhantom ||
    autoWin.domAutomation ||
    autoWin.domAutomationController
  ) {
    return true;
  }

  // Headless Chromium often reports 0x0 outer dimensions even when visible.
  if (doc.visibilityState === 'visible' && win.outerWidth === 0 && win.outerHeight === 0) {
    return true;
  }

  return false;
}

const createPresenceId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
};

const hasLoggedSession = (): boolean => {
  try {
    return sessionStorage.getItem(SESSION_LOGGED_KEY) === '1';
  } catch {
    return false;
  }
};

const markSessionLogged = (): void => {
  try {
    sessionStorage.setItem(SESSION_LOGGED_KEY, '1');
  } catch {
    // Ignore restricted storage modes (e.g. strict private browsing).
  }
};

const getDeviceModel = async (): Promise<string> => {
  const userAgentData = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData;
  if (!userAgentData) return 'Unknown Device';
  try {
    const { model } = await userAgentData.getHighEntropyValues(['model']);
    return model || 'Unknown Device';
  } catch {
    return 'Unknown Device';
  }
};

const postJson = (url: string, body: Record<string, unknown>, keepalive = false): void => {
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive,
  }).catch(() => {
    // Never interrupt the user experience if logging is unavailable.
  });
};

/** Reports a completed conversion's FFmpeg command and device model to the logging service. */
export async function logConversion(ffmpegCommand: string): Promise<void> {
  if (!ffmpegCommand.trim() || isLikelyAutomatedBrowser()) return;
  const touch = (navigator.maxTouchPoints ?? 0) > 1;
  const deviceModel = await getDeviceModel();
  postJson('/logging/conversion', { ffmpegCommand, deviceModel, touch }, true);
}

/**
 * Waits until the page is visible and receives a real trusted human interaction, then:
 * 1. Records one visit per tab session (using tab-scoped sessionStorage, zero cookies) so
 *    page reloads and in-app route switches don't double-count the same person.
 * 2. Maintains a lightweight visibility-aware presence heartbeat every 25s while the tab is
 *    visible, sending `/logging/leave` immediately when the tab is hidden or closed so the
 *    /visits dashboard's "Humans online" count stays accurate.
 *
 * Returns a cleanup function suitable for a React useEffect.
 */
export function startHumanVisitTracking(): () => void {
  if (isLikelyAutomatedBrowser()) return () => {};

  // Ephemeral per-page-load ID kept only in memory (never saved to cookies or SQLite).
  const presenceId = createPresenceId();
  // Sent to the server so iPadOS desktop-mode Safari (Macintosh UA + multi-touch) logs as iPadOS.
  const touch = (navigator.maxTouchPoints ?? 0) > 1;
  let verified = false;
  let disposed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let presenceActive = false;

  const stopHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const sendLeave = () => {
    if (!presenceActive) return;
    presenceActive = false;
    stopHeartbeat();
    // keepalive lets the browser finish the request even while closing the tab.
    postJson('/logging/leave', { presenceId }, true);
  };

  const startHeartbeat = () => {
    if (disposed || document.visibilityState !== 'visible') return;
    presenceActive = true;
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        postJson('/logging/heartbeat', { presenceId, touch });
      }
    }, HEARTBEAT_INTERVAL_MS);
  };

  const onVisibilityChange = () => {
    if (!verified || disposed) return;
    if (document.visibilityState === 'hidden') {
      // Switching tabs or minimizing/exiting the browser app removes the tab from "online".
      sendLeave();
    } else if (document.visibilityState === 'visible') {
      // Returning to the tab re-adds it to "online" without logging a duplicate visit.
      postJson('/logging/heartbeat', { presenceId, touch });
      startHeartbeat();
    }
  };

  const onPageHide = () => {
    if (!verified) return;
    sendLeave();
  };

  const removeInteractionListeners = () => {
    for (const eventName of INTERACTION_EVENTS) {
      window.removeEventListener(eventName, onHumanInteraction, true);
    }
  };

  const onHumanInteraction = (event: Event) => {
    if (verified || disposed) return;
    // Ignore script-dispatched synthetic events (isTrusted === false) and prerendered/hidden tabs.
    if (!event.isTrusted || document.visibilityState !== 'visible') return;
    if (isLikelyAutomatedBrowser()) {
      removeInteractionListeners();
      return;
    }

    verified = true;
    removeInteractionListeners();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);

    if (hasLoggedSession()) {
      // Tab already logged its visit before a reload; only resume live online presence.
      postJson('/logging/heartbeat', { presenceId, touch });
      startHeartbeat();
      return;
    }

    markSessionLogged();
    startHeartbeat();
    void getDeviceModel().then((deviceModel) => {
      if (disposed) return;
      postJson('/logging/visit', { deviceModel, presenceId, touch }, true);
    });
  };

  for (const eventName of INTERACTION_EVENTS) {
    window.addEventListener(eventName, onHumanInteraction, { capture: true, passive: true });
  }

  return () => {
    disposed = true;
    removeInteractionListeners();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    sendLeave();
  };
}
