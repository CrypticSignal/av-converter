/**
 * Human vs. bot request checks and minimal platform/browser parsing.
 * Raw User-Agent strings are only inspected here and never stored.
 */

/**
 * Known crawlers, AI scrapers/fetchers, link previewers, uptime monitors, security scanners,
 * headless browsers and HTTP client libraries.
 */
export const BOT_USER_AGENT = new RegExp(
    [
        // Search, SEO & archive crawlers
        'bot\\b', 'crawl', 'spider', 'slurp', 'archiver', 'mediapartners', 'adsbot',
        'bingpreview', 'yandex', 'baiduspider', 'duckduckbot', 'sogou', 'exabot',
        'semrush', 'ahrefs', 'mj12bot', 'dotbot', 'petalbot', 'bytespider', 'applebot',
        'rogerbot', 'screaming frog', 'siteaudit', 'barkrowler', 'dataforseo',
        // AI crawlers & fetchers
        'gptbot', 'oai-searchbot', 'chatgpt-user', 'claudebot', 'claude-web',
        'anthropic-ai', 'perplexity', 'cohere-ai', 'meta-externalagent',
        'meta-externalfetcher', 'diffbot', 'omgili', 'ccbot', 'amazonbot', 'youbot',
        'deepseek', 'mistralai', 'timpibot',
        // Social & messaging link previewers
        'facebookexternalhit', 'facebot', 'twitterbot', 'linkedinbot', 'whatsapp',
        'slackbot', 'slack-imgproxy', 'discordbot', 'telegrambot', 'skypeuripreview',
        'pinterest', 'snapchat', 'embedly', 'quora link preview', 'vkshare',
        'w3c_validator', 'outbrain', 'redditbot', 'mastodon', 'bluesky', 'iframely',
        'bitlybot', 'kakaotalk', 'viber',
        // Headless browsers, automation & performance tools
        'headless', 'phantomjs', 'selenium', 'webdriver', 'puppeteer', 'playwright',
        'cypress', 'nightmare', 'lighthouse', 'pagespeed', 'gtmetrix', 'webpagetest',
        'prerender', 'rendertron', 'electron\\/',
        // HTTP clients, scripts, monitors & security scanners
        'curl\\/', 'wget\\/', 'python', 'urllib', 'aiohttp', 'httpx', 'scrapy',
        'java\\/', 'apache-httpclient', 'okhttp', 'go-http', 'axios', 'node-fetch',
        'undici', 'got\\/', 'superagent', 'libwww', 'lwp-trivial', 'ruby', 'php\\/',
        'perl\\/', 'cfnetwork', 'dalvik', 'deno\\/', 'bun\\/',
        'uptime', 'pingdom', 'statuscake', 'datadog', 'newrelic', 'checkly',
        'site24x7', 'hetrixtools', 'betterstack', 'freshping', 'monitis',
        'censys', 'shodan', 'zgrab', 'nuclei', 'nmap', 'masscan', 'sqlmap', 'nikto',
        'gobuster', 'feroxbuster', 'ffuf', 'acunetix', 'qualys', 'nessus', 'netcraft',
        'internetmeasurement', 'expanse', 'palo alto', 'scrape', 'fetch', 'preview',
    ].join('|'),
    'i',
);

/**
 * The visitor's operating system, from their user agent. Order matters: iPhone and Android user
 * agents also mention macOS and Linux. Modern iPads report a macOS UA with touch support.
 */
const PLATFORMS: [RegExp, string][] = [
    [/iPad/, 'iPadOS'],
    [/iPhone|iPod/, 'iOS'],
    [/Android/, 'Android'],
    [/CrOS/, 'ChromeOS'],
    [/Windows/, 'Windows'],
    [/Mac OS X|Macintosh/, 'macOS'],
    [/Linux|X11/, 'Linux'],
];

export const platformOf = (userAgent: string, isTouch = false): string => {
    const detected = PLATFORMS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'Unknown Platform';
    if (detected === 'macOS' && isTouch) return 'iPadOS';
    return detected;
};

/**
 * The visitor's browser, from their user agent. Order matters: Edge, Opera, Vivaldi and Samsung
 * Internet also say Chrome, and Chrome also says Safari.
 */
const BROWSERS: [RegExp, string][] = [
    [/Edg(e|A|iOS)?\//, 'Edge'],
    [/OPR\/|Opera/, 'Opera'],
    [/SamsungBrowser/, 'Samsung Internet'],
    [/Vivaldi/, 'Vivaldi'],
    [/YaBrowser/, 'Yandex'],
    [/DuckDuckGo/, 'DuckDuckGo'],
    [/Firefox|FxiOS/, 'Firefox'],
    [/Chrome|CriOS/, 'Chrome'],
    [/Safari/, 'Safari'],
];

export const browserOf = (userAgent: string): string =>
    BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'Unknown Browser';

/** Keep a browser-supplied string only if non-empty, trimmed and bounded. */
export const shortString = (value: unknown, fallback: string, maxLength = 100): string =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : fallback;

export interface RequestHeadersLike {
    'user-agent'?: string | string[];
    origin?: string | string[];
    host?: string | string[];
    'x-forwarded-host'?: string | string[];
    'sec-fetch-site'?: string | string[];
    'sec-fetch-mode'?: string | string[];
    'accept-language'?: string | string[];
}

const firstHeader = (value: string | string[] | undefined): string =>
    Array.isArray(value) ? (value[0] ?? '') : (value ?? '');

export interface HumanCheckResult {
    ok: boolean;
    reason?: string;
    platform: string;
    browser: string;
}

/**
 * Server-side check that a visit/heartbeat request came from a real browser on this site rather
 * than a crawler, headless client or direct script call.
 */
export const checkHumanRequest = (
    headers: RequestHeadersLike,
    isTouch = false,
): HumanCheckResult => {
    const userAgent = firstHeader(headers['user-agent']).trim();
    if (!userAgent || BOT_USER_AGENT.test(userAgent)) {
        return { ok: false, reason: 'bot-ua', platform: 'Unknown Platform', browser: 'Unknown Browser' };
    }

    // Modern browsers always send Origin on POST requests. Require it to match our Host so
    // headerless scripts or cross-origin callers are dropped.
    const origin = firstHeader(headers.origin).trim();
    const expectedHost = (firstHeader(headers['x-forwarded-host']) || firstHeader(headers.host)).trim().toLowerCase();
    if (!origin || !expectedHost) {
        return { ok: false, reason: 'missing-origin', platform: 'Unknown Platform', browser: 'Unknown Browser' };
    }
    try {
        const originHost = new URL(origin).host.toLowerCase();
        if (originHost !== expectedHost) {
            return { ok: false, reason: 'origin-mismatch', platform: 'Unknown Platform', browser: 'Unknown Browser' };
        }
    } catch {
        return { ok: false, reason: 'invalid-origin', platform: 'Unknown Platform', browser: 'Unknown Browser' };
    }

    // When browsers send Fetch Metadata headers, enforce same-origin fetch semantics.
    const secFetchSite = firstHeader(headers['sec-fetch-site']).trim().toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin') {
        return { ok: false, reason: 'sec-fetch-site', platform: 'Unknown Platform', browser: 'Unknown Browser' };
    }
    const secFetchMode = firstHeader(headers['sec-fetch-mode']).trim().toLowerCase();
    if (secFetchMode && secFetchMode !== 'cors' && secFetchMode !== 'same-origin') {
        return { ok: false, reason: 'sec-fetch-mode', platform: 'Unknown Platform', browser: 'Unknown Browser' };
    }

    // Every real browser sends Accept-Language; most scripts and scanners omit it.
    if (!firstHeader(headers['accept-language']).trim()) {
        return { ok: false, reason: 'missing-accept-language', platform: 'Unknown Platform', browser: 'Unknown Browser' };
    }

    const platform = platformOf(userAgent, isTouch);
    const browser = browserOf(userAgent);
    if (platform === 'Unknown Platform' || browser === 'Unknown Browser') {
        return { ok: false, reason: 'unrecognized-client', platform, browser };
    }

    return { ok: true, platform, browser };
};
