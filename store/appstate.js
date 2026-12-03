'use strict';

/**
 * App-state budget gate.
 *
 * WhatsApp app-state (the chat/contact/label sync state) is the only part of a
 * session that is *irreplaceable* — see APPSTATE_SPACE.md. It is also the only
 * part whose size scales with how many chats the account has (~105 bytes per
 * chat record, measured). So instead of storing all of it or none of it, we
 * measure it at pairing time and only store it when it fits a byte budget.
 *
 * Design rules (do not "optimise" these away):
 *
 *  1. MEASURE AT INGEST, DECIDE AT INGEST. Never sweep the DB afterwards. A
 *     cleanup job that deletes rows under a running bot makes it fail mid-restore
 *     ("failed to find key") on a session that worked a second ago — a worse
 *     failure than never having stored the keys.
 *
 *  2. ALL OR NOTHING. `app-state-sync-key` without `app-state-sync-version` is
 *     strictly worse than neither: the LTHash chain can't be reconciled and the
 *     bot dies with "Invalid patch mac". We keep both or drop both.
 *
 *  3. WHAT SURVIVES A SKIP. Messages, sending, mark-read receipts, and
 *     delete-for-everyone all work without app-state. What stops working is the
 *     `chatModify()` family: archive, pin, mute, star, labels, mark-unread,
 *     disable-link-previews. So a skipped session is a *feature cut*, not a
 *     broken session.
 *
 *  4. BUDGET IN BYTES, NOT CHAT COUNT. Bytes are what we actually pay. Chat
 *     count is only a proxy and drifts as the account grows.
 */

// The two key families that make up app-state. Longest first: 'app-state-sync-key'
// is a prefix of nothing, but 'sender-key' vs 'sender-key-memory' shows why order
// matters elsewhere — parseKeyFilename() handles that; here we compare exact types.
const APP_STATE_TYPES = new Set(['app-state-sync-key', 'app-state-sync-version']);

/** Approximate chats represented by N bytes of app-state (105 B/record, measured). */
function estimateChats(bytes) {
    return Math.round(bytes / 105);
}

/** Human size for logs: 88 KB, 1.2 MB. */
function human(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Measure and decide. Pure function, no I/O — trivially unit-testable.
 *
 * @param {Array<{type:string, value:string}>} sessionKeys  from harvestSnapshot()
 * @param {number} budgetBytes  APP_STATE_BUDGET (0 = never store, Infinity = always)
 * @returns {{bytes:number, status:'stored'|'skipped', budget:number, chatsApprox:number, reason?:string}}
 */
function measureAppState(sessionKeys, budgetBytes) {
    const rows = (sessionKeys || []).filter((r) => r && APP_STATE_TYPES.has(r.type));
    const bytes = rows.reduce((n, r) => n + Buffer.byteLength(String(r.value || '')), 0);
    const chatsApprox = estimateChats(bytes);
    const base = { bytes, budget: budgetBytes, chatsApprox };

    if (rows.length === 0) {
        return { ...base, status: 'skipped', reason: 'no app-state rows in snapshot' };
    }
    if (!(budgetBytes > 0)) {
        return { ...base, status: 'skipped', reason: 'budget disabled (0)' };
    }
    if (bytes > budgetBytes) {
        return {
            ...base,
            status: 'skipped',
            reason: `exceeded storage budget (${human(bytes)} > ${human(budgetBytes)})`,
        };
    }
    return { ...base, status: 'stored' };
}

/**
 * Strip app-state rows out of a snapshot when they don't fit. Returns a NEW
 * snapshot object; the input is not mutated (callers reuse it for the local
 * creds blob path).
 *
 * `version` is bumped to 2 so the receiving end can tell "measured and skipped"
 * apart from "old server that never had app-state".
 */
function applyAppStateBudget(snapshot, decision) {
    if (!snapshot || decision.status === 'stored') return { snapshot, skipped: 0 };
    const keys = Array.isArray(snapshot.sessionKeys) ? snapshot.sessionKeys : [];
    const kept = keys.filter((r) => !APP_STATE_TYPES.has(r && r.type));
    const skipped = keys.length - kept.length;
    return {
        snapshot: { ...snapshot, version: 2, sessionKeys: kept, appState: { status: 'skipped', bytes: decision.bytes, budget: decision.budget } },
        skipped,
    };
}

module.exports = { measureAppState, applyAppStateBudget, estimateChats, human, APP_STATE_TYPES };
