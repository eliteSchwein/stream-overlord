import type {PoolClient} from "pg";
import {isDatabaseReady, query, queryOne, withTransaction} from "./DatabaseHelper";
import {awardMessageRewards} from "./CurrencyHelper";
import {notifyUserDeleted, notifyUsersChanged} from "./UserNotifyHelper";
import {emitUserFirstMessage, emitUserNew} from "./DatabaseEventHelper";
import {logRegular, logWarn} from "../LogHelper";
import {getCachedTwitchStream} from "../TwitchDataHelper";
import {triggerConfiguredEvent} from "../EventHelper";
import {hasAssetConfigContent} from "../AssetHelper";
import {getPrimaryChannel} from "../ConfigHelper";
import {getTwitchClient} from "../../App";

export type UserIdentity = {
    id: string;
    login?: string;
    display_name?: string;
};

export type UserAsset = {
    asset: string;
    enabled: boolean;
};

type Queryable = Pick<PoolClient, "query">;

/**
 * Stores/updates a user. Returns true when the user is new; then
 * event_user_new fires with `source` (chat, watch_time, twitch_event, lookup, admin, other).
 */
export async function upsertUser(user: UserIdentity, client?: Queryable, source = "other"): Promise<boolean> {
    const id = String(user.id ?? "").trim();
    if (!id) throw new Error("user id is required");

    const login = String(user.login ?? "").trim().toLowerCase();
    const displayName = String(user.display_name ?? "").trim() || login;

    // Keep known names when only the id is known (e.g. macro called with an id).
    const sql = `
        INSERT INTO users (id, login, display_name)
        VALUES ($1, $2, $3)
        ON CONFLICT (id) DO UPDATE SET
            login = COALESCE(NULLIF(EXCLUDED.login, ''), users.login),
            display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), users.display_name),
            updated_at = CASE
                WHEN users.login IS DISTINCT FROM COALESCE(NULLIF(EXCLUDED.login, ''), users.login)
                  OR users.display_name IS DISTINCT FROM COALESCE(NULLIF(EXCLUDED.display_name, ''), users.display_name)
                THEN now() ELSE users.updated_at END
        RETURNING (xmax = 0) AS inserted
    `;

    const rows = client
        ? (await client.query(sql, [id, login, displayName])).rows
        : await query(sql, [id, login, displayName]);
    const inserted = rows[0]?.inserted === true;

    notifyUsersChanged(id);
    if (inserted) void emitUserNew({id, login, display_name: displayName}, source);

    return inserted;
}

/**
 * Resolves "@name", "name" or a numeric Twitch id to a user. Unknown logins are
 * looked up via the Twitch API and stored.
 */
export async function resolveUser(identifier: string | undefined | null): Promise<UserIdentity | undefined> {
    const value = String(identifier ?? "").trim().replace(/^@/, "");
    if (!value) return undefined;

    const known = await queryOne<UserIdentity>(
        "SELECT id, login, display_name FROM users WHERE id = $1 OR lower(login) = lower($1) ORDER BY (id = $1) DESC LIMIT 1",
        [value],
    );
    if (known) return known;

    const api = getTwitchClient()?.getBot()?.api;
    if (!api) return undefined;

    try {
        const user = /^\d+$/.test(value)
            ? await api.users.getUserById(value)
            : await api.users.getUserByName(value.toLowerCase());

        if (!user) return undefined;

        const identity = {id: user.id, login: user.name, display_name: user.displayName};
        await upsertUser(identity, undefined, "lookup");
        return identity;
    } catch (error) {
        logWarn(`twitch user lookup failed for ${value}`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        return undefined;
    }
}

// --- chat message tracking --------------------------------------------------

async function playUserAssets(user: UserIdentity, variables: Record<string, any>) {
    const settings = await queryOne<{ assets_enabled: boolean }>(
        "SELECT assets_enabled FROM users WHERE id = $1",
        [user.id],
    );

    if (!settings?.assets_enabled) return;

    const assets = (await query<{ asset: string }>(
        "SELECT asset FROM user_assets WHERE user_id = $1 AND enabled ORDER BY position, id",
        [user.id],
    )).map(row => row.asset).filter(asset => hasAssetConfigContent(asset));

    // All enabled assets, in the configured order.
    for (const asset of assets) {
        logRegular(`first message this stream from ${user.display_name || user.login}: play ${asset}`);
        await triggerConfiguredEvent(asset, variables, `Greeting: ${user.display_name || user.login}`);
    }
}

/**
 * Called for every chat message in the primary channel. Never throws.
 */
export async function trackChatMessage(event: any) {
    if (!isDatabaseReady()) return;

    const userId = String(event?.chatterId ?? "");
    if (!userId) return;

    // Ignore the bot accounts.
    if (getTwitchClient()?.isOwnAuthUserId(userId)) return;

    // Shared chat: messages that originate from another channel.
    const sourceBroadcasterId = event?.sourceBroadcasterId ? String(event.sourceBroadcasterId) : "";
    if (sourceBroadcasterId && sourceBroadcasterId !== String(getPrimaryChannel()?.id ?? "")) return;

    const user: UserIdentity = {
        id: userId,
        login: String(event.chatterName ?? ""),
        display_name: String(event.chatterDisplayName ?? event.chatterName ?? ""),
    };

    try {
        const isNewUser = await upsertUser(user, undefined, "chat");
        const counted = await queryOne<{ message_count: number }>(
            "UPDATE users SET message_count = message_count + 1, last_seen_at = now() WHERE id = $1 RETURNING message_count",
            [userId],
        );

        await awardMessageRewards(userId);

        const streamId = getCachedTwitchStream()?.id ? String(getCachedTwitchStream().id) : "";
        if (!streamId) return;

        // Atomic "first message in this stream" check, also survives restarts.
        const firstMessage = await queryOne(
            `UPDATE users SET last_greeted_stream_id = $2
             WHERE id = $1 AND last_greeted_stream_id IS DISTINCT FROM $2
             RETURNING id`,
            [userId, streamId],
        );

        if (!firstMessage) return;

        // Fires for everybody; the personal greeting assets below are separate.
        void emitUserFirstMessage(user, {
            messageId: String(event.messageId ?? ""),
            messageText: String(event.messageText ?? ""),
            messageCount: Number(counted?.message_count ?? 1),
            isNewUser,
        });

        await playUserAssets(user, {
            userId,
            userName: user.login,
            userDisplayName: user.display_name,
            chatterId: userId,
            chatterName: user.login,
            chatterDisplayName: user.display_name,
            messageId: String(event.messageId ?? ""),
            messageText: String(event.messageText ?? ""),
            event: {
                userId,
                userName: user.login,
                userDisplayName: user.display_name,
                messageText: String(event.messageText ?? ""),
            },
        });
    } catch (error) {
        logWarn("failed to track chat message in user database");
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    }
}

// --- admin ------------------------------------------------------------------

export async function listUsers(options: { search?: string; limit?: number; offset?: number; sort?: string }) {
    const search = String(options.search ?? "").trim().replace(/^@/, "");
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
    const offset = Math.max(0, Number(options.offset) || 0);
    const order = options.sort === "messages"
        ? "u.message_count DESC"
        : options.sort === "name"
            ? "lower(u.display_name)"
            : "u.last_seen_at DESC";

    const where = search
        ? "WHERE u.id = $3 OR u.login ILIKE '%' || $3 || '%' OR u.display_name ILIKE '%' || $3 || '%'"
        : "";
    const params: any[] = [limit, offset];
    if (search) params.push(search);

    const rows = await query(`
        SELECT u.id, u.login, u.display_name, u.message_count, u.assets_enabled, u.last_seen_at, u.first_seen_at,
               (SELECT count(*) FROM user_assets a WHERE a.user_id = u.id)::int AS asset_count,
               COALESCE((
                   SELECT jsonb_object_agg(c.key, b.balance)
                   FROM balances b JOIN currencies c ON c.id = b.currency_id
                   WHERE b.user_id = u.id
               ), '{}'::jsonb) AS balances,
               count(*) OVER () AS total
        FROM users u
        ${where}
        ORDER BY ${order}
        LIMIT $1 OFFSET $2
    `, params);

    return {
        total: rows.length ? Number(rows[0].total) : 0,
        users: rows.map(({total, ...user}) => user),
    };
}

export async function getUserDetail(id: string) {
    const user = await queryOne("SELECT * FROM users WHERE id = $1", [id]);
    if (!user) return undefined;

    const [assets, balances, transactions] = await Promise.all([
        query("SELECT asset, enabled FROM user_assets WHERE user_id = $1 ORDER BY position, id", [id]),
        query(`
            SELECT c.id AS currency_id, c.key, c.name, COALESCE(b.balance, c.starting_balance) AS balance
            FROM currencies c
            LEFT JOIN balances b ON b.currency_id = c.id AND b.user_id = $1
            ORDER BY c.id
        `, [id]),
        query(`
            SELECT t.id, c.key, t.delta, t.balance_after, t.reason, t.created_at
            FROM currency_transactions t JOIN currencies c ON c.id = t.currency_id
            WHERE t.user_id = $1
            ORDER BY t.created_at DESC
            LIMIT 50
        `, [id]),
    ]);

    return {user, assets, balances, transactions};
}

export async function updateUser(id: string, data: any) {
    const assets: UserAsset[] | undefined = Array.isArray(data?.assets)
        ? data.assets
            .map((entry: any) => typeof entry === "string"
                ? {asset: entry, enabled: true}
                : {asset: String(entry?.asset ?? "").trim(), enabled: entry?.enabled !== false})
            .filter((entry: UserAsset) => entry.asset)
        : undefined;

    await withTransaction(async client => {
        const updated = await client.query(`
            UPDATE users SET
                notes = COALESCE($2, notes),
                assets_enabled = COALESCE($3, assets_enabled),
                updated_at = now()
            WHERE id = $1
        `, [
            id,
            data?.notes === undefined ? null : String(data.notes),
            data?.assets_enabled === undefined ? null : Boolean(data.assets_enabled),
        ]);

        if (!updated.rowCount) throw new Error("user not found");

        if (assets) {
            await client.query("DELETE FROM user_assets WHERE user_id = $1", [id]);

            const seen = new Set<string>();
            let position = 0;

            for (const entry of assets) {
                if (seen.has(entry.asset)) continue;
                seen.add(entry.asset);

                await client.query(
                    "INSERT INTO user_assets (user_id, asset, enabled, position) VALUES ($1, $2, $3, $4)",
                    [id, entry.asset, entry.enabled, position++],
                );
            }
        }
    });

    notifyUsersChanged(id);
    return getUserDetail(id);
}

export async function deleteUser(id: string) {
    await query("DELETE FROM users WHERE id = $1", [id]);
    notifyUserDeleted(id);
}

/** Forget who was greeted in the current stream, so assets play again. */
export async function resetGreetings() {
    await query("UPDATE users SET last_greeted_stream_id = NULL WHERE last_greeted_stream_id IS NOT NULL");
}

