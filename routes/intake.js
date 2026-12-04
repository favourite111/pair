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
 *   - the all-in-one v2 multi-file bundle (creds + app-state-sync-key/version +
 *     device-list + identity-key), gzip+b64 behind the prefix — byte-identical to
 *     native pairing, so a handle minted here loads exactly like a local one.
 *   - app-state rows are ALSO mirrored into june_keys via saveKeys() (the budget
 *     vault), so the bot can still do the chatModify() family (archive/pin/mute/
 *     star/labels) even if it restores without app-state.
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

// Key types that go into the all-in-one v2 bundle (mirrors the gifted server's
// bundle). pre-key / session / sender-key are deliberately excluded — bots
// rebuild those from the creds seed (the static-blob contract).
const BUNDLE_KEY_TYPES = new Set(['app-state-sync-key', 'app-state-sync-version', 'device-list', 'identity-key']);

// Reverse of parseKeyFilename's id decode → reconstruct the on-disk filename.
function encodeKeyFilename(type, id) {
    return `${type}-${String(id).replace(/:/g, '-').replace(/\//g, '__')}.json`;
}

// Build the same v2 multi-file bundle the native pairing path produces.
function buildIntakeBundle(credsValue, keyRows) {
    const files = { 'creds.json': JSON.parse(credsValue) };
    for (const r of keyRows) {
        try { files[encodeKeyFilename(r.type, r.id)] = JSON.parse(r.value); } catch (_) {}
    }
    return { v: 2, files };
}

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
            if (!row || !BUNDLE_KEY_TYPES.has(row.type)) continue;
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
        // Store the same all-in-one v2 multi-file bundle the native pairing path
        // produces (creds + app-state-sync-key/version + device-list + identity-key),
        // so a handle minted here loads exactly like a local one in SUBZERO.
        const bundle = buildIntakeBundle(credsRow.value, appRows);
        const b64data = zlib.gzipSync(JSON.stringify(bundle)).toString('base64');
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
