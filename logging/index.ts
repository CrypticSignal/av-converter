/**
 * HTTP service for verified human visit/conversion logging, live online presence tracking,
 * and the password-protected /visits dashboard.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { parseCookies, SESSION_COOKIE_NAME, VisitsAuth } from './auth.js';
import { checkHumanRequest, type HumanCheckResult, shortString } from './botDetection.js';
import { parseTimeRange, type TimeRange, type VisitFilters, VisitStore } from './db.js';
import { locate, startGeo } from './geo.js';
import { isValidPresenceId, PresenceTracker } from './presence.js';

const PORT = Number(process.env.PORT) || 3000;

/** Strict Content Security Policy for /visits: no inline scripts/styles, no framing, self-only assets. */
const DASHBOARD_CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

export interface AppDependencies {
    store: VisitStore;
    presence: PresenceTracker;
    auth: VisitsAuth;
    locateIp?: (ip: string | undefined) => { city: string; country: string };
    publicDir?: string;
}

/** Locate logging/public/ whether running from source (logging/) or compiled output (logging/dist/). */
const resolvePublicDir = (): string => {
    const sameDir = join(import.meta.dirname, 'public');
    return existsSync(sameDir) ? sameDir : join(import.meta.dirname, '..', 'public');
};

const queryString = (value: unknown, maxLength = 100): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLength) : undefined;
};

const parseFilters = (query: Request['query']): VisitFilters => ({
    country: queryString(query.country),
    city: queryString(query.city),
    platform: queryString(query.platform),
    browser: queryString(query.browser),
    deviceModel: queryString(query.deviceModel),
});

const parseListQuery = (query: Request['query']): {
    range: TimeRange;
    filters: VisitFilters;
    page: number;
    pageSize: number;
} => ({
    range: parseTimeRange(query.range),
    filters: parseFilters(query),
    page: Number(query.page) || 1,
    pageSize: Number(query.pageSize) || 25,
});

/** Detect HTTPS behind Nginx (via X-Forwarded-Proto) so Secure cookies still work in local HTTP dev. */
const isHttpsRequest = (req: Request): boolean => {
    const proto = req.headers['x-forwarded-proto'];
    if (typeof proto === 'string') return proto.split(',')[0].trim().toLowerCase() === 'https';
    return req.secure;
};

export interface LoggingApp {
    app: express.Express;
    broadcastOnline: () => void;
    closeStreams: () => void;
}

export const createApp = ({
    store,
    presence,
    auth,
    locateIp = locate,
    publicDir = resolvePublicDir(),
}: AppDependencies): LoggingApp => {
    const app = express();
    app.disable('x-powered-by');
    // 8kb comfortably fits multi-pass FFmpeg commands while keeping request bodies small.
    app.use(express.json({ limit: '8kb' }));

    // Open Server-Sent Events responses for currently open /visits dashboard tabs.
    const sseClients = new Set<Response>();

    const sendSse = (event: Record<string, unknown>) => {
        if (sseClients.size === 0) return;
        const payload = `data: ${JSON.stringify(event)}\n\n`;
        for (const client of sseClients) {
            try {
                client.write(payload);
            } catch {
                sseClients.delete(client);
            }
        }
    };

    const broadcastOnline = () => sendSse({ type: 'online', onlineCount: presence.count() });

    const closeStreams = () => {
        for (const client of sseClients) {
            try {
                client.end();
            } catch {
                // Ignore already-closed responses during shutdown.
            }
        }
        sseClients.clear();
    };

    const sessionTokenOf = (req: Request): string | undefined =>
        parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];

    const requireAuth = (req: Request, res: Response, next: NextFunction) => {
        if (!auth.verifySessionToken(sessionTokenOf(req))) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }
        next();
    };

    /**
     * Validate an ingestion POST request: must be JSON and pass human browser checks.
     * Non-JSON gets 415; bots/crawlers quietly get 204 so they are never logged in SQLite.
     */
    const verifyHumanPost = (req: Request, res: Response): HumanCheckResult | null => {
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return null;
        }
        const check = checkHumanRequest(req.headers, req.body?.touch === true);
        if (!check.ok) {
            res.sendStatus(204);
            return null;
        }
        return check;
    };

    const locateRequest = (req: Request) => {
        // Nginx sets X-Real-IP to the visitor's IP; it is resolved locally and never stored.
        const realIp = req.headers['x-real-ip'];
        return locateIp(typeof realIp === 'string' ? realIp : undefined);
    };

    const sendDashboardAsset = (filename: string) => (_req: Request, res: Response) => {
        res.setHeader('Content-Security-Policy', DASHBOARD_CSP);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.sendFile(join(publicDir, filename));
    };

    // -------------------------------------------------------------------------
    // Public ingestion endpoints (called by the website after human interaction)
    // -------------------------------------------------------------------------

    app.post('/logging/visit', (req: Request, res: Response) => {
        const check = verifyHumanPost(req, res);
        if (!check) return;

        const { city, country } = locateRequest(req);
        const visit = store.recordVisit({
            country,
            city,
            platform: check.platform,
            browser: check.browser,
            deviceModel: shortString(req.body?.deviceModel, 'Unknown Device'),
        });

        if (isValidPresenceId(req.body?.presenceId)) {
            presence.touch(req.body.presenceId);
        }

        sendSse({ type: 'visit', visit, onlineCount: presence.count() });
        res.sendStatus(204);
    });

    app.post('/logging/heartbeat', (req: Request, res: Response) => {
        const check = verifyHumanPost(req, res);
        if (!check) return;

        if (isValidPresenceId(req.body?.presenceId) && presence.touch(req.body.presenceId)) {
            broadcastOnline();
        }
        res.sendStatus(204);
    });

    app.post('/logging/leave', (req: Request, res: Response) => {
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        // Leave beacons can only decrement an existing in-memory presence ID, never add data.
        if (isValidPresenceId(req.body?.presenceId) && presence.leave(req.body.presenceId)) {
            broadcastOnline();
        }
        res.sendStatus(204);
    });

    app.post('/logging/conversion', (req: Request, res: Response) => {
        const check = verifyHumanPost(req, res);
        if (!check) return;

        const ffmpegCommand = shortString(req.body?.ffmpegCommand, '', 4000);
        if (!ffmpegCommand) {
            res.sendStatus(400);
            return;
        }

        const { city, country } = locateRequest(req);
        const conversion = store.recordConversion({
            ffmpegCommand,
            country,
            city,
            platform: check.platform,
            browser: check.browser,
            deviceModel: shortString(req.body?.deviceModel, 'Unknown Device'),
        });

        sendSse({ type: 'conversion', conversion, onlineCount: presence.count() });
        res.sendStatus(204);
    });

    // -------------------------------------------------------------------------
    // Password-protected /visits dashboard & API
    // -------------------------------------------------------------------------

    app.get(['/visits', '/visits/'], sendDashboardAsset('index.html'));
    app.get('/visits/styles.css', sendDashboardAsset('styles.css'));
    app.get('/visits/app.js', sendDashboardAsset('app.js'));

    app.get('/visits/api/auth', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const token = sessionTokenOf(req);
        const authenticated = auth.verifySessionToken(token);
        if (authenticated && token) {
            // Roll the browser's 400-day Max-Age forward on each visit so active users stay signed in.
            res.setHeader('Set-Cookie', auth.buildCookie(token, isHttpsRequest(req)));
        }
        res.json({ configured: auth.isConfigured(), authenticated });
    });

    app.post('/visits/api/login', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        if (!auth.isConfigured()) {
            res.status(503).json({
                error: 'Visits dashboard password is not configured. Run: python3 set_password.py --visits',
            });
            return;
        }
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!auth.verifyPassword(password)) {
            res.status(401).json({ error: 'Incorrect password.' });
            return;
        }
        res.setHeader('Set-Cookie', auth.buildCookie(auth.createSessionToken(), isHttpsRequest(req)));
        res.json({ ok: true });
    });

    app.post('/visits/api/logout', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        // Setting Max-Age=0 instructs the browser to delete the session cookie immediately.
        res.setHeader('Set-Cookie', auth.buildCookie('', isHttpsRequest(req), 0));
        res.sendStatus(204);
    });

    app.get('/visits/api/summary', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            onlineCount: presence.count(),
            ...store.getSummary(parseTimeRange(req.query.range), parseFilters(req.query)),
        });
    });

    app.get('/visits/api/visits', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const { range, filters, page, pageSize } = parseListQuery(req.query);
        res.json(store.listVisits(range, filters, page, pageSize));
    });

    app.get('/visits/api/conversions', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const { range, filters, page, pageSize } = parseListQuery(req.query);
        res.json(store.listConversions(range, filters, page, pageSize));
    });

    app.get('/visits/api/stream', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-store, no-cache');
        res.setHeader('Connection', 'keep-alive');
        // Tell Nginx not to buffer SSE chunks so live events reach the browser immediately.
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        sseClients.add(res);
        res.write(`data: ${JSON.stringify({ type: 'online', onlineCount: presence.count() })}\n\n`);

        // Periodic SSE comment keeps idle proxy connections alive without triggering client events.
        const keepAlive = setInterval(() => {
            try {
                res.write(': keepalive\n\n');
            } catch {
                clearInterval(keepAlive);
                sseClients.delete(res);
            }
        }, 25_000);
        keepAlive.unref();

        req.on('close', () => {
            clearInterval(keepAlive);
            sseClients.delete(res);
        });
    });

    return { app, broadcastOnline, closeStreams };
};

// Only start listening when executed directly (importing createApp in tests won't bind a port).
const isMainModule =
    process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
    const store = new VisitStore();
    const presence = new PresenceTracker();
    const auth = new VisitsAuth();
    const { app, broadcastOnline, closeStreams } = createApp({ store, presence, auth });

    // Expire tabs that disconnected without sending /logging/leave (e.g. crash or lost internet).
    const pruneTimer = setInterval(() => {
        if (presence.prune()) broadcastOnline();
    }, 10_000);
    pruneTimer.unref();

    const server = app.listen(PORT, () => {
        console.log(`Logging & visits dashboard running on port ${PORT}`);
        if (!auth.isConfigured()) {
            console.warn('VISITS_PASSWORD_HASH is not set; /visits login is disabled until configured.');
        }
    });

    const shutdown = () => {
        clearInterval(pruneTimer);
        closeStreams();
        server.close(() => {
            store.close();
            process.exit(0);
        });
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    // Load the IP location database and keep it up to date without delaying startup.
    void startGeo();
}
