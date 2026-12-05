import {isDatabaseReady, query, withTransaction} from "./DatabaseHelper";
import {MIGRATIONS} from "./Migrations";
import {reloadCurrencies} from "./CurrencyHelper";
import {notifyUsersReset} from "./UserNotifyHelper";
import {logRegular} from "../LogHelper";

export const DATABASE_BACKUP_FILE = "streambot-database.json";
export const DATABASE_RESTORE_KEY = "postgres_database";

const FORMAT = "streambot-database";

// Insert order respects the foreign keys.
const TABLES = ["users", "currencies", "user_assets", "balances", "currency_transactions"] as const;
// Tables with a SERIAL id whose sequence must continue after the restored ids.
const SERIAL_TABLES = ["currencies", "user_assets", "currency_transactions"];
const INSERT_CHUNK = 1_000;

export type DatabaseBackup = {
    format: typeof FORMAT;
    schema_version: number;
    exported_at: string;
    tables: Record<string, any[]>;
};

function currentSchemaVersion() {
    return MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0);
}

/** Full export as plain JSON - independent of the PostgreSQL version and tools. */
export async function exportDatabase(): Promise<DatabaseBackup> {
    const tables: Record<string, any[]> = {};

    for (const table of TABLES) {
        tables[table] = await query(`SELECT * FROM ${table}`);
    }

    return {
        format: FORMAT,
        schema_version: currentSchemaVersion(),
        exported_at: new Date().toISOString(),
        tables,
    };
}

export function countBackupRows(backup: DatabaseBackup) {
    return Object.values(backup.tables ?? {}).reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0);
}

export function validateDatabaseBackup(data: any): DatabaseBackup {
    if (data?.format !== FORMAT || typeof data?.tables !== "object") {
        throw new Error("not a streambot database backup");
    }

    const version = Number(data.schema_version);

    if (!Number.isInteger(version) || version < 1) {
        throw new Error("database backup has no valid schema version");
    }

    if (version > currentSchemaVersion()) {
        throw new Error(`database backup is from a newer streambot (schema v${version}, this bot has v${currentSchemaVersion()}) - update the bot first`);
    }

    return data as DatabaseBackup;
}

/**
 * Replaces ALL user database data with the backup, in one transaction.
 * Columns that no longer exist are ignored, columns missing in older backups
 * get their defaults.
 */
export async function importDatabase(data: any) {
    if (!isDatabaseReady()) {
        throw new Error("the database is not reachable - cannot restore it");
    }

    const backup = validateDatabaseBackup(data);

    const counts = await withTransaction(async client => {
        await client.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);

        const result: Record<string, number> = {};

        for (const table of TABLES) {
            const rows = Array.isArray(backup.tables[table]) ? backup.tables[table] : [];
            result[table] = rows.length;
            if (!rows.length) continue;

            const columnRows = await client.query<{ column_name: string }>(
                "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
                [table],
            );
            const existing = new Set(columnRows.rows.map(row => row.column_name));
            const present = new Set(rows.flatMap(row => Object.keys(row ?? {})));
            const columns = [...existing].filter(column => present.has(column));

            if (!columns.length) continue;

            const columnList = columns.map(column => `"${column}"`).join(", ");

            for (let index = 0; index < rows.length; index += INSERT_CHUNK) {
                const chunk = rows.slice(index, index + INSERT_CHUNK);
                await client.query(
                    `INSERT INTO ${table} (${columnList})
                     SELECT ${columnList} FROM json_populate_recordset(NULL::${table}, $1::json)`,
                    [JSON.stringify(chunk)],
                );
            }
        }

        for (const table of SERIAL_TABLES) {
            await client.query(
                `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 0) + 1, false)`,
            );
        }

        return result;
    });

    await reloadCurrencies();
    notifyUsersReset();

    logRegular(`restored database backup from ${backup.exported_at}: ${Object.entries(counts).map(([table, count]) => `${table}=${count}`).join(", ")}`);
    return counts;
}
