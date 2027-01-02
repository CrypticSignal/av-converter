/**
 * Minimal SQLite store for verified human visits and completed conversions, using Node's
 * built-in `node:sqlite` module (no external database server or native C++ addon needed).
 *
 * Privacy: neither table stores IP addresses or raw User-Agent strings.
 * Timestamps: stored in SQLite's native UTC format ("YYYY-MM-DD HH:MM:SS") so ad-hoc terminal
 * queries like `WHERE timestamp >= datetime('now', '-7 days')` work out of the box, and converted
 * to ISO-8601 ("...Z") when returned as JSON so browsers always parse them as UTC.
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
    /** Optional UTC timestamp override for tests; defaults to current UTC time. */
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
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Maps allowed filter keys to their exact SQLite column names (prevents arbitrary column injection). */
const FILTER_COLUMNS: ReadonlyArray<[keyof VisitFilters, string]> = [
    ['country', 'country'],
    ['city', 'city'],
    ['platform', 'platform'],
    ['browser', 'browser'],
    ['deviceModel', 'device_model'],
];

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
    const spanMs = range === '24h' ? DAY_MS : range === '7d' ? 7 * DAY_MS : 30 * DAY_MS;
    return toSqliteUtc(new Date(now.getTime() - spanMs));
};

/** Build a parameterized WHERE clause from an optional start timestamp and active UI filters. */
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
    for (const [key, column] of FILTER_COLUMNS) {
        const value = filters[key];
        if (value) {
            clauses.push(`${column} = ?`);
            params.push(value);
        }
    }
    return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
};

/**
 * Fill empty hours/days with 0 so the dashboard bar chart always renders a continuous timeline
 * (24 hourly bars for "24h", 7 or 30 daily bars for "7d"/"30d", observed days for "all").
 */
const buildZeroFilledSeries = (
    range: TimeRange,
    counts: Map<string, number>,
    now: Date,
): { bucketUnit: 'hour' | 'day'; series: TimeSeriesPoint[] } => {
    if (range === '24h') {
        const currentHour = new Date(now);
        currentHour.setUTCMinutes(0, 0, 0);
        const series: TimeSeriesPoint[] = [];
        for (let i = 23; i >= 0; i--) {
            const key = toSqliteUtc(new Date(currentHour.getTime() - i * HOUR_MS)).slice(0, 13);
            series.push({ bucket: `${key.replace(' ', 'T')}:00:00Z`, count: counts.get(key) ?? 0 });
        }
        return { bucketUnit: 'hour', series };
    }

    if (range === '7d' || range === '30d') {
        const days = range === '7d' ? 7 : 30;
        const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const series: TimeSeriesPoint[] = [];
        for (let i = days - 1; i >= 0; i--) {
            const key = new Date(today - i * DAY_MS).toISOString().slice(0, 10);
            series.push({ bucket: key, count: counts.get(key) ?? 0 });
        }
        return { bucketUnit: 'day', series };
    }

    const series = [...counts.entries()]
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
        // WAL mode lets you run ad-hoc `sqlite3` terminal queries concurrently without lock errors.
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
        const result = this.db.prepare(`
            INSERT INTO visits (timestamp, country, city, platform, browser, device_model)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(ts, input.country, input.city, input.platform, input.browser, input.deviceModel);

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
        const result = this.db.prepare(`
            INSERT INTO conversions (timestamp, ffmpeg_command, country, city, platform, browser, device_model)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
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
        const { sql: whereSql, params } = buildWhereClause(rangeStartUtc(range, now), filters);
        const todayWhere = buildWhereClause(`${now.toISOString().slice(0, 10)} 00:00:00`, filters);
        const allTimeWhere = buildWhereClause(null, filters);

        const countRows = (table: 'visits' | 'conversions', where: { sql: string; params: string[] }) =>
            Number((this.db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${where.sql}`)
                .get(...where.params) as { count: number }).count);

        // Most recent matching visit across all time so "Last visit" stays useful even on quiet days.
        const lastRow = this.db.prepare(`
            SELECT id, timestamp, country, city, platform, browser, device_model
            FROM visits ${allTimeWhere.sql}
            ORDER BY timestamp DESC, id DESC
            LIMIT 1
        `).get(...allTimeWhere.params) as RawVisitRow | undefined;

        // Slice "YYYY-MM-DD HH:MM:SS" to 13 chars (hour) for 24h, or 10 chars (day) for longer ranges.
        const bucketLen = range === '24h' ? 13 : 10;
        const seriesRows = this.db.prepare(`
            SELECT substr(timestamp, 1, ${bucketLen}) AS bucket, COUNT(*) AS count
            FROM visits ${whereSql}
            GROUP BY bucket
            ORDER BY bucket ASC
        `).all(...params) as Array<{ bucket: string; count: number }>;

        const countMap = new Map(seriesRows.map(row => [row.bucket, Number(row.count)]));
        const { bucketUnit, series } = buildZeroFilledSeries(range, countMap, now);

        const topBy = (column: 'country' | 'platform' | 'browser' | 'device_model'): BreakdownItem[] =>
            (this.db.prepare(`
                SELECT ${column} AS label, COUNT(*) AS count
                FROM visits ${whereSql}
                GROUP BY ${column}
                ORDER BY count DESC, label ASC
                LIMIT 12
            `).all(...params) as Array<{ label: string; count: number }>)
                .map(r => ({ label: r.label, count: Number(r.count) }));

        const cityRows = this.db.prepare(`
            SELECT city AS label, country, COUNT(*) AS count
            FROM visits ${whereSql}
            GROUP BY city, country
            ORDER BY count DESC, label ASC
            LIMIT 12
        `).all(...params) as Array<{ label: string; country: string; count: number }>;

        return {
            range,
            totalVisits: countRows('visits', { sql: whereSql, params }),
            todayVisits: countRows('visits', todayWhere),
            totalConversions: countRows('conversions', { sql: whereSql, params }),
            todayConversions: countRows('conversions', todayWhere),
            lastVisit: lastRow ? toVisitRecord(lastRow) : null,
            bucketUnit,
            series,
            breakdowns: {
                countries: topBy('country'),
                cities: cityRows.map(r => ({ label: r.label, country: r.country, count: Number(r.count) })),
                platforms: topBy('platform'),
                browsers: topBy('browser'),
                deviceModels: topBy('device_model'),
            },
        };
    }

    listVisits(range: TimeRange, filters: VisitFilters = {}, page = 1, pageSize = 25, now = new Date()): VisitPage {
        const result = this.queryPage<RawVisitRow, VisitRecord>(
            'visits',
            'id, timestamp, country, city, platform, browser, device_model',
            toVisitRecord,
            range,
            filters,
            page,
            pageSize,
            now,
        );
        return { visits: result.items, total: result.total, page: result.page, pageSize: result.pageSize };
    }

    listConversions(
        range: TimeRange,
        filters: VisitFilters = {},
        page = 1,
        pageSize = 25,
        now = new Date(),
    ): ConversionPage {
        const result = this.queryPage<RawConversionRow, ConversionRecord>(
            'conversions',
            'id, timestamp, ffmpeg_command, country, city, platform, browser, device_model',
            toConversionRecord,
            range,
            filters,
            page,
            pageSize,
            now,
        );
        return { conversions: result.items, total: result.total, page: result.page, pageSize: result.pageSize };
    }

    /** Shared paginated query for both the `visits` and `conversions` tables. */
    private queryPage<TRaw, TRecord>(
        table: 'visits' | 'conversions',
        columns: string,
        mapRow: (row: TRaw) => TRecord,
        range: TimeRange,
        filters: VisitFilters,
        page: number,
        pageSize: number,
        now: Date,
    ): { items: TRecord[]; total: number; page: number; pageSize: number } {
        const safePage = Math.max(1, Math.floor(page));
        const safePageSize = Math.min(100, Math.max(1, Math.floor(pageSize)));
        const { sql: whereSql, params } = buildWhereClause(rangeStartUtc(range, now), filters);

        const totalRow = this.db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${whereSql}`)
            .get(...params) as { count: number };

        const rows = this.db.prepare(`
            SELECT ${columns}
            FROM ${table} ${whereSql}
            ORDER BY timestamp DESC, id DESC
            LIMIT ? OFFSET ?
        `).all(...params, safePageSize, (safePage - 1) * safePageSize) as unknown as TRaw[];

        return {
            items: rows.map(mapRow),
            total: Number(totalRow.count),
            page: safePage,
            pageSize: safePageSize,
        };
    }

    close(): void {
        this.db.close();
    }
}
