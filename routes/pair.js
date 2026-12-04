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
const zlib = require('zlib');
const { createPairLog } = require('../store/pairlog');
const { waitForCredsSettled } = require('../store/settle');
const express = require('express');
const fs = require('fs');
const path = require('path');
let router = express.Router();
const pino = require("pino");
const { sendSessionMessages } = require('../store/deliver');
const {
    default: juneConnect,
    useMultiFileAuthState,
    delay,
    jidNormalizedUser,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers
} = require("@whiskeysockets/baileys");

const sessionDir = path.join(__dirname, "session");

// Files that make up a complete WhatsApp auth state. Bundled together into one
// v2 multi-file session (creds + app-state sync keys/versions + device list +
// identity keys) so the bot restores a FULL session — byte-compatible with the
// gifted session server's bundle, which SUBZERO unpacks into session/.
const BUNDLE_RE = /^(creds\.json|app-state-sync-key-.*\.json|app-state-sync-version-.*\.json|device-list-.*\.json|identity-key-.*\.json)$/;

/** Read the auth dir and return { v: 2, files: { filename: <parsed json> } }, or null if creds are missing. */
function buildSessionBundle(sessionPath) {
    const files = {};
    for (const name of fs.readdirSync(sessionPath)) {
        if (!BUNDLE_RE.test(name)) continue;
        try {
            files[name] = JSON.parse(fs.readFileSync(path.join(sessionPath, name), 'utf8'));
        } catch (_) { /* skip a file Baileys is still mid-writing */ }
    }
    return files['creds.json'] ? { v: 2, files } : null;
}

// number -> live pairing, so a new request for the same number supersedes the old socket
// (otherwise two sockets fight over one number and the first code silently dies).
const activePairings = new Map();

// Cleanup stale session dirs older than 10 minutes on startup
try {
    if (fs.existsSync(sessionDir)) {
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const entry of fs.readdirSync(sessionDir)) {
            try {
                const p = path.join(sessionDir, entry);
                if (fs.statSync(p).isDirectory() && fs.statSync(p).mtimeMs < cutoff) {
                    fs.rmSync(p, { recursive: true, force: true });
                }
            } catch (_) {}
        }
    }
} catch (_) {}

router.get('/', async (req, res) => {
    const id = juneId();
    let num = (req.query.number || '').replace(/[^0-9]/g, '');
    let responseSent = false;
    let sessionCleanedUp = false;
    let pairingDone = false;
    let reconnectCount = 0;
    const MAX_RECONNECTS = 10;
    let aborted = false;      // superseded by a newer request for the same number
    let pairSuccess = false;  // WhatsApp confirmed the link (isNewLogin)
    let currentBot = null;
    const R = createPairLog('pair', num);   // prints the one log line for this pairing
    let wsReady = false;
    const credsState = { lastUpdateAt: Date.now(), pendingSaves: 0 };   // shared with the settle check

    async function cleanUpSession() {
        R.end(pairSuccess ? 'incomplete' : 'not_linked');
        if (activePairings.get(num)?.id === id) activePairings.delete(num);
        if (!sessionCleanedUp) {
            sessionCleanedUp = true;
            try { await removeFile(path.join(sessionDir, id)); } catch (_) {}
        }
    }

    async function abort() {
        aborted = true;
        R.outcome = 'superseded';
        try { currentBot?.ws?.close(); } catch (_) {}
        if (!responseSent && !res.headersSent) {
            responseSent = true;
            res.status(409).json({ code: "Superseded by a newer request" });
        }
        await cleanUpSession();
    }

    if (num) {
        const prev = activePairings.get(num);
        if (prev && !prev.isDone()) {
            if (DEBUG) console.log(`[pair ${id}] superseding pairing ${prev.id} for ${num}`);
            prev.abort();
        }
        activePairings.set(num, { id, isDone: () => pairingDone, abort });
    }

    async function JUNE_PAIR() {
        const { version } = await fetchLatestBaileysVersion();
        const { state, saveCreds } = await useMultiFileAuthState(path.join(sessionDir, id));
        if (DEBUG) console.log(`[pair ${id}] version:`, version, '| registered:', !!state.creds.registered, '| me:', state.creds.me?.id || null);

        let bot;
        try {
            const bLevel = BAILEYS_LOG || "fatal";   // Baileys' JSON logger: silent unless BAILEYS_LOG=debug|trace
            const pinoLogger = pino({ level: bLevel }).child({ level: bLevel });
            bot = juneConnect({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, pinoLogger),
                },
                printQRInTerminal: false,
                logger: pinoLogger,
                browser: parseBrowser(PAIR_BROWSER),
                syncFullHistory: false,
                generateHighQualityLinkPreview: true,
                shouldIgnoreJid: jid => !!jid?.endsWith('@g.us'),
                getMessage: async () => undefined,
                markOnlineOnConnect: true,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000
            });
        } catch (err) {
            R.outcome = 'error'; R.detail = err.message;
            if (!responseSent && !res.headersSent) {
                res.status(500).json({ code: "Service is Currently Unavailable" });
                responseSent = true;
            }
            await cleanUpSession();
            return;
        }

        currentBot = bot;

        // Attach ALL event listeners FIRST before any async work
        bot.ev.on('creds.update', (u) => {
            credsState.lastUpdateAt = Date.now();
            if (DEBUG) console.log(`[pair ${id}] creds.update ${Object.keys(u).join(',')} registered=${bot.authState.creds.registered}`);
            if (sessionCleanedUp) return;
            credsState.pendingSaves++;
            return saveCreds()
                .catch((e) => { if (DEBUG && !sessionCleanedUp) console.log(`[pair ${id}] saveCreds failed:`, e.message); })
                .finally(() => { credsState.pendingSaves--; credsState.lastUpdateAt = Date.now(); });
        });

        bot.ev.on("connection.update", async (s) => {
            const { connection, lastDisconnect } = s;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (s.isNewLogin) pairSuccess = true;
            if (s.qr) wsReady = true;
            if (DEBUG) console.log("[pair "+id+"] event: "+JSON.stringify(Object.keys(s))+" conn="+connection+" status="+statusCode);
            if (DEBUG && lastDisconnect?.error) {
                const le = lastDisconnect.error;
                console.log(`[pair ${id}] DISCONNECT reason: msg="${le.message}" data=${JSON.stringify(le.data || null)} output=${JSON.stringify(le.output?.payload || null)}`);
            }

            if (connection === "open") {
                pairingDone = true;
                try {

                    // Wait until WhatsApp has stopped changing the credentials and creds.json holds a finished link
                    // (replaces the old blind 50s delay). Falls back to reading whatever is on disk after the cap.
                    await waitForCredsSettled({
                        credsPath: path.join(sessionDir, id, "creds.json"),
                        state: credsState, quietMs: SESSION_SETTLE_MS, maxMs: SESSION_SETTLE_MAX_MS,
                        isCancelled: () => aborted || sessionCleanedUp,
                    });

                    let sessionData = null;
                    let attempts = 0;
                    while (attempts < 15 && !sessionData) {
                        try {
                            const credsPath = path.join(sessionDir, id, "creds.json");
                            if (fs.existsSync(credsPath)) {
                                const data = fs.readFileSync(credsPath);
                                if (data && data.length > 100) { sessionData = data; break; }
                            }
                            await delay(8000);
                        } catch (_) { await delay(2000); }
                        attempts++;
                    }

                    if (!sessionData) { R.outcome = 'no_creds'; await cleanUpSession(); return; }

                    // Build the complete v2 multi-file bundle (creds + app-state-sync-key/version +
                    // device-list + identity-key) so SUBZERO restores a full session — same shape as
                    // the gifted session server. The retry loop above guarantees creds.json is ready;
                    // the rest of the files are captured from disk at this point.
                    const bundle = buildSessionBundle(path.join(sessionDir, id));
                    if (!bundle) { R.outcome = 'no_creds'; await cleanUpSession(); return; }
                    const compressedData = zlib.gzipSync(JSON.stringify(bundle));
                    const b64data = compressedData.toString('base64');
                    const fullSession = SESSION_PREFIX + b64data;

                    // Intake first: push the full snapshot to the main June
                    // session server for a fleet-wide handle; fall back to a
                    // local database ID when intake is unset or fails.
                    let shortSession = null;
                    // Measure app-state BEFORE any storage decision. This runs on every pairing,
                    // intake or not, so the budget is visible in the log even in local-only mode
                    // (harmless there: the local blob is creds-only, so the measurement is
                    // informational). Over budget -> the rows never leave this process. Never
                    // deleted later; see store/appstate.js rule 1.
                    let appStateDecision = null;
                    let snapshot = null;
                    try {
                        snapshot = harvestSnapshot(path.join(sessionDir, id));
                        appStateDecision = measureAppState(snapshot.sessionKeys, APP_STATE_BUDGET);
                        if (DEBUG) console.log(`[pair ${id}] app-state: ${appStateDecision.bytes} B across ${snapshot.sessionKeys.length} key rows (budget ${APP_STATE_BUDGET})`);
                        if (appStateDecision.status === 'skipped') {
                            snapshot = applyAppStateBudget(snapshot, appStateDecision).snapshot;
                            R.addNote(appStateNote(appStateDecision));
                        }
                    } catch (snapErr) {
                        if (DEBUG) console.log(`[pair ${id}] snapshot/measure failed (non-fatal):`, snapErr.message);
                        appStateDecision = null;
                    }

                    if (INTAKE_URL && INTAKE_KEY) {
                        try {
                            if (!snapshot) throw new Error('no snapshot');
                            shortSession = await intakeSession({ phone: num, snapshot, intakeUrl: INTAKE_URL, intakeKey: INTAKE_KEY });
                            if (shortSession) R.intakeUsed = true;
                            // The vault tells us whether it kept app-state; mirror that into the
                            // report so "STORED" is never claimed without the rows landing.
                            if (R.intakeUsed) R.appStatePersisted = appStateDecision?.status === 'stored' && !!(snapshot && snapshot.sessionKeys.length);
                            if (DEBUG) console.log(`[pair ${id}] intake → ${shortSession} · app-state ${R.appStatePersisted ? 'stored' : (appStateDecision?.status === 'skipped' ? 'skipped by budget' : 'none')}`);
                        } catch (intakeErr) {
                            R.addNote('intake failed, used local store');
                            if (DEBUG) console.log(`[pair ${id}] intake failed:`, intakeErr.message);
                        }
                    }
                    if (!shortSession) {
                        if (!isConfigured()) {
                            R.outcome = 'no_storage';
                            const noDbMsg = '⚠️ Server storage is not configured. Contact the admin — no session can be issued right now.';
                            try {
                                await bot.sendMessage(jidNormalizedUser(bot.user.id), { text: noDbMsg });
                            } catch (_) {}
                            return;
                        }
                        const shortId = await saveSession(fullSession);
                        shortSession = `${SESSION_PREFIX}${shortId}`;
                        // App-state rows, only when the budget gate said 'stored'. Saved after the
                        // creds row because june_keys references it. Non-fatal: a key write failure
                        // must never cost the user their session.
                        if (snapshot && appStateDecision?.status === 'stored') {
                            try {
                                const appRows = snapshot.sessionKeys.filter((r) => r.type === 'app-state-sync-key' || r.type === 'app-state-sync-version');
                                const written = await saveKeys(shortId, appRows);
                                R.appStatePersisted = written > 0;
                                if (DEBUG) console.log(`[pair ${id}] app-state persisted: ${written} rows → ${shortSession}`);
                            } catch (keyErr) {
                                R.addNote('app-state save failed');
                                if (DEBUG) console.log(`[pair ${id}] saveKeys failed:`, keyErr.message);
                            }
                        }
                    }
                    const delivery = {};   // remembers what was already sent across retries
                    let sessionSent = false, sendAttempts = 0;
                    while (sendAttempts < 5 && !sessionSent) {
                        try {
                            await sendSessionMessages(bot, jidNormalizedUser(bot.user.id), shortSession, SESSION_REPLY_TEXT, delivery);
                            sessionSent = true;
                            R.outcome = 'success'; R.session = shortSession;
                        } catch (sendError) {
                            R.outcome = 'send_failed'; R.detail = sendError.message;
                            sendAttempts++;
                            if (sendAttempts < 5) await delay(3000);
                        }
                    }

                    if (sessionSent) {
                        R.end();   // log the result now; the close below is housekeeping
                        reportAppState({ kind: 'pair', account: num, decision: appStateDecision, outcome: 'success', session: shortSession, persisted: R.appStatePersisted === true || R.intakeUsed === true });
                    } else {
                        reportAppState({ kind: 'pair', account: num, decision: appStateDecision, outcome: 'failed', session: shortSession, persisted: R.appStatePersisted === true || R.intakeUsed === true });
                    }
                    await delay(2000);   // let the message flush before closing
                    try { await bot.ws.close(); } catch (_) {}
                } catch (sessionError) {
                    if (R.outcome !== 'success') { R.outcome = 'error'; R.detail = sessionError.message; }
                } finally {
                    await cleanUpSession();
                }

            } else if (connection === "close") {
                if (statusCode === 408 && !pairSuccess) R.outcome = 'timeout_code_not_entered';
                else if (statusCode === 401 && !pairSuccess) R.outcome = 'rejected_401';
                if (aborted || pairingDone || statusCode === 401 || !(statusCode === 515 || pairSuccess) || reconnectCount >= MAX_RECONNECTS) {
                    if (DEBUG) console.log(`[pair ${id}] Not reconnecting (done=${pairingDone}, status=${statusCode}, attempts=${reconnectCount})`);
                    await cleanUpSession();
                    return;
                }
                // WhatsApp sends 515 (restart required) right after the code is accepted — the only close worth reconnecting for.
                // Any other close before the link succeeded (408 timeout, 428, ...) means the attempt is over.
                reconnectCount++;
                if (DEBUG) console.log(`[pair ${id}] Reconnect #${reconnectCount} in 1s (status ${statusCode})`);
                await delay(1000);
                if (aborted) return;
                JUNE_PAIR().catch((e) => { R.outcome = 'error'; R.detail = 'reconnect failed: ' + e.message; return cleanUpSession(); });
            }
        });

        // Request pairing code AFTER listeners are attached (avoids missing close events)
        if (!bot.authState.creds.registered) {
            // Wait for the socket to be ready (first QR event = handshake done) instead of a fixed 2s.
            for (let i = 0; i < 20 && !wsReady && !aborted; i++) await delay(100);
            await delay(150);
            try {
                const code = await bot.requestPairingCode(num);
                if (!responseSent && !res.headersSent) {
                    res.json({ code: code });
                    responseSent = true;
                }
            } catch (codeErr) {
                if (!aborted) { R.outcome = 'code_request_failed'; R.detail = codeErr.message; }
                if (!responseSent && !res.headersSent) {
                    res.status(500).json({ code: "Failed to generate pairing code" });
                    responseSent = true;
                }
                await cleanUpSession();
            }
        } else {
            if (DEBUG) console.log(`[pair ${id}] Creds already registered — awaiting reconnect/open`);
        }
    }

    try {
        await JUNE_PAIR();
    } catch (finalError) {
        R.outcome = 'error'; R.detail = finalError.message;
        await cleanUpSession();
        if (!responseSent && !res.headersSent) {
            res.status(500).json({ code: "Service Error" });
        }
    }
});

module.exports = router;
