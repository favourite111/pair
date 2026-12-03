/**
 * QR pairing lane — live, streaming.
 *
 * The previous version answered `GET /qr/session` with a full HTML page built
 * around the FIRST qr event and then `res.send()`, so the page was frozen:
 * Baileys rotates the QR every ~20s (`qrTimeout`), the image on screen went
 * stale, the scan failed, and the user got a dead page with no error and no
 * retry. Worse, two `qr` events landing inside `await QRCode.toDataURL()` could
 * both pass the `!responseSent` guard and double-send.
 *
 * Now the page is static (public/qr.html) and the socket is a Server-Sent Events
 * stream — one connection, pushed updates, no double-send window:
 *
 *   GET /qr/session/stream   → text/event-stream
 *       event: qr        data: {"png":"data:image/png;base64,…","expiresInMs":20000}
 *       event: status    data: {"state":"connecting"}
 *       event: linked    data: {"handle":"JUNE-X~ab12cd"}
 *       event: error     data: {"reason":"qr_expired","message":"…"}
 *       event: heartbeat data: {}
 *
 *   POST /qr/session/pair    → starts a pairing, returns { id }
 *   GET  /qr/session/:id/state → JSON snapshot (browser fallback)
 *   GET  /qr/session/:id/stream → SSE for that pairing
 *
 * Session state is in memory and swept when the socket dies, so a restart loses
 * nothing that matters (an unfinished pairing is worthless by design).
 */
const {
    juneId,
    removeFile,
    parseBrowser
} = require('../store');
const { SESSION_PREFIX, SESSION_REPLY_TEXT, INTAKE_URL, INTAKE_KEY, DEBUG, PAIR_BROWSER, SESSION_SETTLE_MS, SESSION_SETTLE_MAX_MS, BAILEYS_LOG, APP_STATE_BUDGET } = require('../config');
const { harvestSnapshot, intakeSession } = require('../store/intake');
const { measureAppState, applyAppStateBudget } = require('../store/appstate');
const { reportAppState, appStateNote } = require('../store/appstateReport');
const { isConfigured, saveSession, saveKeys } = require('../store/sessionStore');
const QRCode = require('qrcode');
const express = require('express');
const zlib = require('zlib');
const { createPairLog } = require('../store/pairlog');
const { waitForCredsSettled } = require('../store/settle');
const path = require('path');
const fs = require('fs');
let router = express.Router();
const pino = require("pino");
const { sendSessionMessages } = require('../store/deliver');
const {
    default: juneConnect,
    useMultiFileAuthState,
    delay,
    jidNormalizedUser,
    fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const sessionDir = path.join(__dirname, "session");

// How long a pairing object survives with no viewer attached (browser closed the
// tab / navigate away). The socket is closed at the end of this, so an abandoned
// QR pairing cannot hold resources until the WhatsApp-side timeout.
const IDLE_CLOSE_MS = parseInt(process.env.QR_IDLE_CLOSE_MS, 10) || 90000;
// QR rotation cadence reported to the client, so it can show a countdown. Baileys'
// own first-QR timeout is 60s, subsequent ones 20s (socket.js qrTimeout).
const QR_TTL_MS = 20000;

/** id -> pairing object (see startPairing) */
const pairings = new Map();
let sweepTimer = null;

// ── helpers ──────────────────────────────────────────────────────────────────
function sseInit(res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',   // disable nginx/Koyeb response buffering
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(': connected\n\n');
}

function sseSend(res, event, data) {
    try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (_) { /* client gone; the close handler will clean up */ }
}

/** 2348158109977:12@s.whatsapp.net -> 2348158109977 */
function jidPhone(id) {
    return String(id || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

/**
 * One pairing attempt. Everything the route needs lives on this object so a
 * dropped browser connection can be resumed by re-attaching a new SSE client.
 */
function startPairing({ idleMs = IDLE_CLOSE_MS } = {}) {
    const id = juneId();
    const R = createPairLog('qr', '');

    const p = {
        id,
        R,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
        idleMs,
        // stream fan-out
        clients: new Set(),
        // state
        state: 'starting',       // starting | qr | scanning | linked | done | error
        qrPng: null,
        qrAt: 0,
        handle: null,
        error: null,
        socket: null,
        cleanedUp: false,
        closed: false,
    };

    /** Push to every attached SSE client and remember the latest for late joiners. */
    p.emit = (event, data) => {
        for (const c of p.clients) sseSend(c, event, data);
    };

    p.setState = (state) => {
        if (p.state === state) return;
        p.state = state;
        p.emit('status', { state });
    };

    async function cleanUpSession() {
        R.end(p.state === 'done' ? 'incomplete' : 'not_linked');
        if (!p.cleanedUp) {
            p.cleanedUp = true;
            try { await removeFile(path.join(sessionDir, id)); } catch (_) {}
        }
        p.closed = true;
        // let the browser show the final state, then detach
        for (const c of p.clients) { try { c.end(); } catch (_) {} }
        p.clients.clear();
        pairings.delete(id);
    }

    async function JUNE_QR() {
        const { version } = await fetchLatestBaileysVersion();
        const { state, saveCreds } = await useMultiFileAuthState(path.join(sessionDir, id));
        const credsState = { lastUpdateAt: Date.now(), pendingSaves: 0 };
        let linked = false, finished = false, reconnects = 0;

        let bot;
        try {
            bot = juneConnect({
                version,
                auth: state,
                printQRInTerminal: false,
                logger: pino({ level: BAILEYS_LOG || "silent" }),
                browser: parseBrowser(PAIR_BROWSER),
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000
            });
        } catch (err) {
            p.state = 'error';
            p.error = { reason: 'connect_failed', message: err.message };
            p.emit('error', p.error);
            await cleanUpSession();
            return;
        }
        p.socket = bot;
        p.setState('connecting');

        bot.ev.on('creds.update', () => {
            credsState.lastUpdateAt = Date.now();
            if (p.cleanedUp) return;
            credsState.pendingSaves++;
            return saveCreds()
                .catch((e) => { if (DEBUG && !p.cleanedUp) console.log(`[qr ${id}] saveCreds failed:`, e.message); })
                .finally(() => { credsState.pendingSaves--; credsState.lastUpdateAt = Date.now(); });
        });

        bot.ev.on("connection.update", async (s) => {
            const { connection, lastDisconnect, qr } = s;
            if (s.isNewLogin) linked = true;

            // Every rotation is pushed. This is the fix: no `!responseSent` guard,
            // because there is no single response to send any more.
            if (qr) {
                try {
                    p.qrPng = await QRCode.toDataURL(qr, { margin: 1, width: 512 });
                    p.qrAt = Date.now();
                    p.setState('qr');
                    p.emit('qr', { png: p.qrPng, expiresInMs: QR_TTL_MS });
                } catch (e) {
                    if (DEBUG) console.log(`[qr ${id}] qr encode failed:`, e.message);
                }
            }

            if (connection === "open") {
                linked = true;
                p.setState('linked');
                R.number = jidPhone(bot.user?.id);

                await waitForCredsSettled({
                    credsPath: path.join(sessionDir, id, "creds.json"),
                    state: credsState, quietMs: SESSION_SETTLE_MS, maxMs: SESSION_SETTLE_MAX_MS,
                    isCancelled: () => p.cleanedUp,
                });

                let sessionData = null;
                let attempts = 0;
                const maxAttempts = 10;
                while (attempts < maxAttempts && !sessionData) {
                    try {
                        const credsPath = path.join(sessionDir, id, "creds.json");
                        if (fs.existsSync(credsPath)) {
                            const data = fs.readFileSync(credsPath);
                            if (data && data.length > 100) { sessionData = data; break; }
                        }
                        await delay(2000);
                        attempts++;
                    } catch (_) {
                        await delay(2000);
                        attempts++;
                    }
                }

                if (!sessionData) {
                    R.outcome = 'no_creds';
                    p.state = 'error';
                    p.error = { reason: 'no_creds', message: 'Credentials missing after linking.' };
                    p.emit('error', p.error);
                    await cleanUpSession();
                    return;
                }

                try {
                    const fullSession = SESSION_PREFIX + zlib.gzipSync(sessionData).toString('base64');

                    // Intake first (phone derived from the linked JID — QR has no typed
                    // number), local fallback. Measured on every pairing, see pair.js.
                    let shortSession = null;
                    let appStateDecision = null;
                    let snapshot = null;
                    const qrPhone = jidPhone(bot.user?.id);
                    try {
                        snapshot = harvestSnapshot(path.join(sessionDir, id));
                        appStateDecision = measureAppState(snapshot.sessionKeys, APP_STATE_BUDGET);
                        if (DEBUG) console.log(`[qr ${id}] app-state: ${appStateDecision.bytes} B across ${snapshot.sessionKeys.length} key rows (budget ${APP_STATE_BUDGET})`);
                        if (appStateDecision.status === 'skipped') {
                            snapshot = applyAppStateBudget(snapshot, appStateDecision).snapshot;
                            R.addNote(appStateNote(appStateDecision));
                        }
                    } catch (snapErr) {
                        if (DEBUG) console.log(`[qr ${id}] snapshot/measure failed (non-fatal):`, snapErr.message);
                        appStateDecision = null;
                    }

                    if (INTAKE_URL && INTAKE_KEY) {
                        try {
                            if (!snapshot) throw new Error('no snapshot');
                            shortSession = await intakeSession({ phone: qrPhone, snapshot, intakeUrl: INTAKE_URL, intakeKey: INTAKE_KEY });
                            if (shortSession) R.intakeUsed = true;
                            if (R.intakeUsed) R.appStatePersisted = appStateDecision?.status === 'stored' && !!(snapshot && snapshot.sessionKeys.length);
                            if (DEBUG) console.log(`[qr ${id}] intake → ${shortSession} · app-state ${R.appStatePersisted ? 'stored' : (appStateDecision?.status === 'skipped' ? 'skipped by budget' : 'none')}`);
                        } catch (intakeErr) {
                            R.addNote('intake failed, used local store');
                            if (DEBUG) console.log(`[qr ${id}] intake failed:`, intakeErr.message);
                        }
                    }
                    if (!shortSession) {
                        if (!isConfigured()) {
                            R.outcome = 'no_storage';
                            const noDbMsg = '⚠️ Server storage is not configured. Contact the admin — no session can be issued right now.';
                            try { await bot.sendMessage(jidNormalizedUser(bot.user.id), { text: noDbMsg }); } catch (_) {}
                            p.state = 'error';
                            p.error = { reason: 'no_storage', message: 'Server storage is not configured.' };
                            p.emit('error', p.error);
                            return;
                        }
                        const shortId = await saveSession(fullSession);
                        shortSession = `${SESSION_PREFIX}${shortId}`;
                        // App-state rows, only when the budget gate said 'stored'.
                        if (snapshot && appStateDecision?.status === 'stored') {
                            try {
                                const appRows = snapshot.sessionKeys.filter((r) => r.type === 'app-state-sync-key' || r.type === 'app-state-sync-version');
                                const written = await saveKeys(shortId, appRows);
                                R.appStatePersisted = written > 0;
                                if (DEBUG) console.log(`[qr ${id}] app-state persisted: ${written} rows → ${shortSession}`);
                            } catch (keyErr) {
                                R.addNote('app-state save failed');
                                if (DEBUG) console.log(`[qr ${id}] saveKeys failed:`, keyErr.message);
                            }
                        }
                    }

                    let sessionSent = false, sendAttempts = 0;
                    const delivery = {};
                    while (sendAttempts < 5 && !sessionSent) {
                        try {
                            await sendSessionMessages(bot, jidNormalizedUser(bot.user.id), shortSession, SESSION_REPLY_TEXT, delivery);
                            sessionSent = true;
                        } catch (sendError) {
                            R.outcome = 'send_failed'; R.detail = sendError.message;
                            sendAttempts++;
                            if (sendAttempts < 5) await delay(3000);
                        }
                    }

                    R.session = shortSession;
                    if (sessionSent) {
                        R.outcome = 'success';
                        p.handle = shortSession;
                        p.state = 'done';
                        p.emit('linked', { handle: shortSession });
                    } else {
                        p.state = 'error';
                        p.error = { reason: 'send_failed', message: 'Could not send the session to your WhatsApp.' };
                        p.emit('error', p.error);
                    }
                    R.end();
                    reportAppState({ kind: 'qr', account: R.number, decision: appStateDecision, outcome: sessionSent ? 'success' : 'failed', session: shortSession, persisted: R.appStatePersisted === true || R.intakeUsed === true });
                    finished = true;
                    await delay(2000);   // let the message flush before closing
                    try { await bot.ws.close(); } catch (_) {}
                } catch (sendError) {
                    if (R.outcome !== 'success') { R.outcome = 'error'; R.detail = sendError.message; }
                    p.state = 'error';
                    p.error = { reason: 'error', message: sendError.message };
                    p.emit('error', p.error);
                } finally {
                    await cleanUpSession();
                }

            } else if (connection === "close") {
                const sc = lastDisconnect?.error?.output?.statusCode;
                if (sc === 401) R.outcome = 'rejected_401';
                else if (sc === 408 && !linked) R.outcome = 'qr_expired';
                // Only 515 (restart requested right after the scan) is worth reconnecting for.
                if (finished || p.cleanedUp || sc !== 515 || reconnects >= 10) {
                    if (!finished) {
                        const reason = sc === 401 ? 'rejected' : sc === 408 ? 'qr_expired' : 'disconnected';
                        p.state = 'error';
                        p.error = { reason, message: sc === 408 ? 'The QR expired before it was scanned.' : 'Disconnected from WhatsApp.' };
                        p.emit('error', p.error);
                    }
                    await cleanUpSession();
                    return;
                }
                reconnects++;
                p.setState('connecting');
                await delay(1000);
                JUNE_QR().catch((e) => {
                    R.outcome = 'error'; R.detail = 'reconnect failed: ' + e.message;
                    p.emit('error', { reason: 'error', message: e.message });
                    return cleanUpSession();
                });
            }
        });
    }

    p.start = () => {
        JUNE_QR().catch(async (e) => {
            R.outcome = 'error'; R.detail = e.message;
            p.state = 'error';
            p.error = { reason: 'error', message: e.message };
            p.emit('error', p.error);
            await cleanUpSession();
        });
    };

    /** Close an abandoned pairing (no viewer for idleMs, or process shutdown). */
    p.abort = async (why = 'abandoned') => {
        if (p.closed) return;
        R.outcome = R.outcome || 'not_linked';
        if (DEBUG) console.log(`[qr ${id}] closing (${why})`);
        try { p.socket?.ws?.close(); } catch (_) {}
        await cleanUpSession();
    };

    pairings.set(id, p);
    return p;
}

// Sweep idle pairings. One timer for the process, not one per pairing.
function ensureSweeper() {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
        const now = Date.now();
        for (const p of pairings.values()) {
            if (p.closed) continue;
            if (p.clients.size === 0 && now - p.lastSeenAt > p.idleMs) {
                p.abort('idle, no viewer');
            }
        }
    }, 5000);
    sweepTimer.unref();
}

// ── routes ───────────────────────────────────────────────────────────────────

/** Start a pairing. POST so a prefetch/link-checker can't spawn sockets. */
router.post('/session/pair', (req, res) => {
    ensureSweeper();
    const p = startPairing();
    p.start();
    res.json({ id: p.id, state: p.state, ttlMs: p.idleMs });
});

/** Attach to a pairing's live stream. */
router.get('/session/:id/stream', (req, res) => {
    const p = pairings.get(req.params.id);
    if (!p) return res.status(404).json({ ok: false, error: 'unknown_or_expired' });

    ensureSweeper();
    sseInit(res);
    p.clients.add(res);
    p.lastSeenAt = Date.now();

    // replay current state so a late joiner isn't staring at a blank page
    sseSend(res, 'status', { state: p.state });
    if (p.qrPng) {
        const age = Date.now() - p.qrAt;
        sseSend(res, 'qr', { png: p.qrPng, expiresInMs: Math.max(0, QR_TTL_MS - age) });
    }
    if (p.handle) sseSend(res, 'linked', { handle: p.handle });
    if (p.error) sseSend(res, 'error', p.error);

    const heartbeat = setInterval(() => sseSend(res, 'heartbeat', {}), 15000);

    const detach = () => {
        clearInterval(heartbeat);
        p.clients.delete(res);
        p.lastSeenAt = Date.now();
    };
    req.on('close', detach);
    res.on('close', detach);
    res.on('error', detach);
});

/** JSON snapshot — fallback polling for clients/proxies where SSE is blocked. */
router.get('/session/:id/state', (req, res) => {
    const p = pairings.get(req.params.id);
    if (!p) return res.status(404).json({ ok: false, error: 'unknown_or_expired' });
    p.lastSeenAt = Date.now();
    res.json({
        ok: true,
        id: p.id,
        state: p.state,
        qr: p.qrPng,
        qrAgeMs: p.qrPng ? Date.now() - p.qrAt : null,
        handle: p.handle,
        error: p.error,
    });
});

/** Cancel from the browser ("stop" button). */
router.delete('/session/:id', async (req, res) => {
    const p = pairings.get(req.params.id);
    if (!p) return res.status(404).json({ ok: false, error: 'unknown_or_expired' });
    await p.abort('cancelled by client');
    res.json({ ok: true });
});

/** Back-compat: the old GET spawned a pairing inline. Keep it, redirect instead. */
router.get('/session', (req, res) => {
    res.redirect(307, '/qr');   // the page now drives POST /qr/session/pair itself
});

module.exports = router;
// exposed for tests and for shutdown hooks in index.js
module.exports.pairings = pairings;
module.exports.startPairing = startPairing;
module.exports.jidPhone = jidPhone;
module.exports.QR_TTL_MS = QR_TTL_MS;
