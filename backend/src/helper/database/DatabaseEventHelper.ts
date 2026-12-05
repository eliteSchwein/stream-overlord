import {AsyncLocalStorage} from "node:async_hooks";
import {logWarn} from "../LogHelper";
import {triggerConfiguredEvent} from "../EventHelper";
import {queryOne} from "./DatabaseHelper";

/**
 * Configured events for the user database and money systems:
 *
 *   event_user_new              user stored for the first time (source: chat, watch_time, twitch_event, lookup, admin)
 *   event_user_first_message    first chat message of a user in the current stream
 *   event_currency_changed      any balance change (not per-message / watch-time rewards)
 *   event_currency_spent        currency spent (command costs, macro "spend")
 *   event_currency_transfer     currency given from one user to another
 *   event_currency_reward       reward for a Twitch event (follow, sub, bits, ...)
 */

type UserLike = { id: string; login?: string; display_name?: string };
type CurrencyLike = { key: string; name: string };

// Currency changes made by a macro that a currency event started must not
// start currency events again, otherwise "on change -> add" loops forever.
const silentCurrencyEvents = new AsyncLocalStorage<boolean>();

export function runWithoutCurrencyEvents<T>(callback: () => Promise<T>): Promise<T> {
    return silentCurrencyEvents.run(true, callback);
}

function currencyEventsSilenced() {
    return silentCurrencyEvents.getStore() === true;
}

async function withNames(user: UserLike): Promise<Required<UserLike>> {
    if (user.login && user.display_name) return user as Required<UserLike>;

    try {
        const stored = await queryOne<{ login: string; display_name: string }>(
            "SELECT login, display_name FROM users WHERE id = $1",
            [user.id],
        );
        return {
            id: user.id,
            login: user.login || stored?.login || "",
            display_name: user.display_name || stored?.display_name || user.login || stored?.login || "",
        };
    } catch {
        return {id: user.id, login: user.login ?? "", display_name: user.display_name ?? user.login ?? ""};
    }
}

function userVariables(user: Required<UserLike>, prefix = "user") {
    return {
        [`${prefix}Id`]: user.id,
        [`${prefix}Name`]: user.login,
        [`${prefix}DisplayName`]: user.display_name,
    };
}

function fire(configName: string, variables: Record<string, any>, label: string) {
    const payload = {...variables, event: {...variables}};

    // Never block or break the database operation that caused the event.
    void triggerConfiguredEvent(configName, payload, label).catch(error => {
        logWarn(`${configName} failed`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    });
}

// --- user ---------------------------------------------------------------------

export async function emitUserNew(user: UserLike, source: string) {
    const named = await withNames(user);
    fire("event_user_new", {...userVariables(named), source}, `New user: ${named.display_name || named.id}`);
}

export async function emitUserFirstMessage(user: UserLike, data: {
    messageId: string;
    messageText: string;
    messageCount: number;
    isNewUser: boolean;
}) {
    const named = await withNames(user);
    fire("event_user_first_message", {...userVariables(named), ...data}, `First message: ${named.display_name || named.id}`);
}

// --- currency -----------------------------------------------------------------

function currencyVariables(currency: CurrencyLike) {
    return {currency: currency.key, currencyName: currency.name, currencyEvent: true};
}

export async function emitCurrencyChanged(user: UserLike, currency: CurrencyLike, previousBalance: number, balance: number, reason: string) {
    if (currencyEventsSilenced() || previousBalance === balance) return;

    const named = await withNames(user);
    fire("event_currency_changed", {
        ...userVariables(named),
        ...currencyVariables(currency),
        amount: balance - previousBalance,
        balance,
        previousBalance,
        reason,
    }, `${currency.name}: ${named.display_name || named.id}`);
}

export async function emitCurrencySpent(user: UserLike, currency: CurrencyLike, amount: number, balance: number, reason: string) {
    if (currencyEventsSilenced() || amount <= 0) return;

    const named = await withNames(user);
    fire("event_currency_spent", {
        ...userVariables(named),
        ...currencyVariables(currency),
        amount,
        balance,
        previousBalance: balance + amount,
        reason,
    }, `${currency.name} spent: ${named.display_name || named.id}`);
}

export async function emitCurrencyTransfer(from: UserLike, to: UserLike, currency: CurrencyLike, amount: number, fromBalance: number, toBalance: number) {
    if (currencyEventsSilenced() || amount <= 0) return;

    const [fromNamed, toNamed] = await Promise.all([withNames(from), withNames(to)]);
    fire("event_currency_transfer", {
        // The sender is the "user" of the event (like for Twitch gift events).
        ...userVariables(fromNamed),
        ...userVariables(fromNamed, "from"),
        ...userVariables(toNamed, "to"),
        ...currencyVariables(currency),
        amount,
        fromBalance,
        toBalance,
    }, `${currency.name}: ${fromNamed.display_name} -> ${toNamed.display_name}`);
}

export async function emitCurrencyReward(user: UserLike, currency: CurrencyLike, rewardType: string, amount: number, balance: number) {
    if (currencyEventsSilenced() || amount <= 0) return;

    const named = await withNames(user);
    fire("event_currency_reward", {
        ...userVariables(named),
        ...currencyVariables(currency),
        rewardType,
        amount,
        balance,
    }, `${currency.name} reward: ${named.display_name || named.id}`);
}
