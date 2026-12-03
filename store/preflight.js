'use strict';

/**
 * Boot-time configuration guard.
 *
 * Everything here is a condition that would otherwise surface *after* a user has
 * already linked their WhatsApp — the most expensive possible moment to fail.
 * Better to shout at startup and refuse the work we know we cannot finish.
 */

const REVOKED_INTAKE_KEYS = new Set([
    // This value ships as config.js's intentional default (docs/INTAKE_KEY.md).
    // Kept here so the boot log tells you at a glance whether a server is running
    // the shared default or has been given its own key via env.
    'nNh7SQA0IeFb28NcaN3mRaW2G7F9Vi5mMdbKDIiK2Mk=',
]);

/**
 * @param {object} config  the config module
 * @param {object} store   the sessionStore module
 * @returns {{errors: string[], warnings: string[]}} errors = refuse pairing, warnings = loud only
 */
function checkConfig(config, store) {
    const errors = [];
    const warnings = [];

    // 1. storage — pairing cannot issue a session without it.
    //    A local-file fallback now covers the "no DATABASE_URL" case, so this only
    //    errors when even that could not be initialised.
    if (!store || typeof store.isConfigured !== 'function' || !store.isConfigured()) {
        errors.push(
            'No session storage: the local file fallback could not be initialised. ' +
            'Pairing is refused — set DATABASE_URL (postgres://… or mongodb+srv://…) and restart.'
        );
    } else {
        // Local-file fallback works, but it is not durable on hosts with an
        // ephemeral filesystem (a redeploy wipes it). Say so loudly at boot.
        const backend = typeof store.getBackend === 'function' ? store.getBackend() : null;
        if (backend === 'file') {
            warnings.push(
                'Storing sessions in a LOCAL FILE (no DATABASE_URL) — fine for testing, ' +
                'but ephemeral hosts lose sessions on redeploy. Set DATABASE_URL ' +
                '(mongodb+srv://… or postgresql://…) for production.'
            );
        }
    }

    // 2. session id length — generateShortId() throws on bad values, but only at
    //    the point of saving, i.e. after the link succeeds
    const rawLen = process.env.SESSION_ID_LENGTH;
    if (rawLen !== undefined && rawLen !== '') {
        const n = parseInt(rawLen, 10);
        if (!Number.isFinite(n) || n < 4 || n > 20) {
            errors.push(`SESSION_ID_LENGTH="${rawLen}" is invalid — must be 4–20 (default 6). Pairing is refused.`);
        }
    }

    // 3. app-state budget
    const budget = Number(config && config.APP_STATE_BUDGET);
    if (!Number.isFinite(budget) || budget < 0) {
        warnings.push(`APP_STATE_BUDGET="${config && config.APP_STATE_BUDGET}" is not a non-negative number — treating as 0 (never store app-state).`);
    } else if (budget > 0 && budget < 4096) {
        warnings.push(`APP_STATE_BUDGET=${budget} B is smaller than a single app-state key (~1 KB) — every session will skip app-state.`);
    }

    // 4. intake pairing — URL without key silently degrades to local storage
    const url = String((config && config.INTAKE_URL) || '').trim();
    const key = String((config && config.INTAKE_KEY) || '').trim();
    if (url && !key) {
        warnings.push('INTAKE_URL is set but INTAKE_KEY is empty — the vault will reject every push (401). Sessions fall back to local storage.');
    }
    if (key && !url) {
        warnings.push('INTAKE_KEY is set but INTAKE_URL is empty — nothing is pushed to a vault; handles stay local.');
    }
    if (key && REVOKED_INTAKE_KEYS.has(key)) {
        warnings.push(
            'INTAKE_KEY is the shared committed default (docs/INTAKE_KEY.md) — this is expected, ' +
            'but the value is public: set INTAKE_KEY in this environment to use a private key.'
        );
    }
    if (url && !/^https?:\/\//i.test(url)) {
        warnings.push(`INTAKE_URL="${url}" does not look like an http(s) URL.`);
    }

    // 5. session reply text / prefix sanity (cosmetic, but silent breakage otherwise)
    if (config && config.SESSION_PREFIX !== undefined && !String(config.SESSION_PREFIX).includes('~')) {
        warnings.push('SESSION_PREFIX has no "~" — getSession() resolves handles by dropping everything up to the first "~", so lookups may fail.');
    }

    return { errors, warnings };
}

/** Print the guard result. Returns true when pairing may proceed. */
function reportPreflight({ errors, warnings }, log = console) {
    for (const w of warnings) log.log(`⚠️  config: ${w}`);
    for (const e of errors) log.error(`❌ config: ${e}`);
    if (errors.length === 0) log.log('Config check: OK');
    return errors.length === 0;
}

module.exports = { checkConfig, reportPreflight, REVOKED_INTAKE_KEYS };
