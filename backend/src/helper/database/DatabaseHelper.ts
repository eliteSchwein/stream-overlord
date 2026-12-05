import os from "node:os";
import pg, {Pool, PoolClient, QueryResultRow} from "pg";
import {logNotice, logRegular, logSuccess, logWarn} from "../LogHelper";
import {getPostgresIntegration, setPostgresRuntimeStatus} from "../IntegrationsHelper";
import {MIGRATIONS} from "./Migrations";

// BIGINT (int8) comes back as string by default. Balances stay far below
// Number.MAX_SAFE_INTEGER, so plain numbers are easier to work with.
pg.types.setTypeParser(20, value => Number.parseInt(value, 10));

const CONNECT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

let pool: Pool | undefined;
let ready = false;
let connectGeneration = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryAttempt = 0;

type ReadyListener = () => Promise<void> | void;
const readyListeners: ReadyListener[] = [];

export class DatabaseUnavailableError extends Error {
    constructor() {
        super("postgres database is not connected");
    }
}

export function isDatabaseReady() {
    return ready && pool !== undefined;
}

/**
 * Called every time the database (re)connects and migrations are done.
 */
export function onDatabaseReady(listener: ReadyListener) {
    readyListeners.push(listener);
}

function getPool(): Pool {
    if (!pool || !ready) {
        throw new DatabaseUnavailableError();
    }

    return pool;
}

export async function query<T extends QueryResultRow = any>(text: string, values: any[] = []): Promise<T[]> {
    const result = await getPool().query<T>(text, values);
    return result.rows;
}

export async function queryOne<T extends QueryResultRow = any>(text: string, values: any[] = []): Promise<T | undefined> {
    return (await query<T>(text, values))[0];
}

export async function withTransaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();

    try {
        await client.query("BEGIN");
        const result = await callback(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

function clearRetry() {
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
    }
}

async function closePool() {
    const current = pool;
    pool = undefined;
    ready = false;

    if (current) {
        await current.end().catch(() => undefined);
    }
}

async function runMigrations(client: PoolClient) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    `);

    // Serialise migrations if two backends ever point at the same database.
    await client.query("SELECT pg_advisory_lock(727274)");

    try {
        const applied = await client.query<{ version: number }>("SELECT version FROM schema_migrations");
        const appliedVersions = new Set(applied.rows.map(row => Number(row.version)));

        for (const migration of MIGRATIONS) {
            if (appliedVersions.has(migration.version)) continue;

            logRegular(`postgres migration ${migration.version}: ${migration.name}`);

            await client.query("BEGIN");

            try {
                await client.query(migration.sql);
                await client.query(
                    "INSERT INTO schema_migrations (version, name) VALUES ($1, $2)",
                    [migration.version, migration.name],
                );
                await client.query("COMMIT");
            } catch (error) {
                await client.query("ROLLBACK").catch(() => undefined);
                throw error;
            }
        }
    } finally {
        await client.query("SELECT pg_advisory_unlock(727274)");
    }

    return MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0);
}

function scheduleRetry(generation: number, error: unknown) {
    const delayMs = CONNECT_RETRY_DELAYS_MS[Math.min(retryAttempt, CONNECT_RETRY_DELAYS_MS.length - 1)];
    retryAttempt++;

    logWarn(`postgres connect failed (${(error as Error)?.message ?? error}); retry ${retryAttempt} in ${delayMs / 1000}s`);

    if (retryAttempt === 1) {
        logNotice("user database and money systems are unavailable until postgres is reachable (install: scripts/install_postgres.sh)");
    }

    retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (generation !== connectGeneration) return;
        void attemptConnect(generation);
    }, delayMs);
}

async function attemptConnect(generation: number) {
    const config = getPostgresIntegration();
    const user = config.user || os.userInfo().username;

    const nextPool = new Pool({
        host: config.host,
        port: config.port,
        database: config.database,
        user,
        password: config.password || undefined,
        max: 5,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        application_name: "streambot",
    });

    // Errors on idle clients (e.g. postgres restart) must not crash the app.
    nextPool.on("error", error => {
        logWarn(`postgres idle client error: ${error.message}`);
    });

    let client: PoolClient | undefined;

    try {
        client = await nextPool.connect();
        const schemaVersion = await runMigrations(client);
        client.release();
        client = undefined;

        if (generation !== connectGeneration) {
            await nextPool.end().catch(() => undefined);
            return;
        }

        pool = nextPool;
        ready = true;
        retryAttempt = 0;

        logSuccess(`postgres connected (${user}@${config.host}:${config.port}/${config.database}, schema v${schemaVersion})`);
        setPostgresRuntimeStatus({connected: true, error: "", schema_version: schemaVersion});

        for (const listener of readyListeners) {
            try {
                await listener();
            } catch (error) {
                logWarn("postgres ready listener failed");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }
    } catch (error) {
        client?.release();
        await nextPool.end().catch(() => undefined);

        if (generation !== connectGeneration) return;

        setPostgresRuntimeStatus({connected: false, error: (error as Error)?.message ?? String(error)});
        // Postgres often starts after the backend at boot - keep trying.
        scheduleRetry(generation, error);
    }
}

/**
 * (Re)connects using the current integration config. Never throws; failures are
 * retried in the background and reported via the integrations status.
 */
export async function connectDatabase() {
    const generation = ++connectGeneration;
    clearRetry();
    retryAttempt = 0;

    await closePool();

    logRegular("connect postgres");
    await attemptConnect(generation);
}

export async function disconnectDatabase() {
    connectGeneration++;
    clearRetry();
    await closePool();
    setPostgresRuntimeStatus({connected: false, error: ""});
}

/** Uniform API error, with a clear message when postgres is not connected. */
export function databaseApiError(error: unknown, fallback: string) {
    if (error instanceof DatabaseUnavailableError) {
        return {error: "the database is not reachable - retrying automatically"};
    }

    logWarn(fallback);
    logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    return {error: (error as Error)?.message || fallback};
}
