import getWebsocketServer from "../../App";

/**
 * Collects user changes and sends them as one batched event, because chat
 * messages and watch time rewards change users constantly.
 *
 * notify_users_changed: {changed: string[], deleted: string[], reset?: true}
 * `reset` means everything may have changed (e.g. after a database restore).
 */
const FLUSH_DELAY_MS = 1_000;

const changed = new Set<string>();
const deleted = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleFlush() {
    if (flushTimer) return;

    flushTimer = setTimeout(() => {
        flushTimer = undefined;
        if (!changed.size && !deleted.size) return;

        const payload = {changed: [...changed], deleted: [...deleted]};
        changed.clear();
        deleted.clear();

        getWebsocketServer()?.send("notify_users_changed", payload);
    }, FLUSH_DELAY_MS);
}

export function notifyUsersChanged(...ids: Array<string | undefined | null>) {
    for (const id of ids) {
        if (id) changed.add(String(id));
    }
    scheduleFlush();
}

export function notifyUsersReset() {
    if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
    }
    changed.clear();
    deleted.clear();
    getWebsocketServer()?.send("notify_users_changed", {changed: [], deleted: [], reset: true});
}

export function notifyUserDeleted(id: string) {
    changed.delete(id);
    deleted.add(id);
    scheduleFlush();
}
