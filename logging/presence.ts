/**
 * Tracks verified humans currently on the website in memory using ephemeral per-tab IDs.
 * Nothing is written to disk or cookies; entries expire automatically if a tab disconnects
 * without sending a leave beacon.
 */

const PRESENCE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export const isValidPresenceId = (value: unknown): value is string =>
    typeof value === 'string' && PRESENCE_ID_PATTERN.test(value);

export class PresenceTracker {
    private readonly active = new Map<string, number>();
    private readonly ttlMs: number;
    private readonly maxEntries: number;

    constructor(ttlMs = 45_000, maxEntries = 10_000) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
    }

    /** Mark a verified human tab as active. Returns true if the active count changed. */
    touch(id: string, now = Date.now()): boolean {
        if (!isValidPresenceId(id)) return false;
        const previousCount = this.pruneAndCount(now);
        const alreadyActive = this.active.has(id);
        if (!alreadyActive && this.active.size >= this.maxEntries) {
            // Evict the oldest entry so memory stays strictly bounded.
            const oldestKey = this.active.keys().next().value;
            if (oldestKey !== undefined) this.active.delete(oldestKey);
        }
        // Re-insert so Map iteration order stays sorted by expiry time.
        this.active.delete(id);
        this.active.set(id, now + this.ttlMs);
        return this.active.size !== previousCount;
    }

    /** Remove a tab that became hidden or closed. Returns true if the active count changed. */
    leave(id: string, now = Date.now()): boolean {
        if (!isValidPresenceId(id)) return false;
        const previousCount = this.pruneAndCount(now);
        this.active.delete(id);
        return this.active.size !== previousCount;
    }

    /** Drop expired entries. Returns true if any entries were removed. */
    prune(now = Date.now()): boolean {
        const before = this.active.size;
        this.pruneAndCount(now);
        return this.active.size !== before;
    }

    /** Current number of active humans on the website. */
    count(now = Date.now()): number {
        return this.pruneAndCount(now);
    }

    private pruneAndCount(now: number): number {
        for (const [id, expiresAt] of this.active) {
            if (expiresAt <= now) {
                this.active.delete(id);
            } else {
                // Entries are inserted in ascending expiresAt order, so we can stop early.
                break;
            }
        }
        return this.active.size;
    }
}
