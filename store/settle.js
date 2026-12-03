'use strict';
/**
 * Replaces the old blind "wait 50 seconds after the connection opens" with a readiness check:
 * wait until WhatsApp has stopped changing the credentials (no creds.update for `quietMs`, no save in
 * flight) AND creds.json on disk holds a completed link (account + me + registered).
 * Gives up after `maxMs` (callers then fall back to reading whatever is on disk, as before).
 *
 * `state` is shared with the creds.update handler: { lastUpdateAt: ms, pendingSaves: n }.
 */
const fs = require('fs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function credsLookComplete(credsPath) {
    try {
        const c = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        return !!(c && c.registered && c.account && c.me && c.me.id);
    } catch (_) { return false; }
}

async function waitForCredsSettled({ credsPath, state, quietMs, maxMs, pollMs = 250, isCancelled = () => false }) {
    const start = Date.now();
    state.lastUpdateAt = Math.max(state.lastUpdateAt || 0, start);   // the open event itself counts as activity
    while (Date.now() - start < maxMs) {
        if (isCancelled()) return { ok: false, reason: 'cancelled', waitedMs: Date.now() - start };
        const quiet = Date.now() - state.lastUpdateAt >= quietMs && !state.pendingSaves;
        if (quiet && credsLookComplete(credsPath)) return { ok: true, waitedMs: Date.now() - start };
        await sleep(pollMs);
    }
    return { ok: false, reason: 'max-wait', waitedMs: Date.now() - start };
}

module.exports = { waitForCredsSettled, credsLookComplete };
