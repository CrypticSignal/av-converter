/**
 * Minimal SQLite store for verified human visits and completed conversions, using Node's
 * built-in node:sqlite module.
 *
 * Neither table stores IP addresses or raw User-Agent strings. Timestamps use SQLite's native
 * UTC "YYYY-MM-DD HH:MM:SS" format so ad-hoc SQL queries work cleanly with datetime('now', ...).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type TimeRange = '24h' | '7d' | '30d' | 'all';

export interface VisitInput {
    country: string;
    city: string;
    platform: string;
    browser: string;
    deviceModel: string;
    /** Optional UTC timestamp for tests; defaults to current UTC time. */
    timestamp?: Date;
}

export interface VisitRecord {
    id: number;
    /** ISO-8601 UTC timestamp for JSON consumers (e.g. "2027-01-02T20:34:07Z"). */
    timestamp: string;
    country: string;
    city: string;
    platform: string;
    browser: string;
    deviceModel: string;
}

export interface ConversionInput extends VisitInput {
    ffmpegCommand: string;
}

export interface ConversionRecord extends VisitRecord {
    ffmpegCommand: string;
}

export interface VisitFilters {
    country?: string;
    city?: string;
    platform?: string;
    browser?: string;
    deviceModel?: string;
}

export interface BreakdownItem {
    label: string;
    count: number;
    country?: string;
}

export interface TimeSeriesPoint {
    bucket: string;
    count: number;
}

export interface DashboardSummary {
    range: TimeRange;
    totalVisits: number;
    todayVisits: number;
    totalConversions: number;
    todayConversions: number;
    lastVisit: VisitRecord | null;
    bucketUnit: 'hour' | 'day';
    series: TimeSeriesPoint[];
    breakdowns: {
        countries: BreakdownItem[];
        cities: BreakdownItem[];
        platforms: BreakdownItem[];
        browsers: BreakdownItem[];
        deviceModels: BreakdownItem[];
    };
}

export interface VisitPage {
    visits: VisitRecord[];
    total: number;
    page: number;
    pageSize: number;
}

export interface ConversionPage {
    conversions: ConversionRecord[];
    total: number;
    page: number;
    pageSize: number;
}

interface RawVisitRow {
    id: number;
    timestamp: string;
    country: string;
    city: string;
    platform: string;
    browser: string;
    device_model: string;
}

interface RawConversionRow extends RawVisitRow {
    ffmpeg_command: string;
}

const DEFAULT_DB_PATH = process.env.VISITS_DB || '/app/visits/visits.db';

/** Format a Date as SQLite's standard UTC string: "YYYY-MM-DD HH:MM:SS". */
export const toSqliteUtc = (date: Date): string =>
    date.toISOString().slice(0, 19).replace('T', ' ');

/** Convert SQLite's "YYYY-MM-DD HH:MM:SS" UTC string into ISO-8601 "YYYY-MM-DDTHH:MM:SSZ". */
export const sqliteUtcToIso = (sqliteTimestamp: string): string =>
    sqliteTimestamp.includes('T') ? sqliteTimestamp : `${sqliteTimestamp.replace(' ', 'T')}Z`;

const toVisitRecord = (row: RawVisitRow): VisitRecord => ({
    id: Number(row.id),
    timestamp: sqliteUtcToIso(row.timestamp),
    country: row.country,
    city: row.city,
    platform: row.platform,
    browser: row.browser,
    deviceModel: row.device_model,
});

const toConversionRecord = (row: RawConversionRow): ConversionRecord => ({
    ...toVisitRecord(row),
    ffmpegCommand: row.ffmpeg_command,
});

export const parseTimeRange = (value: unknown): TimeRange =>
    value === '24h' || value === '7d' || value === '30d' || value === 'all' ? value : '7d';

const rangeStartUtc = (range: TimeRange, now: Date): string | null => {
    if (range === 'all') return null;
    const ms = range === '24h'
        ? 24 * 60 * 60 * 1000
        : range === '7d'
            ? 7 * 24 * 60 * 60 * 1000
            : 30 * 24 * 60 * 60 * 1000;
    return toSqliteUtc(new Date(now.getTime() - ms));
};

const buildWhereClause = (
    sinceUtc: string | null,
    filters: VisitFilters,
): { sql: string; params: string[] } => {
    const clauses: string[] = [];
    const params: string[] = [];
    if (sinceUtc) {
        clauses.push('timestamp >= ?');
        params.push(sinceUtc);
    }
    if (filters.country) {
        clauses.push('country = ?');
        params.push(filters.country);
    }
    if (filters.city) {
        clauses.push('city = ?');
        params.push(filters.city);
    }
    if (filters.platform) {
        clauses.push('platform = ?');
        params.push(filters.platform);
    }
    if (filters.browser) {
        clauses.push('browser = ?');
        params.push(filters.browser);
    }
    if (filters.deviceModel) {
        clauses.push('device_model = ?');
        params.push(filters.deviceModel);
    }
    return {
        sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
        params,
    };
};

const buildZeroFilledSeries = (
    range: TimeRange,
    counts: Map<string, number>,
    now: Date,
): { bucketUnit: 'hour' | 'day'; series: TimeSeriesPoint[] } => {
    if (range === '24h') {
        const series: TimeSeriesPoint[] = [];
        const currentHour = new Date(now);
        currentHour.setUTCMinutes(0, 0, 0);
        for (let i = 23; i >= 0; i--) {
            const d = new Date(currentHour.getTime() - i * 60 * 60 * 1000);
            const key = toSqliteUtc(d).slice(0, 13); // "YYYY-MM-DD HH"
            series.push({
                bucket: `${key.replace(' ', 'T')}:00:00Z`,
                count: counts.get(key) ?? 0,
            });
        }
        return { bucketUnit: 'hour', series };
    }

    if (range === '7d' || range === '30d') {
        const days = range === '7d' ? 7 : 30;
        const series: TimeSeriesPoint[] = [];
        const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        for (let i = days - 1; i >= 0; i--) {
            const d = new Date(today.getTime() - i * 24 * 60 * 60 * 1000);
            const key = d.toISOString().slice(0, 10);
            series.push({ bucket: key, count: counts.get(key) ?? 0 });
        }
        return { bucketUnit: 'day', series };
    }

    // "all": return observed daily buckets sorted ascending.
    const series: TimeSeriesPoint[] = [...counts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([bucket, count]) => ({ bucket, count }));
    return { bucketUnit: 'day', series };
};

export class VisitStore {
    private readonly db: DatabaseSync;

    constructor(dbPath = DEFAULT_DB_PATH) {
        if (dbPath !== ':memory:') {
            mkdirSync(dirname(dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(dbPath);
        // WAL mode allows ad-hoc sqlite3 terminal queries while the server is writing.
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS visits (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL DEFAULT (datetime('now')),
                country TEXT NOT NULL,
                city TEXT NOT NULL,
                platform TEXT NOT NULL,
                browser TEXT NOT NULL,
                device_model TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_visits_timestamp ON visits(timestamp);

            CREATE TABLE IF NOT EXISTS conversions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL DEFAULT (datetime('now')),
                ffmpeg_command TEXT NOT NULL,
                country TEXT NOT NULL,
                city TEXT NOT NULL,
                platform TEXT NOT NULL,
                browser TEXT NOT NULL,
                device_model TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_conversions_timestamp ON conversions(timestamp);
        `);
    }

    recordVisit(input: VisitInput): VisitRecord {
        const ts = toSqliteUtc(input.timestamp ?? new Date());
        const stmt = this.db.prepare(`
            INSERT INTO visits (timestamp, country, city, platform, browser, device_model)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        const result = stmt.run(
            ts,
            input.country,
            input.city,
            input.platform,
            input.browser,
            input.deviceModel,
        );
        return {
            id: Number(result.lastInsertRowid),
            timestamp: sqliteUtcToIso(ts),
            country: input.country,
            city: input.city,
            platform: input.platform,
            browser: input.browser,
            deviceModel: input.deviceModel,
        };
    }

    recordConversion(input: ConversionInput): ConversionRecord {
        const ts = toSqliteUtc(input.timestamp ?? new Date());
        const stmt = this.db.prepare(`
            INSERT INTO conversions (timestamp, ffmpeg_command, country, city, platform, browser, device_model)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        const result = stmt.run(
            ts,
            input.ffmpegCommand,
            input.country,
            input.city,
            input.platform,
            input.browser,
            input.deviceModel,
        );
        return {
            id: Number(result.lastInsertRowid),
            timestamp: sqliteUtcToIso(ts),
            ffmpegCommand: input.ffmpegCommand,
            country: input.country,
            city: input.city,
            platform: input.platform,
            browser: input.browser,
            deviceModel: input.deviceModel,
        };
    }

    getSummary(range: TimeRange, filters: VisitFilters = {}, now = new Date()): DashboardSummary {
        const sinceUtc = rangeStartUtc(range, now);
        const { sql: whereSql, params } = buildWhereClause(sinceUtc, filters);

        const totalRow = this.db.prepare(`SELECT COUNT(*) AS count FROM visits ${whereSql}`)
            .get(...params) as { count: number };

        const totalConversionsRow = this.db.prepare(`SELECT COUNT(*) AS count FROM conversions ${whereSql}`)
            .get(...params) as { count: number };

        const todayStart = `${now.toISOString().slice(0, 10)} 00:00:00`;
        const todayWhere = buildWhereClause(todayStart, filters);
        const todayRow = this.db.prepare(`SELECT COUNT(*) AS count FROM visits ${todayWhere.sql}`)
            .get(...todayWhere.params) as { count: number };
        const todayConversionsRow = this.db.prepare(`SELECT COUNT(*) AS count FROM conversions ${todayWhere.sql}`)
            .get(...todayWhere.params) as { count: number };

        // Most recent matching visit across all time (so "Last Visit" stays helpful even if 24h is quiet).
        const allTimeWhere = buildWhereClause(null, filters);
        const lastRow = this.db.prepare(`
            SELECT id, timestamp, country, city, platform, browser, device_model
            FROM visits ${allTimeWhere.sql}
            ORDER BY timestamp DESC, id DESC
            LIMIT 1
        `).get(...allTimeWhere.params) as RawVisitRow | undefined;

        const bucketLen = range === '24h' ? 13 : 10;
        const seriesRows = this.db.prepare(`
            SELECT substr(timestamp, 1, ${bucketLen}) AS bucket, COUNT(*) AS count
            FROM visits ${whereSql}
            GROUP BY bucket
            ORDER BY bucket ASC
        `).all(...params) as Array<{ bucket: string; count: number }>;

        const countMap = new Map<string, number>();
        for (const row of seriesRows) {
            countMap.set(row.bucket, Number(row.count));
        }
        const { bucketUnit, series } = buildZeroFilledSeries(range, countMap, now);

        const topColumn = (column: 'country' | 'platform' | 'browser' | 'device_model'): BreakdownItem[] => {
            const rows = this.db.prepare(`
                SELECT ${column} AS label, COUNT(*) AS count
                FROM visits ${whereSql}
                GROUP BY ${column}
                ORDER BY count DESC, label ASC
                LIMIT 12
            `).all(...params) as Array<{ label: string; count: number }>;
            return rows.map(r => ({ label: r.label, count: Number(r.count) }));
        };

        const cityRows = this.db.prepare(`
            SELECT city AS label, country, COUNT(*) AS count
            FROM visits ${whereSql}
            GROUP BY city, country
            ORDER BY count DESC, label ASC
            LIMIT 12
        `).all(...params) as Array<{ label: string; country: string; count: number }>;

        return {
            range,
            totalVisits: Number(totalRow.count),
            todayVisits: Number(todayRow.count),
            totalConversions: Number(totalConversionsRow.count),
            todayConversions: Number(todayConversionsRow.count),
            lastVisit: lastRow ? toVisitRecord(lastRow) : null,
            bucketUnit,
            series,
            breakdowns: {
                countries: topColumn('country'),
                cities: cityRows.map(r => ({ label: r.label, country: r.country, count: Number(r.count) })),
                platforms: topColumn('platform'),
                browsers: topColumn('browser'),
                deviceModels: topColumn('device_model'),
            },
        };
    }

    listVisits(
        range: TimeRange,
        filters: VisitFilters = {},
        page = 1,
        pageSize = 25,
        now = new Date(),
    ): VisitPage {
        const safePage = Math.max(1, Math.floor(page));
        const safePageSize = Math.min(100, Math.max(1, Math.floor(pageSize)));
        const offset = (safePage - 1) * safePageSize;

        const sinceUtc = rangeStartUtc(range, now);
        const { sql: whereSql, params } = buildWhereClause(sinceUtc, filters);

        const totalRow = this.db.prepare(`SELECT COUNT(*) AS count FROM visits ${whereSql}`)
            .get(...params) as { count: number };

        const rows = this.db.prepare(`
            SELECT id, timestamp, country, city, platform, browser, device_model
            FROM visits ${whereSql}
            ORDER BY timestamp DESC, id DESC
            LIMIT ? OFFSET ?
        `).all(...params, safePageSize, offset) as unknown as RawVisitRow[];

        return {
            visits: rows.map(toVisitRecord),
            total: Number(totalRow.count),
            page: safePage,
            pageSize: safePageSize,
        };
    }

    listConversions(
        range: TimeRange,
        filters: VisitFilters = {},
        page = 1,
        pageSize = 25,
        now = new Date(),
    ): ConversionPage {
        const safePage = Math.max(1, Math.floor(page));
        const safePageSize = Math.min(100, Math.max(1, Math.floor(pageSize)));
        const offset = (safePage - 1) * safePageSize;

        const sinceUtc = rangeStartUtc(range, now);
        const { sql: whereSql, params } = buildWhereClause(sinceUtc, filters);

        const totalRow = this.db.prepare(`SELECT COUNT(*) AS count FROM conversions ${whereSql}`)
            .get(...params) as { count: number };

        const rows = this.db.prepare(`
            SELECT id, timestamp, ffmpeg_command, country, city, platform, browser, device_model
            FROM conversions ${whereSql}
            ORDER BY timestamp DESC, id DESC
            LIMIT ? OFFSET ?
        `).all(...params, safePageSize, offset) as unknown as RawConversionRow[];

        return {
            conversions: rows.map(toConversionRecord),
            total: Number(totalRow.count),
            page: safePage,
            pageSize: safePageSize,
        };
    }

    close(): void {
        this.db.close();
    }
}
