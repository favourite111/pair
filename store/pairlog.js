// One log line per pairing, printed when the pairing ends. Nothing is printed while it runs.
//   ✅ pair 2348158109977 → JUNE-X~AB5QjU
//   ❌ pair 2348156681956 — code not entered in time
// A pairing that was superseded by a newer request for the same number prints nothing
// (the newer one reports itself).
const REASONS = {
    timeout_code_not_entered: 'code not entered in time',
    qr_expired: 'QR not scanned in time',
    rejected_401: 'rejected by WhatsApp (401)',
    not_linked: 'not linked',
    incomplete: 'link did not finish',
    code_request_failed: 'could not get a pairing code',
    no_creds: 'credentials missing',
    no_storage: 'storage not configured',
    send_failed: 'could not send the session',
    error: 'error',
};

function createPairLog(kind, number) {
    let printed = false;
    return {
        number: number || '',
        outcome: null,   // 'success' | key of REASONS | 'superseded'
        session: null,
        detail: '',      // short error text, shown after the reason
        note: '',        // short extras on a success line (comma-joined via addNote)
        addNote(text) { if (text) this.note = this.note ? `${this.note}, ${text}` : text; },
        end(fallback) {
            if (printed) return;
            printed = true;
            const outcome = this.outcome || fallback || 'incomplete';
            if (outcome === 'superseded') return;
            const who = this.number ? `${kind} ${this.number}` : kind;
            if (outcome === 'success') {
                console.log(`✅ ${who} → ${this.session}${this.note ? ` (${this.note})` : ''}`);
            } else {
                const why = REASONS[outcome] || outcome;
                console.log(`❌ ${who} — ${why}${this.detail ? `: ${this.detail}` : ''}`);
            }
        },
    };
}

module.exports = { createPairLog };
