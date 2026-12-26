/** The parts of the User-Agent Client Hints API used for device detection. */
interface NavigatorUserAgentData {
  mobile?: boolean;
}

const MOBILE_USER_AGENT = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;

/**
 * Best-effort detection of mobile/tablet browsers so defaults can favour faster encoding on
 * phones and tablets while using higher-efficiency presets on desktop.
 */
export const isMobileDevice = (): boolean => {
  if (typeof navigator === 'undefined') return false;

  const userAgentData = (navigator as Navigator & { userAgentData?: NavigatorUserAgentData }).userAgentData;
  if (typeof userAgentData?.mobile === 'boolean') return userAgentData.mobile;

  const ua = navigator.userAgent ?? '';
  if (MOBILE_USER_AGENT.test(ua)) return true;

  // iPadOS 13+ reports a macOS desktop user agent by default, but exposes multi-touch points.
  if ((navigator.platform === 'MacIntel' || ua.includes('Macintosh')) && (navigator.maxTouchPoints ?? 0) > 1) {
    return true;
  }

  return typeof globalThis.matchMedia === 'function'
    && globalThis.matchMedia('(pointer: coarse) and (hover: none)').matches;
};
