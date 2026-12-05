import type {PoolClient} from "pg";
import {isDatabaseReady, onDatabaseReady, query, queryOne, withTransaction} from "./DatabaseHelper";
import {upsertUser, type UserIdentity} from "./UserDatabaseHelper";
import {notifyUsersChanged} from "./UserNotifyHelper";
import {
    emitCurrencyChanged,
    emitCurrencyReward,
    emitCurrencySpent,
    emitCurrencyTransfer,
    emitUserNew,
} from "./DatabaseEventHelper";
import {logRegular, logWarn} from "../LogHelper";
import {getCachedTwitchStream} from "../TwitchDataHelper";
import {getTwitchUserListPayload} from "../TwitchUserListHelper";
import getWebsocketServer, {getTwitchClient} from "../../App";

export type CurrencyRewards = {
    follow?: number;
    // Per sub; multiplied by the tier (1, 2, 3).
    sub?: number;
    // Per gifted sub, paid to the gifter; multiplied by the tier.
    gift_sub?: number;
    bits_per_100?: number;
    raid?: number;
    raid_per_viewer?: number;
};

export type Currency = {
    id: number;
    key: string;
    name: string;
    command: string | null;
    enabled: boolean;
    starting_balance: number;
    per_message: number;
    message_cooldown_seconds: number;
    message_rewards_offline: boolean;
    per_watch_interval: number;
    watch_interval_minutes: number;
    rewards: CurrencyRewards;
    allow_transfer: boolean;
};

export type BalanceResult = {
    success: boolean;
    balance: number;
    previous_balance?: number;
    reason?: "insufficient_funds" | "transfer_disabled" | "invalid_amount" | "same_user" | "unknown_currency";
};

const REWARD_KEYS: (keyof CurrencyRewards)[] = ["follow", "sub", "gift_sub", "bits_per_100", "raid", "raid_per_viewer"];
const CURRENCY_KEY_PATTERN = /^[a-z0-9_]{1,32}$/;

let currencies: Currency[] = [];
// Which currency commands the running Twitch bot was built with.
let builtCommandSignature = "";
const lastWatchAward = new Map<number, number>();
let watchTimer: ReturnType<typeof setInterval> | undefined;

function toCurrency(row: any): Currency {
    return {
        id: Number(row.id),
        key: String(row.key),
        name: String(row.name),
        command: row.command ? String(row.command) : null,
        enabled: Boolean(row.enabled),
        starting_balance: Number(row.starting_balance),
        per_message: Number(row.per_message),
        message_cooldown_seconds: Number(row.message_cooldown_seconds),
        message_rewards_offline: Boolean(row.message_rewards_offline),
        per_watch_interval: Number(row.per_watch_interval),
        watch_interval_minutes: Number(row.watch_interval_minutes),
        rewards: row.rewards ?? {},
        allow_transfer: Boolean(row.allow_transfer),
    };
}

export function isStreamLive() {
    return Boolean(getCachedTwitchStream()?.id);
}

export function getCurrencies() {
    return currencies;
}

export function getEnabledCurrencies() {
    return currencies.filter(currency => currency.enabled);
}

/** Lookup by key, command, name (case-insensitive) or numeric id. */
export function findCurrency(identifier: string | number | undefined | null): Currency | undefined {
    const value = String(identifier ?? "").trim().toLowerCase();
    if (!value) return undefined;

    return currencies.find(currency =>
        currency.key === value
        || currency.command === value
        || currency.name.toLowerCase() === value
        || String(currency.id) === value,
    );
}

function notifyCurrencyChange() {
    getWebsocketServer()?.send("notify_currencies_update", {currencies});
}

function getCurrencyCommandSignature() {
    return getEnabledCurrencies()
        .filter(currency => currency.command)
        .map(currency => `${currency.id}:${currency.command}`)
        .join(",");
}

export function markCurrencyCommandsBuilt() {
    builtCommandSignature = getCurrencyCommandSignature();
}

/** Reconnecting the chat bot is expensive - only do it when commands changed. */
async function reloadTwitchCommands() {
    if (getCurrencyCommandSignature() === builtCommandSignature) return;

    try {
        await getTwitchClient()?.reloadCommands();
    } catch (error) {
        logWarn("failed to reload twitch commands after currency change");
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    }
}

/** Reload money systems from the database (e.g. after a restore) and update chat commands. */
export async function reloadCurrencies() {
    lastWatchAward.clear();
    await loadCurrencies();
    await reloadTwitchCommands();
}

export async function loadCurrencies() {
    if (!isDatabaseReady()) {
        currencies = [];
        return currencies;
    }

    const rows = await query("SELECT * FROM currencies ORDER BY id");
    currencies = rows.map(toCurrency);
    notifyCurrencyChange();

    return currencies;
}

function toNonNegativeInt(value: any, field: string, fallback: number) {
    if (value === undefined || value === null || value === "") return fallback;

    const number = Number(value);

    if (!Number.isFinite(number) || number < 0) {
        throw new Error(`${field} must be a positive number`);
    }

    return Math.floor(number);
}

function normalizeRewards(value: any): CurrencyRewards {
    const rewards: CurrencyRewards = {};

    for (const key of REWARD_KEYS) {
        const amount = toNonNegativeInt(value?.[key], `rewards.${key}`, 0);
        if (amount > 0) rewards[key] = amount;
    }

    return rewards;
}

export async function saveCurrency(data: any): Promise<Currency> {
    const existing = data?.id ? currencies.find(currency => currency.id === Number(data.id)) : undefined;
    const key = String(data?.key ?? existing?.key ?? "").trim().toLowerCase();
    const name = String(data?.name ?? existing?.name ?? "").trim();
    const rawCommand = data?.command === undefined ? existing?.command : data.command;
    const command = String(rawCommand ?? "").trim().toLowerCase().replace(/^!/, "") || null;

    if (!CURRENCY_KEY_PATTERN.test(key)) {
        throw new Error("key may only contain a-z, 0-9 and _ (max 32 characters)");
    }

    if (!name) throw new Error("name is required");

    if (command && !CURRENCY_KEY_PATTERN.test(command)) {
        throw new Error("command may only contain a-z, 0-9 and _ (max 32 characters)");
    }

    const values = [
        key,
        name,
        command,
        data?.enabled ?? existing?.enabled ?? true,
        toNonNegativeInt(data?.starting_balance, "starting_balance", existing?.starting_balance ?? 0),
        toNonNegativeInt(data?.per_message, "per_message", existing?.per_message ?? 0),
        toNonNegativeInt(data?.message_cooldown_seconds, "message_cooldown_seconds", existing?.message_cooldown_seconds ?? 60),
        data?.message_rewards_offline ?? existing?.message_rewards_offline ?? false,
        toNonNegativeInt(data?.per_watch_interval, "per_watch_interval", existing?.per_watch_interval ?? 0),
        Math.max(1, toNonNegativeInt(data?.watch_interval_minutes, "watch_interval_minutes", existing?.watch_interval_minutes ?? 10)),
        JSON.stringify(normalizeRewards(data?.rewards ?? existing?.rewards)),
        data?.allow_transfer ?? existing?.allow_transfer ?? true,
    ];

    let row: any;

    try {
        if (existing) {
            row = await queryOne(`
                UPDATE currencies SET
                    key = $1, name = $2, command = $3, enabled = $4, starting_balance = $5,
                    per_message = $6, message_cooldown_seconds = $7, message_rewards_offline = $8,
                    per_watch_interval = $9, watch_interval_minutes = $10, rewards = $11::jsonb,
                    allow_transfer = $12, updated_at = now()
                WHERE id = $13
                RETURNING *
            `, [...values, existing.id]);
        } else {
            row = await queryOne(`
                INSERT INTO currencies (
                    key, name, command, enabled, starting_balance, per_message, message_cooldown_seconds,
                    message_rewards_offline, per_watch_interval, watch_interval_minutes, rewards, allow_transfer
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
                RETURNING *
            `, values);
        }
    } catch (error: any) {
        if (error?.code === "23505") {
            throw new Error("a money system with this key or command already exists");
        }
        throw error;
    }

    await loadCurrencies();
    await reloadTwitchCommands();

    logRegular(`saved money system ${key}`);
    return toCurrency(row);
}

export async function deleteCurrency(id: number) {
    await query("DELETE FROM currencies WHERE id = $1", [id]);
    lastWatchAward.delete(id);
    await loadCurrencies();
    await reloadTwitchCommands();
}

// --- balances ---------------------------------------------------------------

type Queryable = Pick<PoolClient, "query">;

async function run<T = any>(client: Queryable | undefined, text: string, values: any[]): Promise<T[]> {
    if (client) {
        return (await client.query(text, values)).rows as T[];
    }

    return query(text, values);
}

async function logTransaction(client: Queryable | undefined, userId: string, currency: Currency, delta: number, balanceAfter: number, reason: string) {
    if (delta === 0) return;

    await run(client, `
        INSERT INTO currency_transactions (user_id, currency_id, delta, balance_after, reason)
        VALUES ($1, $2, $3, $4, $5)
    `, [userId, currency.id, delta, balanceAfter, reason.slice(0, 200)]);
}

/** Make sure the balance row exists (with the starting balance). */
async function ensureBalance(client: Queryable | undefined, userId: string, currency: Currency) {
    await run(client, `
        INSERT INTO balances (user_id, currency_id, balance)
        VALUES ($1, $2, $3)
        ON CONFLICT (user_id, currency_id) DO NOTHING
    `, [userId, currency.id, currency.starting_balance]);
}

export async function getBalance(userId: string, currency: Currency): Promise<number> {
    const row = await queryOne<{ balance: number }>(
        "SELECT balance FROM balances WHERE user_id = $1 AND currency_id = $2",
        [userId, currency.id],
    );

    return row ? Number(row.balance) : currency.starting_balance;
}

/**
 * Adds (positive) or removes (negative) currency. Removing never goes below 0.
 */
export async function adjustBalance(
    user: UserIdentity,
    currency: Currency,
    delta: number,
    reason: string,
    client?: Queryable,
): Promise<BalanceResult> {
    const amount = Math.trunc(Number(delta));
    if (!Number.isFinite(amount)) return {success: false, balance: 0, reason: "invalid_amount"};

    await upsertUser(user, client);

    const rows = await run<{ balance: number; previous: number }>(client, `
        WITH previous AS (
            SELECT balance FROM balances WHERE user_id = $1 AND currency_id = $2
        )
        INSERT INTO balances (user_id, currency_id, balance)
        VALUES ($1, $2, GREATEST(0, $3::bigint + $4::bigint))
        ON CONFLICT (user_id, currency_id) DO UPDATE SET balance = GREATEST(0, balances.balance + $4::bigint)
        RETURNING balance, COALESCE((SELECT balance FROM previous), $3::bigint) AS previous
    `, [user.id, currency.id, currency.starting_balance, amount]);

    const balance = Number(rows[0].balance);
    const previousBalance = Number(rows[0].previous);
    await logTransaction(client, user.id, currency, balance - previousBalance, balance, reason);
    notifyUsersChanged(user.id);

    // Inside a transaction (client) the caller fires the events after commit.
    if (!client) void emitCurrencyChanged(user, currency, previousBalance, balance, reason);

    return {success: true, balance, previous_balance: previousBalance};
}

export async function setBalance(user: UserIdentity, currency: Currency, value: number, reason: string): Promise<BalanceResult> {
    const amount = Math.max(0, Math.trunc(Number(value)));
    if (!Number.isFinite(amount)) return {success: false, balance: 0, reason: "invalid_amount"};

    const result = await withTransaction(async client => {
        await upsertUser(user, client);
        await ensureBalance(client, user.id, currency);

        const previous = await client.query(
            "SELECT balance FROM balances WHERE user_id = $1 AND currency_id = $2 FOR UPDATE",
            [user.id, currency.id],
        );
        await client.query(
            "UPDATE balances SET balance = $3 WHERE user_id = $1 AND currency_id = $2",
            [user.id, currency.id, amount],
        );

        await logTransaction(client, user.id, currency, amount - Number(previous.rows[0].balance), amount, reason);
        notifyUsersChanged(user.id);
        return {success: true, balance: amount, previous_balance: Number(previous.rows[0].balance)};
    });

    void emitCurrencyChanged(user, currency, result.previous_balance ?? amount, amount, reason);
    return result;
}

/** Removes `amount` only when the user can afford it. */
export async function spendBalance(
    user: UserIdentity,
    currency: Currency,
    amount: number,
    reason: string,
    client?: Queryable,
): Promise<BalanceResult> {
    const value = Math.trunc(Number(amount));
    if (!Number.isFinite(value) || value <= 0) return {success: false, balance: 0, reason: "invalid_amount"};

    await upsertUser(user, client);
    await ensureBalance(client, user.id, currency);

    const rows = await run<{ balance: number }>(client, `
        UPDATE balances SET balance = balance - $3
        WHERE user_id = $1 AND currency_id = $2 AND balance >= $3
        RETURNING balance
    `, [user.id, currency.id, value]);

    if (!rows.length) {
        const balance = await run<{ balance: number }>(client,
            "SELECT balance FROM balances WHERE user_id = $1 AND currency_id = $2",
            [user.id, currency.id],
        );
        return {success: false, balance: Number(balance[0]?.balance ?? 0), reason: "insufficient_funds"};
    }

    const balance = Number(rows[0].balance);
    await logTransaction(client, user.id, currency, -value, balance, reason);
    notifyUsersChanged(user.id);

    if (!client) {
        void emitCurrencySpent(user, currency, value, balance, reason);
        void emitCurrencyChanged(user, currency, balance + value, balance, reason);
    }

    return {success: true, balance, previous_balance: balance + value};
}

export async function transferBalance(
    from: UserIdentity,
    to: UserIdentity,
    currency: Currency,
    amount: number,
    options: { ignoreTransferSetting?: boolean } = {},
): Promise<BalanceResult & { target_balance?: number }> {
    if (!currency.allow_transfer && !options.ignoreTransferSetting) {
        return {success: false, balance: 0, reason: "transfer_disabled"};
    }

    if (from.id === to.id) return {success: false, balance: 0, reason: "same_user"};

    const value = Math.trunc(Number(amount));
    if (!Number.isFinite(value) || value <= 0) return {success: false, balance: 0, reason: "invalid_amount"};

    const result: BalanceResult & { target_balance?: number; target_previous?: number } = await withTransaction(async client => {
        const spent = await spendBalance(from, currency, value, `transfer to ${to.login || to.id}`, client);
        if (!spent.success) return spent;

        const received = await adjustBalance(to, currency, value, `transfer from ${from.login || from.id}`, client);
        return {...spent, target_balance: received.balance, target_previous: received.previous_balance};
    });

    if (result.success && result.target_balance !== undefined) {
        void emitCurrencyTransfer(from, to, currency, value, result.balance, result.target_balance);
        void emitCurrencyChanged(from, currency, result.balance + value, result.balance, `transfer to ${to.login || to.id}`);
        void emitCurrencyChanged(to, currency, result.target_previous ?? result.target_balance - value, result.target_balance, `transfer from ${from.login || from.id}`);
    }

    const {target_previous, ...publicResult} = result;
    return publicResult;
}

export async function getTopBalances(currency: Currency, limit = 10) {
    return query(`
        SELECT u.id, u.login, u.display_name, b.balance
        FROM balances b
        JOIN users u ON u.id = b.user_id
        WHERE b.currency_id = $1
        ORDER BY b.balance DESC, u.login
        LIMIT $2
    `, [currency.id, Math.max(1, Math.min(100, limit))]);
}

// --- automatic rewards ------------------------------------------------------

export async function awardMessageRewards(userId: string) {
    const live = isStreamLive();

    for (const currency of getEnabledCurrencies()) {
        if (currency.per_message <= 0) continue;
        if (!live && !currency.message_rewards_offline) continue;

        await query(`
            INSERT INTO balances (user_id, currency_id, balance, last_message_reward_at)
            VALUES ($1, $2, $3::bigint + $4::bigint, now())
            ON CONFLICT (user_id, currency_id) DO UPDATE
                SET balance = balances.balance + $4::bigint, last_message_reward_at = now()
                WHERE balances.last_message_reward_at IS NULL
                   OR balances.last_message_reward_at <= now() - make_interval(secs => $5)
        `, [userId, currency.id, currency.starting_balance, currency.per_message, currency.message_cooldown_seconds]);
    }

    notifyUsersChanged(userId);
}

export type RewardEvent =
    | { type: "follow" }
    | { type: "sub"; tier: number }
    | { type: "gift_sub"; tier: number; count: number }
    | { type: "bits"; bits: number }
    | { type: "raid"; viewers: number };

function getRewardAmount(currency: Currency, event: RewardEvent) {
    const rewards = currency.rewards ?? {};
    const tier = "tier" in event ? Math.min(3, Math.max(1, event.tier || 1)) : 1;

    switch (event.type) {
        case "follow":
            return rewards.follow ?? 0;
        case "sub":
            return (rewards.sub ?? 0) * tier;
        case "gift_sub":
            return (rewards.gift_sub ?? 0) * tier * Math.max(1, event.count);
        case "bits":
            return Math.floor(((rewards.bits_per_100 ?? 0) * Math.max(0, event.bits)) / 100);
        case "raid":
            return (rewards.raid ?? 0) + (rewards.raid_per_viewer ?? 0) * Math.max(0, event.viewers);
    }
}

/** Never throws - Twitch event handling must continue even if the DB is down. */
export async function awardEventRewards(user: Partial<UserIdentity>, event: RewardEvent) {
    if (!isDatabaseReady() || !user.id) return;

    const rewarded = getEnabledCurrencies()
        .map(currency => ({currency, amount: getRewardAmount(currency, event)}))
        .filter(entry => entry.amount > 0);

    if (!rewarded.length) return;

    try {
        // Store the user first so event_user_new reports where they came from.
        await upsertUser(user as UserIdentity, undefined, "twitch_event");
    } catch (error) {
        logWarn(`failed to store user ${user.login || user.id} for ${event.type} reward`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        return;
    }

    for (const {currency, amount} of rewarded) {
        try {
            const result = await adjustBalance(user as UserIdentity, currency, amount, `${event.type} reward`);
            void emitCurrencyReward(user as UserIdentity, currency, event.type, amount, result.balance);
            logRegular(`${currency.key}: +${amount} for ${user.login || user.id} (${event.type})`);
        } catch (error) {
            logWarn(`failed to award ${currency.key} for ${event.type}`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }
}

export function parseSubTier(plan: any): number {
    const value = String(plan ?? "").toLowerCase();
    if (value === "prime") return 1;

    const number = Number.parseInt(value, 10);
    if (!Number.isFinite(number)) return 1;

    // Twitch sends 1000 / 2000 / 3000.
    return number >= 1000 ? Math.round(number / 1000) : number;
}

export async function awardWatchTime(now = Date.now()) {
    if (!isDatabaseReady()) return;

    if (!isStreamLive()) {
        // Start counting again from the next stream start.
        lastWatchAward.clear();
        return;
    }

    const due = getEnabledCurrencies().filter(currency => {
        if (currency.per_watch_interval <= 0) return false;

        const last = lastWatchAward.get(currency.id);

        if (last === undefined) {
            lastWatchAward.set(currency.id, now);
            return false;
        }

        return now - last >= currency.watch_interval_minutes * 60_000;
    });

    if (!due.length) return;

    const userList = getTwitchUserListPayload();
    const twitchClient = getTwitchClient();
    // The streamer group is the broadcaster itself.
    const viewers = [...userList.moderator, ...userList.vips, ...userList.normal]
        .filter(viewer => viewer.id && !twitchClient?.isOwnAuthUserId(viewer.id));

    for (const currency of due) {
        lastWatchAward.set(currency.id, now);
    }

    if (!viewers.length) return;

    try {
        const newUserIds = await withTransaction(async client => {
            const upserted = await client.query<{ id: string; inserted: boolean }>(`
                INSERT INTO users (id, login, display_name)
                SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
                ON CONFLICT (id) DO UPDATE
                    SET login = EXCLUDED.login, display_name = EXCLUDED.display_name, updated_at = now()
                RETURNING id, (xmax = 0) AS inserted
            `, [viewers.map(v => v.id), viewers.map(v => v.login), viewers.map(v => v.display_name || v.login)]);

            for (const currency of due) {
                await client.query(`
                    INSERT INTO balances (user_id, currency_id, balance)
                    SELECT id, $2, $3::bigint + $4::bigint FROM unnest($1::text[]) AS id
                    ON CONFLICT (user_id, currency_id) DO UPDATE SET balance = balances.balance + $4::bigint
                `, [viewers.map(v => v.id), currency.id, currency.starting_balance, currency.per_watch_interval]);
            }

            return upserted.rows.filter(row => row.inserted).map(row => row.id);
        });

        for (const id of newUserIds) {
            const viewer = viewers.find(entry => entry.id === id);
            if (viewer) void emitUserNew({id, login: viewer.login, display_name: viewer.display_name}, "watch_time");
        }

        notifyUsersChanged(...viewers.map(viewer => viewer.id));
        logRegular(`watch time rewards: ${due.map(c => `${c.key} +${c.per_watch_interval}`).join(", ")} for ${viewers.length} viewer(s)`);
    } catch (error) {
        logWarn("failed to award watch time rewards");
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    }
}

export function initCurrencies() {
    onDatabaseReady(async () => {
        await loadCurrencies();
        await reloadTwitchCommands();
    });

    if (!watchTimer) {
        watchTimer = setInterval(() => void awardWatchTime(), 60_000);
    }
}

// --- command costs ----------------------------------------------------------

export type CommandCost = { currency: string; amount: number };

export type ChargedCost = {
    currency: string;
    currency_name: string;
    amount: number;
    balance: number;
};

export type CommandCostResult =
    | { success: true; costs: ChargedCost[] }
    | { success: false; reason: "database_unavailable" | "unknown_currency" | "insufficient_funds"; cost?: ChargedCost };

/** Accepts `costs: [{currency, amount}]` or a single `cost: {currency, amount}`. */
export function normalizeCommandCosts(value: any): CommandCost[] {
    const list = Array.isArray(value) ? value : (value && typeof value === "object" ? [value] : []);
    const merged = new Map<string, number>();

    for (const entry of list) {
        const currency = String(entry?.currency ?? "").trim().toLowerCase();
        const amount = Math.trunc(Number(entry?.amount ?? 0));
        if (!currency || !Number.isFinite(amount) || amount <= 0) continue;
        merged.set(currency, (merged.get(currency) ?? 0) + amount);
    }

    return [...merged].map(([currency, amount]) => ({currency, amount}));
}

/**
 * Charges every cost or nothing. Disabled money systems are free.
 */
export async function chargeCommandCosts(user: UserIdentity, costs: CommandCost[], reason: string): Promise<CommandCostResult> {
    const resolved: { currency: Currency; amount: number }[] = [];

    for (const cost of costs) {
        const currency = findCurrency(cost.currency);
        if (!currency) return {success: false, reason: "unknown_currency"};
        if (currency.enabled) resolved.push({currency, amount: cost.amount});
    }

    if (!resolved.length) return {success: true, costs: []};
    if (!isDatabaseReady()) return {success: false, reason: "database_unavailable"};

    class InsufficientFunds extends Error {
        constructor(readonly cost: ChargedCost) {
            super("insufficient funds");
        }
    }

    try {
        const charged = await withTransaction(async client => {
            const result: ChargedCost[] = [];

            for (const {currency, amount} of resolved) {
                const spent = await spendBalance(user, currency, amount, reason, client);
                const entry = {currency: currency.key, currency_name: currency.name, amount, balance: spent.balance};

                // Throwing rolls back costs already taken in this transaction.
                if (!spent.success) throw new InsufficientFunds(entry);
                result.push(entry);
            }

            return result;
        });

        // Events only after the commit - a rolled back payment never happened.
        for (const cost of charged) {
            const currency = findCurrency(cost.currency);
            if (!currency) continue;
            void emitCurrencySpent(user, currency, cost.amount, cost.balance, reason);
            void emitCurrencyChanged(user, currency, cost.balance + cost.amount, cost.balance, reason);
        }

        return {success: true, costs: charged};
    } catch (error) {
        if (error instanceof InsufficientFunds) {
            return {success: false, reason: "insufficient_funds", cost: error.cost};
        }
        throw error;
    }
}
