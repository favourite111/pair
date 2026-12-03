'use strict';

/**
 * Debug reporter for the app-state budget gate.
 *
 * Console only. No files, no DB, no metrics endpoint — and nothing is printed at
 * all unless DEBUG=true. This is deliberate: production stays at exactly one log
 * line per pairing (store/pairlog.js), which is what makes the logs scannable.
 *
 * Output when DEBUG=true:
 *
 *   [app-state] {"appStateBytes":90112,"appStateStatus":"skipped","appStateBudget":20480,"chatsApprox":858}
 *   ✅ Pairing successful
 *      Account:    234XXXXXXXXX
 *      App-state:  SKIPPED
 *      Detected:   88 KB (≈858 chats)
 *      Budget:     20 KB
 *      Reason:     exceeded storage budget (88 KB > 20 KB)
 *   ────────────────────────────────────────────────
 *
 * When DEBUG=false, the only trace is a short suffix on the existing pairing line:
 *
 *   ✅ pair 2348158109977 → JUNE-X~AB5QjU (app-state skipped: 88 KB > 20 KB)
 */

const { human } = require('./appstate');

/**
 * Emit the debug block. Call once per pairing attempt, after the decision.
 *
 * @param {object}  o
 * @param {'pair'|'qr'} o.kind
 * @param {string}  o.account      phone number (or '' when unknown)
 * @param {object}  o.decision     return value of measureAppState()
 * @param {string}  o.outcome      'success' | 'failed' (what the pairing itself did)
 * @param {string} [o.session]     short handle, when known
 * @param {boolean} [o.persisted]  was app-state actually written to a vault, or is this
 *                                 measurement-only? (local-DB mode stores creds alone)
 */
function reportAppState({ kind = 'pair', account = '', decision, outcome = 'success', session = '', persisted = true }) {
    // `persisted` is the truth about whether rows were written. R.appStatePersisted is
    // set by the store path when saveKeys() actually ran; R.intakeUsed by the fleet path.
    if (!process.env.DEBUG || !/^(1|true|yes|on)$/i.test(String(process.env.DEBUG))) return;

    if (!decision) return;

    // 1. single-line JSON — greppable, and the shape you asked for
    console.log('[app-state] ' + JSON.stringify({
        appStateBytes: decision.bytes,
        appStateStatus: decision.status,
        appStateBudget: decision.budget,
        chatsApprox: decision.chatsApprox,
        appStatePersisted: !!persisted,
    }));

    // 2. readable block
    const ok = outcome === 'success';
    const lines = [
        `${ok ? '✅' : '❌'} Pairing ${ok ? 'successful' : 'failed'}`,
        `   Account:    ${account ? maskPhone(account) : '(unknown)'}`,
        `   App-state:  ${decision.status.toUpperCase()}${persisted ? '' : ' (measured only — local-DB mode stores creds alone)'}`,
        `   Detected:   ${human(decision.bytes)} (≈${decision.chatsApprox} chats)`,
        `   Budget:     ${human(decision.budget)}`,
        `   Reason:     ${decision.reason || (decision.status === 'stored' ? 'within budget' : '—')}`,
    ];
    if (session) lines.push(`   Session:    ${session}`);
    console.log(lines.join('\n'));
    console.log('─'.repeat(48));
}

/** 2348158109977 -> 234XXXXXXXXX: enough to correlate, not enough to leak a number. */
function maskPhone(num) {
    const s = String(num || '');
    if (s.length <= 6) return s;
    return s.slice(0, 3) + 'X'.repeat(Math.max(0, s.length - 3 - 3)) + s.slice(-3);
}

/** Short note for the production (DEBUG=false) pairing line. */
function appStateNote(decision) {
    if (!decision || decision.status === 'stored') return '';
    return `app-state skipped: ${human(decision.bytes)} > ${human(decision.budget)}`;
}

module.exports = { reportAppState, appStateNote, maskPhone };
