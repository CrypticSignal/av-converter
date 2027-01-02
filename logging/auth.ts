/**
 * Password verification and stateless signed session cookies for the /visits dashboard.
 * Uses only Node's built-in crypto module (scrypt + HMAC-SHA256).
 *
 * Cookie format: `<nonce>.<signature>`
 * - `nonce`: 16 random bytes (32 hex chars), unique per login so devices don't share one token.
 * - `signature`: HMAC-SHA256(nonce, VISITS_SESSION_SECRET), proving the server issued this cookie.
 *
 * Sessions do not expire on the server; they remain valid until you log out or rotate the
 * password with `python3 set_password.py --visits` (which rotates VISITS_SESSION_SECRET and
 * immediately invalidates all old cookies). Browsers cap persistent cookie Max-Age at 400 days,
 * so authenticated visits refresh the cookie's Max-Age.
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE_NAME = 'visits_session';
// Maximum persistent cookie lifetime allowed by modern browsers (400 days); refreshed on visit.
const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const SCRYPT_KEY_LENGTH = 32;

export interface VisitsAuthConfig {
    /** Formatted as "scrypt$<salt_hex>$<hash_hex>", written by `set_password.py --visits`. */
    passwordHash?: string;
    /** Random hex secret used to sign session cookies (never sent to the browser). */
    sessionSecret?: string;
}

export class VisitsAuth {
    private readonly passwordHash: string;
    private readonly sessionSecret: string;

    constructor(config: VisitsAuthConfig = {}) {
        this.passwordHash = (config.passwordHash ?? process.env.VISITS_PASSWORD_HASH ?? '').trim();
        this.sessionSecret = (config.sessionSecret ?? process.env.VISITS_SESSION_SECRET ?? '').trim()
            || randomBytes(32).toString('hex');
    }

    /** Whether a dashboard password has been configured. */
    isConfigured(): boolean {
        return this.passwordHash.startsWith('scrypt$');
    }

    /** Verify a candidate password against the stored scrypt hash in constant time. */
    verifyPassword(candidate: string): boolean {
        if (!this.isConfigured() || !candidate) return false;
        const parts = this.passwordHash.split('$');
        if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
        const [, saltHex, expectedHex] = parts;
        if (!saltHex || !expectedHex || !/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(expectedHex)) {
            return false;
        }
        try {
            const salt = Buffer.from(saltHex, 'hex');
            const expected = Buffer.from(expectedHex, 'hex');
            if (expected.length !== SCRYPT_KEY_LENGTH) return false;
            const derived = scryptSync(candidate, salt, SCRYPT_KEY_LENGTH, { N: 16384, r: 8, p: 1 });
            return timingSafeEqual(derived, expected);
        } catch {
            return false;
        }
    }

    /** Mint a signed non-expiring session token (revoked on logout or password change). */
    createSessionToken(): string {
        const nonce = randomBytes(16).toString('hex');
        return `${nonce}.${this.sign(nonce)}`;
    }

    /** Check that a session token has a valid HMAC signature under the current session secret. */
    verifySessionToken(token: string | undefined): boolean {
        if (!this.isConfigured() || !token) return false;
        const dot = token.indexOf('.');
        if (dot <= 0 || dot === token.length - 1) return false;

        const nonce = token.slice(0, dot);
        const signature = token.slice(dot + 1);
        if (!/^[0-9a-f]{32}$/i.test(nonce)) return false;

        const expected = this.sign(nonce);
        // Check exact hex length/alphabet before Buffer.from(..., 'hex'), which silently drops trailing odd chars.
        if (signature.length !== expected.length || !/^[0-9a-f]+$/i.test(signature)) return false;
        try {
            const sigBuf = Buffer.from(signature, 'hex');
            const expBuf = Buffer.from(expected, 'hex');
            return sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf);
        } catch {
            return false;
        }
    }

    /** Build a Set-Cookie header for logging in, refreshing, or logging out (maxAge = 0). */
    buildCookie(value: string, secure: boolean, maxAge = COOKIE_MAX_AGE_SECONDS): string {
        const parts = [
            `${SESSION_COOKIE_NAME}=${value}`,
            'HttpOnly',        // Blocks JS (document.cookie) from reading the token.
            'SameSite=Strict', // Prevents cross-site requests from attaching the cookie (CSRF).
            'Path=/visits',    // Never sent to /, /download, /api, or /game.
            `Max-Age=${maxAge}`,
        ];
        if (secure) parts.push('Secure'); // HTTPS-only in production; omitted for local HTTP dev.
        return parts.join('; ');
    }

    private sign(payload: string): string {
        return createHmac('sha256', this.sessionSecret).update(payload).digest('hex');
    }
}

/** Parse an HTTP Cookie header ("a=1; b=2") into a plain key/value object. */
export const parseCookies = (header: string | undefined): Record<string, string> => {
    const result: Record<string, string> = {};
    if (!header) return result;
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const key = part.slice(0, eq).trim();
        const value = part.slice(eq + 1).trim();
        if (key) result[key] = value;
    }
    return result;
};
