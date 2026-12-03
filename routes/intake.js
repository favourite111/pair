'use strict';

/**
 * Intake receiver — lets trusted external pairing sites (e.g. the Render
 * pair site) register freshly-linked sessions straight into this server's
 * vault, so every site in the fleet mints canonical JUNE-X~ handles from
 * the same database.
 *
 *   POST /intake/session
 *   Authorization: Bearer <INTAKE_KEY>   (env; receiver disabled if unset)
 *   { phone, label?, snapshot: { sessionCreds: [{ key: 'creds', value }], ... } }
 *   → { ok: true, handle: "JUNE-X~xxxxxx", token: "JUNE-X~xxxxxx" }
 *
 * What is stored:
 *   - the creds row, gzip+b64 behind the prefix — byte-identical to native
 *     pairing, so a handle minted here loads exactly like a local one
 *   - app-state rows (app-state-sync-key / app-state-sync-version), if the
 *     sending site included them. It only does when its APP_STATE_BUDGET gate
 *     said "stored", so an over-budget account arrives without them on purpose.
 *     They land in june_keys via saveKeys(); without them the bot still works,
 *     it just cannot do the chatModify() family (archive/pin/mute/star/labels).
 *   - pre-keys, session keys and sender keys are still NOT persisted: bots
 *     rebuild those from the creds seed (the static-blob contract).
 *
 * Snapshot version 2 = the sending site measures app-state and may deliberately
 * omit it. Version 1 (or absent) = it never had the feature. Both are accepted;
 * the response says which happened, so the sender can log it.
 */

const express = require('express');
const zlib = require('zlib');
const sessionStore = require('../store/sessionStore');   // called via the module so the backend can be stubbed/failed
const { SESSION_PREFIX, INTAKE_KEY } = require('../config');

const router = express.Router();

// In-memory rate limiter: 20 requests / hour / IP (intake is site-to-site).
const hits = new Map();
function limited(ip) {
    const now = Date.now();
    const windowStart = now - 3600000;
    const arr = (hits.get(ip) || []).filter((t) => t > windowStart);
    arr.push(now);
    hits.set(ip, arr);
    if (hits.size > 5000) hits.clear(); // crude GC; limiter resets
    return arr.length > 20;
}

router.post('/session', async (req, res) => {
    if (!INTAKE_KEY) {
        return res.status(503).json({ ok: false, error: 'intake_disabled', message: 'Intake is not configured on this server.' });
    }
    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${INTAKE_KEY}`) {
        return res.status(401).json({ ok: false, error: 'unauthorized', message: 'Bad intake key.' });
    }
    if (limited(req.ip)) {
        return res.status(429).json({ ok: false, error: 'rate_limited', message: 'Too many intake requests from this IP.' });
    }
    if (!sessionStore.isConfigured()) {
        return res.status(503).json({ ok: false, error: 'no_storage', message: 'Server has no session database configured.' });
    }

    const snap = req.body && req.body.snapshot;
    const credsRow =
        snap &&
        Array.isArray(snap.sessionCreds) &&
        snap.sessionCreds.find((r) => r && r.key === 'creds' && typeof r.value === 'string');
    if (!credsRow) {
        return res.status(400).json({ ok: false, error: 'bad_snapshot', message: 'snapshot.sessionCreds must include a creds row.' });
    }
    try {
        const creds = JSON.parse(credsRow.value);
        if (!creds || typeof creds !== 'object' || !creds.noiseKey) throw new Error('not a Baileys creds object');
    } catch (_) {
        return res.status(400).json({ ok: false, error: 'bad_creds', message: 'creds value is not valid WhatsApp credentials.' });
    }

    // ── app-state rows, if the sender kept them within its budget ──────────────
    // Validate before storing anything, so a malformed row can't half-write a session.
    const appRows = [];
    if (Array.isArray(snap.sessionKeys)) {
        for (const row of snap.sessionKeys) {
            if (!row || (row.type !== 'app-state-sync-key' && row.type !== 'app-state-sync-version')) continue;
            if (typeof row.id !== 'string' || typeof row.value !== 'string') {
                return res.status(400).json({ ok: false, error: 'bad_key_row', message: 'app-state rows need string id and value.' });
            }
            try {
                JSON.parse(row.value);
            } catch (_) {
                return res.status(400).json({ ok: false, error: 'bad_key_row', message: `app-state row ${row.type}/${row.id} is not valid JSON.` });
            }
            appRows.push({ type: row.type, id: row.id, value: row.value });
        }
    }

    try {
        const b64data = zlib.gzipSync(credsRow.value).toString('base64');
        const shortId = await sessionStore.saveSession(SESSION_PREFIX + b64data);
        const handle = `${SESSION_PREFIX}${shortId}`;

        let appStateStored = 0;
        if (appRows.length) {
            try {
                appStateStored = await sessionStore.saveKeys(shortId, appRows);
            } catch (keyErr) {
                // Never fail the intake over app-state: the handle is already valid and
                // the bot degrades to "no chatModify" rather than failing to load.
                console.error(`[intake] app-state save failed for ${handle}:`, keyErr.message);
            }
        }

        const appState = appStateStored > 0 ? 'stored' : 'none';
        console.log(`[intake] stored session → ${handle} · app-state ${appState}${appStateStored ? ` (${appStateStored} rows)` : ''}`);
        return res.json({ ok: true, handle, token: handle, appState, appStateRows: appStateStored });
    } catch (e) {
        console.error('[intake] store failed:', e.message);
        return res.status(500).json({ ok: false, error: 'store_failed', message: 'Could not store the session.' });
    }
});

module.exports = router;
