const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let storageBackend = null;
let mongoModel = null;
let mongoKeyModel = null;          // 'june_keys' — app-state rows keyed to shortId
let pgPool = null;
let purgeTimer = null;

// ── local-file fallback store ─────────────────────────────────────────────────
// Used when no DATABASE_URL is configured. Keeps sessions + app-state keys in a
// single JSON file. Survives app restarts (same container filesystem) but NOT
// redeploys on hosts with ephemeral storage — use MongoDB/PostgreSQL for that.
let fileStore = { sessions: {}, keys: {} };
let fileStorePath = null;

// Exact-length alphanumeric session ID (a-z A-Z 0-9).
// Length controlled via SESSION_ID_LENGTH (default 6 → "JUNE-X~" + 6 = 13 chars total).
const SESSION_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function generateShortId() {
    const length = parseInt(process.env.SESSION_ID_LENGTH, 10) || 6;
    if (length < 4 || length > 20) throw new Error('SESSION_ID_LENGTH must be 4–20');
    let out = '';
    while (out.length < length) {
        // rejection sampling keeps the alphabet uniform (no modulo bias)
        const bytes = crypto.randomBytes(length * 2);
        for (const b of bytes) {
            if (out.length >= length) break;
            if (b >= 248) continue; // 248 = 62 * 4; reject tail to avoid bias
            out += SESSION_ID_ALPHABET[b % 62];
        }
    }
    return out;
}

function detectDbType(url) {
    if (!url) return null;
    if (url.startsWith('mongodb://') || url.startsWith('mongodb+srv://')) return 'mongodb';
    if (url.startsWith('postgres://') || url.startsWith('postgresql://')) return 'postgresql';
    return null;
}

/** Atomic write (temp file + rename) so a crash mid-write can't corrupt the store. */
function writeFileStore() {
    const tmp = fileStorePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(fileStore, null, 2));
    fs.renameSync(tmp, fileStorePath);
}

/**
 * Initialise the local-file backend: load the JSON store into memory (or start
 * empty). A corrupt file is backed up to `<file>.corrupt.<ts>` instead of being
 * destroyed. Sets storageBackend = 'file'.
 */
function initFileBackend(config) {
    fileStorePath =
        config.LOCAL_STORE_PATH ||
        process.env.LOCAL_STORE_PATH ||
        path.join(process.cwd(), 'data', 'sessions.json');
    try {
        fs.mkdirSync(path.dirname(fileStorePath), { recursive: true });
        if (fs.existsSync(fileStorePath)) {
            const raw = fs.readFileSync(fileStorePath, 'utf8');
            try {
                const parsed = JSON.parse(raw);
                fileStore = { sessions: parsed.sessions || {}, keys: parsed.keys || {} };
            } catch (e) {
                fs.writeFileSync(fileStorePath + '.corrupt.' + Date.now(), raw);
                console.error('Local store file was corrupt — backed up and starting empty:', e.message);
                fileStore = { sessions: {}, keys: {} };
            }
        }
        storageBackend = 'file';
    } catch (e) {
        console.error('Local file store init failed:', e.message);
    }
}

async function init(config) {
    const dbType = detectDbType(config.DATABASE_URL);

    if (dbType === 'mongodb') {
        try {
            const mongoose = require('mongoose');
            await mongoose.connect(config.DATABASE_URL);
            const sessionSchema = new mongoose.Schema({
                shortId: { type: String, required: true, unique: true, index: true },
                data: { type: String, required: true },
                createdAt: { type: Date, default: Date.now }
            });
            mongoModel = mongoose.models.JuneSession || mongoose.model('JuneSession', sessionSchema);
            // App-state rows live beside the creds row, keyed by the same shortId. Kept in a
            // separate collection so the creds fetch path (GET /session/:id) stays one doc read
            // and old handles keep working untouched.
            const keySchema = new mongoose.Schema({
                shortId: { type: String, required: true, index: true },
                type: { type: String, required: true },
                keyId: { type: String, required: true },
                value: { type: String, required: true },
                createdAt: { type: Date, default: Date.now }
            });
            keySchema.index({ shortId: 1, type: 1, keyId: 1 }, { unique: true });
            mongoKeyModel = mongoose.models.JuneKey || mongoose.model('JuneKey', keySchema);
            storageBackend = 'mongodb';
        } catch (e) {
            console.error('MongoDB connection failed:', e.message);
        }
    } else if (dbType === 'postgresql') {
        try {
            const { Pool } = require('pg');
            pgPool = new Pool({ connectionString: config.DATABASE_URL, ssl: { rejectUnauthorized: false } });
            await pgPool.query(`
                CREATE TABLE IF NOT EXISTS june_sessions (
                    short_id VARCHAR(20) PRIMARY KEY,
                    data TEXT NOT NULL,
                    created_at TIMESTAMP DEFAULT NOW()
                )
            `);
            await pgPool.query(`
                CREATE TABLE IF NOT EXISTS june_keys (
                    short_id VARCHAR(20) NOT NULL REFERENCES june_sessions(short_id) ON DELETE CASCADE,
                    type TEXT NOT NULL,
                    key_id TEXT NOT NULL,
                    value TEXT NOT NULL,
                    created_at TIMESTAMP DEFAULT NOW(),
                    PRIMARY KEY (short_id, type, key_id)
                )
            `);
            storageBackend = 'postgresql';
        } catch (e) {
            console.error('PostgreSQL connection failed:', e.message);
        }
    }

    // No DB configured (or the DB failed to connect) → fall back to local file
    // storage so pairing still works without a database.
    if (!storageBackend) {
        initFileBackend(config);
        if (storageBackend === 'file') {
            console.log('Session storage: no DATABASE_URL — using LOCAL FILE fallback → ' + fileStorePath);
            console.log('   ⚠️  file storage survives restarts but NOT redeploys on ephemeral hosts.');
            console.log('   ⚠️  set DATABASE_URL (mongodb+srv://… or postgresql://…) for production.');
        }
    }

    if (storageBackend) await startupSummary(config);
}

const BACKEND_LABEL = { mongodb: 'MongoDB', postgresql: 'PostgreSQL', file: 'Local File' };

/** Which storage backend is active ('mongodb' | 'postgresql' | 'file' | null). */
function getBackend() {
    return storageBackend;
}

// Number of stored sessions (null if it can't be counted).
async function countSessions() {
    try {
        if (storageBackend === 'mongodb') return await mongoModel.estimatedDocumentCount();
        if (storageBackend === 'postgresql') return Number((await pgPool.query('SELECT COUNT(*) AS n FROM june_sessions')).rows[0].n);
        if (storageBackend === 'file') return Object.keys(fileStore.sessions).length;
    } catch (_) {}
    return null;
}

// Delete sessions older than `days`. Returns how many were removed (0 when nothing to do or on error).
async function purgeOlderThan(days) {
    if (!(days > 0)) return 0;
    const ms = days * 24 * 60 * 60 * 1000;
    try {
        if (storageBackend === 'mongodb') {
            // Mongo has no ON DELETE CASCADE (PG does), so collect the doomed ids first and
            // drop their app-state rows too — otherwise june_keys grows forever.
            const cutoff = new Date(Date.now() - ms);
            const doomed = await mongoModel.find({ createdAt: { $lt: cutoff } }, { shortId: 1 }).lean();
            const r = await mongoModel.deleteMany({ createdAt: { $lt: cutoff } });
            if (doomed.length && mongoKeyModel) {
                const ids = doomed.map((d) => d.shortId);
                await mongoKeyModel.deleteMany({ shortId: { $in: ids } });
            }
            return r.deletedCount || 0;
        }
        if (storageBackend === 'postgresql') {
            const r = await pgPool.query("DELETE FROM june_sessions WHERE created_at < NOW() - ($1::float8 * INTERVAL '1 day')", [days]);
            return r.rowCount || 0;
        }
        if (storageBackend === 'file') {
            const cutoff = Date.now() - ms;
            let removed = 0;
            for (const id of Object.keys(fileStore.sessions)) {
                const s = fileStore.sessions[id];
                if ((s.createdAt || 0) < cutoff) {
                    delete fileStore.sessions[id];
                    delete fileStore.keys[id]; // cascade: drop app-state too
                    removed++;
                }
            }
            if (removed) writeFileStore();
            return removed;
        }
    } catch (e) {
        console.error('Session cleanup failed:', e.message);
    }
    return 0;
}

// One startup line: backend, how many sessions are stored, and the cleanup rule if enabled.
async function startupSummary(config) {
    const ttl = Number(config.SESSION_TTL_DAYS) || 0;
    let removed = 0;
    if (ttl > 0) {
        removed = await purgeOlderThan(ttl);
        if (purgeTimer) clearInterval(purgeTimer);
        purgeTimer = setInterval(async () => {
            const n = await purgeOlderThan(ttl);
            if (n > 0) console.log(`Session cleanup: removed ${n} session${n === 1 ? '' : 's'} older than ${ttl} day${ttl === 1 ? '' : 's'}`);
        }, 6 * 60 * 60 * 1000);
        purgeTimer.unref();
    }
    const count = await countSessions();
    const parts = [`Session storage: ${BACKEND_LABEL[storageBackend]} connected`];
    if (count !== null) parts.push(`${count.toLocaleString('en-US')} session${count === 1 ? '' : 's'} stored`);
    parts.push(ttl > 0 ? `auto-delete after ${ttl} day${ttl === 1 ? '' : 's'}${removed ? ` (removed ${removed} now)` : ''}` : 'no auto-delete');
    const withAppState = await countWithAppState();
    if (withAppState !== null) parts.push(`${withAppState.toLocaleString('en-US')} with app-state`);
    console.log(parts.join(' · '));
}

function isConfigured() {
    return storageBackend !== null;
}

async function saveSession(fullSessionString) {
    const shortId = generateShortId();

    if (storageBackend === 'mongodb') {
        await mongoModel.create({ shortId, data: fullSessionString });
    } else if (storageBackend === 'postgresql') {
        await pgPool.query(
            'INSERT INTO june_sessions (short_id, data) VALUES ($1, $2)',
            [shortId, fullSessionString]
        );
    } else if (storageBackend === 'file') {
        fileStore.sessions[shortId] = { data: fullSessionString, createdAt: Date.now() };
        writeFileStore();
    }

    return shortId;
}

// A handle may arrive bare ("abc123") or prefixed ("JUNE-X~abc123", "JUNE~abc123").
// The prefix is decorative: drop everything up to the first '~', then keep alphanumerics.
function bareId(id) {
    let raw = String(id || '');
    const tilde = raw.indexOf('~');
    if (tilde >= 0) raw = raw.slice(tilde + 1);
    return raw.replace(/[^a-zA-Z0-9]/g, '');
}

async function getSession(id) {
    // Accept a bare id or any prefixed handle ("JUNE-X~abc", "JUNE~abc", …).
    // The prefix is decorative: drop everything up to the first '~', then keep
    // only alphanumerics. (Never just strip symbols — that would leave the
    // prefix letters glued to the id and break the lookup.)
    const safeId = bareId(id);

    if (storageBackend === 'mongodb') {
        const doc = await mongoModel.findOne({ shortId: safeId });
        return doc ? doc.data : null;
    } else if (storageBackend === 'postgresql') {
        const result = await pgPool.query(
            'SELECT data FROM june_sessions WHERE short_id = $1',
            [safeId]
        );
        return result.rows[0] ? result.rows[0].data : null;
    } else if (storageBackend === 'file') {
        const s = fileStore.sessions[safeId];
        return s ? s.data : null;
    }

    return null;
}

/**
 * Persist app-state rows for a session. Called only when the budget gate decided
 * 'stored', so this is the one place app-state ever enters the vault.
 *
 * Rows are upserted (shortId, type, keyId) so a re-pair onto the same handle
 * refreshes instead of duplicating. Returns how many rows were written.
 *
 * @param {string} id  bare short id or prefixed handle
 * @param {Array<{type:string, id:string, value:string}>} rows  from harvestSnapshot()
 */
// ── testable builders (no I/O) ───────────────────────────────────────────────
/** Mongo bulkWrite ops for a key set: upsert on (shortId, type, keyId). */
function buildKeyUpserts(shortId, rows) {
    return rows.map((r) => ({
        updateOne: {
            filter: { shortId, type: r.type, keyId: r.id },
            update: { $set: { value: r.value } },
            upsert: true,
        },
    }));
}

/** Single-statement PG upsert for a key set: returns { sql, params }. */
function buildKeyInsert(shortId, rows) {
    const values = [];
    const params = [];
    rows.forEach((r, i) => {
        const b = i * 4;
        values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`);
        params.push(shortId, r.type, r.id, r.value);
    });
    return {
        sql: `INSERT INTO june_keys (short_id, type, key_id, value) VALUES ${values.join(',')}
              ON CONFLICT (short_id, type, key_id) DO UPDATE SET value = EXCLUDED.value`,
        params,
    };
}

async function saveKeys(id, rows) {
    const shortId = bareId(id);
    const list = (Array.isArray(rows) ? rows : []).filter(
        (r) => r && r.type && r.id && typeof r.value === 'string'
    );
    if (!shortId || list.length === 0) return 0;

    if (storageBackend === 'mongodb') {
        const res = await mongoKeyModel.bulkWrite(buildKeyUpserts(shortId, list), { ordered: false });
        return (res.upsertedCount || 0) + (res.modifiedCount || 0) + (res.matchedCount || 0);
    }

    if (storageBackend === 'postgresql') {
        const { sql, params } = buildKeyInsert(shortId, list);   // one round-trip, not one per row
        await pgPool.query(sql, params);
        return list.length;
    }

    if (storageBackend === 'file') {
        const existing = fileStore.keys[shortId] || [];
        const merged = new Map(existing.map((k) => [k.type + '\u0000' + k.id, k]));
        for (const r of list) merged.set(r.type + '\u0000' + r.id, { type: r.type, id: r.id, value: r.value });
        fileStore.keys[shortId] = [...merged.values()];
        writeFileStore();
        return list.length;
    }

    return 0;
}

/**
 * Read app-state rows for a handle. Returns [] when the session predates the
 * feature, was over budget, or the handle is unknown — callers treat all three
 * the same way (restore creds, rebuild keys from the seed).
 */
async function getKeys(id) {
    const shortId = bareId(id);
    if (!shortId) return [];

    if (storageBackend === 'mongodb') {
        const docs = await mongoKeyModel.find({ shortId }).lean();
        return docs.map((d) => ({ type: d.type, id: d.keyId, value: d.value }));
    }

    if (storageBackend === 'postgresql') {
        const r = await pgPool.query(
            'SELECT type, key_id, value FROM june_keys WHERE short_id = $1',
            [shortId]
        );
        return r.rows.map((d) => ({ type: d.type, id: d.key_id, value: d.value }));
    }

    if (storageBackend === 'file') {
        return (fileStore.keys[shortId] || []).map((k) => ({ type: k.type, id: k.id, value: k.value }));
    }

    return [];
}

/** How many sessions currently hold stored app-state (null if unimplemented). */
async function countWithAppState() {
    try {
        if (storageBackend === 'mongodb') {
            const ids = await mongoKeyModel.distinct('shortId');
            return ids.length;
        }
        if (storageBackend === 'postgresql') {
            const r = await pgPool.query('SELECT COUNT(DISTINCT short_id) AS n FROM june_keys');
            return Number(r.rows[0].n);
        }
        if (storageBackend === 'file') {
            return Object.keys(fileStore.keys).length;
        }
    } catch (_) {}
    return null;
}

module.exports = {
    init, isConfigured, saveSession, getSession, generateShortId, purgeOlderThan,
    countSessions, saveKeys, getKeys, countWithAppState, bareId, getBackend,
    // exported for tests (pure, no I/O)
    buildKeyUpserts, buildKeyInsert,
};
