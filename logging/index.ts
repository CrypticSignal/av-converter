import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { parseCookies, SESSION_COOKIE_NAME, VisitsAuth } from './auth.js';
import { checkHumanRequest, shortString } from './botDetection.js';
import { parseTimeRange, type VisitFilters, VisitStore } from './db.js';
import { locate, startGeo } from './geo.js';
import { isValidPresenceId, PresenceTracker } from './presence.js';

const PORT = Number(process.env.PORT) || 3000;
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

const resolvePublicDir = (): string => {
    const sameDir = join(import.meta.dirname, 'public');
    if (existsSync(sameDir)) return sameDir;
    return join(import.meta.dirname, '..', 'public');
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
    app.use(express.json({ limit: '8kb' }));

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

    const broadcastOnline = () => {
        sendSse({ type: 'online', onlineCount: presence.count() });
    };

    const closeStreams = () => {
        for (const client of sseClients) {
            try {
                client.end();
            } catch {
                // Ignore already-closed responses.
            }
        }
        sseClients.clear();
    };

    const isAuthenticated = (req: Request): boolean => {
        const cookies = parseCookies(req.headers.cookie);
        return auth.verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    };

    const requireAuth = (req: Request, res: Response, next: NextFunction) => {
        if (!isAuthenticated(req)) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }
        next();
    };

    const setDashboardHeaders = (res: Response) => {
        res.setHeader('Content-Security-Policy', DASHBOARD_CSP);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
    };

    // -------------------------------------------------------------------------
    // Public visit ingestion & live presence endpoints (called by the website)
    // -------------------------------------------------------------------------

    app.post('/logging/visit', (req: Request, res: Response) => {
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        const isTouch = req.body?.touch === true;
        const check = checkHumanRequest(req.headers, isTouch);
        if (!check.ok) {
            res.sendStatus(204);
            return;
        }

        // Nginx sets X-Real-IP to the visitor's address; it is looked up locally and never stored.
        const realIp = req.headers['x-real-ip'];
        const { city, country } = locateIp(typeof realIp === 'string' ? realIp : undefined);
        const deviceModel = shortString(req.body?.deviceModel, 'Unknown Device');

        const visit = store.recordVisit({
            country,
            city,
            platform: check.platform,
            browser: check.browser,
            deviceModel,
        });

        const presenceId = req.body?.presenceId;
        if (isValidPresenceId(presenceId)) {
            presence.touch(presenceId);
        }

        sendSse({ type: 'visit', visit, onlineCount: presence.count() });
        res.sendStatus(204);
    });

    app.post('/logging/heartbeat', (req: Request, res: Response) => {
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        const isTouch = req.body?.touch === true;
        const check = checkHumanRequest(req.headers, isTouch);
        if (!check.ok) {
            res.sendStatus(204);
            return;
        }
        const presenceId = req.body?.presenceId;
        if (isValidPresenceId(presenceId) && presence.touch(presenceId)) {
            broadcastOnline();
        }
        res.sendStatus(204);
    });

    app.post('/logging/leave', (req: Request, res: Response) => {
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        const presenceId = req.body?.presenceId;
        if (isValidPresenceId(presenceId) && presence.leave(presenceId)) {
            broadcastOnline();
        }
        res.sendStatus(204);
    });

    app.post('/logging/conversion', (req: Request, res: Response) => {
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        const isTouch = req.body?.touch === true;
        const check = checkHumanRequest(req.headers, isTouch);
        if (!check.ok) {
            res.sendStatus(204);
            return;
        }
        const ffmpegCommand = shortString(req.body?.ffmpegCommand, '', 4000);
        if (!ffmpegCommand) {
            res.sendStatus(400);
            return;
        }

        const realIp = req.headers['x-real-ip'];
        const { city, country } = locateIp(typeof realIp === 'string' ? realIp : undefined);
        const deviceModel = shortString(req.body?.deviceModel, 'Unknown Device');

        const conversion = store.recordConversion({
            ffmpegCommand,
            country,
            city,
            platform: check.platform,
            browser: check.browser,
            deviceModel,
        });

        sendSse({ type: 'conversion', conversion, onlineCount: presence.count() });
        res.sendStatus(204);
    });

    // -------------------------------------------------------------------------
    // Password-protected /visits dashboard & API
    // -------------------------------------------------------------------------

    app.get(['/visits', '/visits/'], (_req: Request, res: Response) => {
        setDashboardHeaders(res);
        res.sendFile(join(publicDir, 'index.html'));
    });

    app.get('/visits/styles.css', (_req: Request, res: Response) => {
        setDashboardHeaders(res);
        res.sendFile(join(publicDir, 'styles.css'));
    });

    app.get('/visits/app.js', (_req: Request, res: Response) => {
        setDashboardHeaders(res);
        res.sendFile(join(publicDir, 'app.js'));
    });

    app.get('/visits/api/auth', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const cookies = parseCookies(req.headers.cookie);
        const token = cookies[SESSION_COOKIE_NAME];
        const authenticated = auth.verifySessionToken(token);
        if (authenticated && token) {
            // Roll the browser's 400-day Max-Age forward on each dashboard visit.
            res.setHeader('Set-Cookie', auth.buildCookie(token, isHttpsRequest(req)));
        }
        res.json({
            configured: auth.isConfigured(),
            authenticated,
        });
    });

    app.post('/visits/api/login', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!req.is('application/json')) {
            res.sendStatus(415);
            return;
        }
        if (!auth.isConfigured()) {
            res.status(503).json({ error: 'Visits dashboard password is not configured. Run: python3 set_password.py --visits' });
            return;
        }
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!auth.verifyPassword(password)) {
            res.status(401).json({ error: 'Incorrect password.' });
            return;
        }
        const token = auth.createSessionToken();
        res.setHeader('Set-Cookie', auth.buildCookie(token, isHttpsRequest(req)));
        res.json({ ok: true });
    });

    app.post('/visits/api/logout', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Set-Cookie', auth.buildCookie('', isHttpsRequest(req), 0));
        res.sendStatus(204);
    });

    app.get('/visits/api/summary', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const range = parseTimeRange(req.query.range);
        const filters = parseFilters(req.query);
        res.json({
            onlineCount: presence.count(),
            ...store.getSummary(range, filters),
        });
    });

    app.get('/visits/api/visits', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const range = parseTimeRange(req.query.range);
        const filters = parseFilters(req.query);
        const page = Number(req.query.page) || 1;
        const pageSize = Number(req.query.pageSize) || 25;
        res.json(store.listVisits(range, filters, page, pageSize));
    });

    app.get('/visits/api/conversions', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const range = parseTimeRange(req.query.range);
        const filters = parseFilters(req.query);
        const page = Number(req.query.page) || 1;
        const pageSize = Number(req.query.pageSize) || 25;
        res.json(store.listConversions(range, filters, page, pageSize));
    });

    app.get('/visits/api/stream', requireAuth, (req: Request, res: Response) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-store, no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        sseClients.add(res);
        res.write(`data: ${JSON.stringify({ type: 'online', onlineCount: presence.count() })}\n\n`);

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

const isMainModule =
    process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
    const store = new VisitStore();
    const presence = new PresenceTracker();
    const auth = new VisitsAuth();
    const { app, broadcastOnline, closeStreams } = createApp({ store, presence, auth });

    const pruneTimer = setInterval(() => {
        if (presence.prune()) {
            broadcastOnline();
        }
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

    // Load the IP location database and keep it up to date without delaying requests.
    void startGeo();
}
