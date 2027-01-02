import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { parseCookies, VisitsAuth } from './auth.js';
import { browserOf, checkHumanRequest, platformOf } from './botDetection.js';
import { VisitStore } from './db.js';
import { PresenceTracker } from './presence.js';

const CHROME_MAC_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HUMAN_HEADERS = {
    'user-agent': CHROME_MAC_UA,
    origin: 'https://av-converter.com',
    host: 'av-converter.com',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'accept-language': 'en-GB,en;q=0.9',
};

describe('botDetection', () => {
    it('accepts a genuine same-origin browser request', () => {
        const result = checkHumanRequest(HUMAN_HEADERS);
        assert.equal(result.ok, true);
        assert.equal(result.platform, 'macOS');
        assert.equal(result.browser, 'Chrome');
    });

    it('detects iPadOS when Macintosh UA reports touch support', () => {
        const safariUa =
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
        assert.equal(platformOf(safariUa, true), 'iPadOS');
        assert.equal(platformOf(safariUa, false), 'macOS');
        assert.equal(browserOf(safariUa), 'Safari');
    });

    it('rejects search, AI, social previewer, headless and HTTP client user agents', () => {
        const botUas = [
            'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
            'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2',
            'ClaudeBot/1.0; +claudebot@anthropic.com',
            'PerplexityBot/1.0',
            'WhatsApp/2.23.20.0',
            'Slackbot-LinkExpanding 1.0',
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0.0.0 Safari/537.36',
            'curl/8.7.1',
            'python-requests/2.32.3',
            'Mozilla/5.0 (compatible; Bytespider)',
        ];
        for (const ua of botUas) {
            const res = checkHumanRequest({ ...HUMAN_HEADERS, 'user-agent': ua });
            assert.equal(res.ok, false, `Expected bot UA to be rejected: ${ua}`);
            assert.equal(res.reason, 'bot-ua');
        }
    });

    it('rejects missing Origin, mismatched Origin, cross-site Sec-Fetch, or missing Accept-Language', () => {
        assert.equal(checkHumanRequest({ ...HUMAN_HEADERS, origin: undefined }).ok, false);
        assert.equal(checkHumanRequest({ ...HUMAN_HEADERS, origin: 'https://evil.example' }).ok, false);
        assert.equal(checkHumanRequest({ ...HUMAN_HEADERS, 'sec-fetch-site': 'cross-site' }).ok, false);
        assert.equal(checkHumanRequest({ ...HUMAN_HEADERS, 'sec-fetch-mode': 'navigate' }).ok, false);
        assert.equal(checkHumanRequest({ ...HUMAN_HEADERS, 'accept-language': '' }).ok, false);
    });

    it('rejects unrecognized browsers or platforms', () => {
        const res = checkHumanRequest({ ...HUMAN_HEADERS, 'user-agent': 'CustomWidget/1.0' });
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'unrecognized-client');
    });
});

describe('PresenceTracker', () => {
    it('tracks live active humans, deduplicates heartbeats, handles leave and expires stale sessions', () => {
        const tracker = new PresenceTracker(45_000, 100);
        const t0 = 1_000_000;

        assert.equal(tracker.count(t0), 0);
        assert.equal(tracker.touch('tab-alpha-1234', t0), true);
        assert.equal(tracker.count(t0), 1);

        // Renewing the same tab keeps count at 1.
        assert.equal(tracker.touch('tab-alpha-1234', t0 + 20_000), false);
        assert.equal(tracker.count(t0 + 20_000), 1);

        // Second human arrives.
        assert.equal(tracker.touch('tab-beta-5678', t0 + 25_000), true);
        assert.equal(tracker.count(t0 + 25_000), 2);

        // First human leaves explicitly.
        assert.equal(tracker.leave('tab-alpha-1234', t0 + 30_000), true);
        assert.equal(tracker.count(t0 + 30_000), 1);

        // Second human expires after TTL (25_000 + 45_000 = 70_000).
        assert.equal(tracker.prune(t0 + 70_000), true);
        assert.equal(tracker.count(t0 + 70_000), 0);
    });

    it('ignores malformed presence IDs', () => {
        const tracker = new PresenceTracker();
        assert.equal(tracker.touch('short'), false);
        assert.equal(tracker.touch('bad id with spaces'), false);
        assert.equal(tracker.count(), 0);
    });
});

describe('VisitsAuth', () => {
    it('verifies scrypt passwords, non-expiring signed tokens, and secret-rotation revocation', () => {
        const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
        const derived = scryptSync('secret-pass', salt, 32, { N: 16384, r: 8, p: 1 });
        const hash = `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
        const auth = new VisitsAuth({ passwordHash: hash, sessionSecret: 'a'.repeat(64) });

        assert.equal(auth.isConfigured(), true);
        assert.equal(auth.verifyPassword('secret-pass'), true);
        assert.equal(auth.verifyPassword('wrong-pass'), false);

        const token = auth.createSessionToken();
        assert.equal(auth.verifySessionToken(token), true);
        assert.equal(auth.verifySessionToken(`${token}0`), false);

        // Rotating VISITS_SESSION_SECRET (via set_password.py --visits) revokes older sessions.
        const rotated = new VisitsAuth({ passwordHash: hash, sessionSecret: 'b'.repeat(64) });
        assert.equal(rotated.verifySessionToken(token), false);
    });

    it('parses Cookie headers cleanly', () => {
        const parsed = parseCookies('foo=bar; visits_session=123.abc; theme=dark');
        assert.equal(parsed.visits_session, '123.abc');
        assert.equal(parsed.theme, 'dark');
    });
});

describe('VisitStore (SQLite)', () => {
    it('stores minimal visit records, aggregates summaries, filters, and paginates', () => {
        const store = new VisitStore(':memory:');
        const now = new Date('2027-01-02T20:00:00Z');

        const v1 = store.recordVisit({
            country: 'United Kingdom',
            city: 'London',
            platform: 'macOS',
            browser: 'Chrome',
            deviceModel: 'Unknown Device',
            timestamp: new Date('2027-01-02T19:15:00Z'),
        });
        store.recordVisit({
            country: 'United Kingdom',
            city: 'Manchester',
            platform: 'iOS',
            browser: 'Safari',
            deviceModel: 'Unknown Device',
            timestamp: new Date('2027-01-02T18:10:00Z'),
        });
        store.recordVisit({
            country: 'Germany',
            city: 'Berlin',
            platform: 'Android',
            browser: 'Chrome',
            deviceModel: 'Pixel 9',
            timestamp: new Date('2026-12-30T10:00:00Z'),
        });

        assert.equal(v1.timestamp, '2027-01-02T19:15:00Z');

        const summary7d = store.getSummary('7d', {}, now);
        assert.equal(summary7d.totalVisits, 3);
        assert.equal(summary7d.todayVisits, 2);
        assert.equal(summary7d.bucketUnit, 'day');
        assert.equal(summary7d.series.length, 7);
        assert.equal(summary7d.breakdowns.countries[0].label, 'United Kingdom');
        assert.equal(summary7d.breakdowns.countries[0].count, 2);
        assert.equal(summary7d.lastVisit?.city, 'London');

        const summary24h = store.getSummary('24h', {}, now);
        assert.equal(summary24h.totalVisits, 2);
        assert.equal(summary24h.bucketUnit, 'hour');
        assert.equal(summary24h.series.length, 24);

        const filtered = store.listVisits('7d', { country: 'Germany' }, 1, 10, now);
        assert.equal(filtered.total, 1);
        assert.equal(filtered.visits[0].deviceModel, 'Pixel 9');

        const paged = store.listVisits('7d', {}, 2, 2, now);
        assert.equal(paged.total, 3);
        assert.equal(paged.visits.length, 1);
        assert.equal(paged.visits[0].city, 'Berlin');

        store.close();
    });

    it('stores completed conversions in a separate table with ffmpeg_command and supports filtering', () => {
        const store = new VisitStore(':memory:');
        const now = new Date('2027-01-02T20:00:00Z');

        const c1 = store.recordConversion({
            ffmpegCommand: 'ffmpeg -i input.mp4 -c:v libx264 -crf 23 output.mp4',
            country: 'United Kingdom',
            city: 'London',
            platform: 'macOS',
            browser: 'Chrome',
            deviceModel: 'Unknown Device',
            timestamp: new Date('2027-01-02T19:30:00Z'),
        });
        store.recordConversion({
            ffmpegCommand: 'ffmpeg -i input.wav -c:a libmp3lame -b:a 320k output.mp3',
            country: 'Germany',
            city: 'Berlin',
            platform: 'Windows',
            browser: 'Firefox',
            deviceModel: 'Unknown Device',
            timestamp: new Date('2026-12-30T12:00:00Z'),
        });

        assert.equal(c1.ffmpegCommand, 'ffmpeg -i input.mp4 -c:v libx264 -crf 23 output.mp4');

        const summary = store.getSummary('7d', {}, now);
        assert.equal(summary.totalVisits, 0);
        assert.equal(summary.totalConversions, 2);
        assert.equal(summary.todayConversions, 1);

        const all = store.listConversions('7d', {}, 1, 10, now);
        assert.equal(all.total, 2);
        assert.equal(all.conversions[0].city, 'London');

        const filtered = store.listConversions('7d', { browser: 'Firefox' }, 1, 10, now);
        assert.equal(filtered.total, 1);
        assert.equal(filtered.conversions[0].ffmpegCommand, 'ffmpeg -i input.wav -c:a libmp3lame -b:a 320k output.mp3');

        store.close();
    });
});
