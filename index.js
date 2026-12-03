require("./store/quiet");   // keep third-party noise out of the log (must come first)
const express = require("express");
const path = require("path");
const bodyParser = require("body-parser");
const config = require("./config");
const { PORT } = config;
const { qrRoute, pairRoute } = require("./routes");
const sessionStore = require("./store/sessionStore");
const { init, isConfigured, getSession, getKeys, bareId } = sessionStore;
const { checkConfig, reportPreflight } = require("./store/preflight");
const app = express();
app.set("json spaces", 2);

require("events").EventEmitter.defaultMaxListeners = 2000;

app.use(bodyParser.json({ limit: '30mb' })); // absorb fat legacy pushes; nothing here uses them
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

// Pages are static files with __BOT_REPO__ placeholders, injected at request
// time so the "Source" link always follows the BOT_REPO env var (cached per value).
const pageCache = new Map();
function sendPage(name) {
    return (req, res) => {
        try {
            const repo = config.BOT_REPO;
            const key = name + "|" + repo;
            if (!pageCache.has(key)) {
                pageCache.set(key, require("fs")
                    .readFileSync(path.join(__dirname, "public", name), "utf8")
                    .split("__BOT_REPO__").join(repo));
            }
            res.type("html").send(pageCache.get(key));
        } catch (err) {
            res.status(500).send("Error serving page: " + err.message);
        }
    };
}

app.get("/pair", sendPage("pair.html"));
app.get("/", sendPage("index.html"));
app.get("/qr", sendPage("qr.html"));
// Pairing gate: set false by the startup check when storage/config is unusable.
// /session reads keep working either way, so already-issued handles stay usable.
let pairingEnabled = true;
const pairingGate = (req, res, next) => {
    if (pairingEnabled) return next();
    return res.status(503).json({
        code: "Server storage is not configured. Contact the admin — no session can be issued right now.",
        error: "pairing_disabled",
    });
};

app.use("/qr", pairingGate, qrRoute);
app.use("/code", pairingGate, pairRoute);
app.use("/intake", require("./routes/intake"));

app.get("/session/:id", async (req, res) => {
    if (!isConfigured()) {
        return res.status(503).send("No database configured on this server.");
    }
    try {
        const session = await getSession(req.params.id);
        if (!session) {
            return res.status(404).send("Session not found.");
        }
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.send(session);
    } catch (e) {
        res.status(500).send("Error retrieving session.");
    }
});

// App-state rows for a handle. Same auth posture as /session/:id for now (see
// CODE_AUDIT.md C2) — both must be tightened together.
app.get("/session/:id/keys", async (req, res) => {
    if (!isConfigured()) {
        return res.status(503).json({ ok: false, error: "no_storage" });
    }
    const shortId = bareId(req.params.id);
    if (!shortId) {
        return res.status(400).json({ ok: false, error: "bad_handle" });
    }
    try {
        const keys = await getKeys(shortId);
        return res.json({
            ok: true,
            handle: req.params.id,
            shortId,
            count: keys.length,
            // Empty means: predates the feature, was over budget, or unknown handle.
            // Bots treat all three the same — restore creds, rebuild keys from the seed.
            appState: keys.length > 0 ? "stored" : "none",
            keys,
        });
    } catch (e) {
        return res.status(500).json({ ok: false, error: "retrieve_failed" });
    }
});

app.get("/health", (req, res) => {
    res.json({
        status: 200,
        success: true,
        service: "June X Sessions",
        storage: isConfigured() ? (sessionStore.getBackend ? sessionStore.getBackend() : "database") : "none",
        timestamp: new Date().toISOString(),
    });
});

// Closing sockets explicitly on redeploy: PM2/Koyeb send SIGTERM, and an open
// Baileys socket would otherwise linger until the host kills it mid-pairing.
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, async () => {
        try {
            const route = require('./routes/qr');
            const pending = route.pairings ? [...route.pairings.values()] : [];
            await Promise.all(pending.map((p) => p.abort('shutdown')));
        } catch (_) {}
        process.exit(0);
    });
}

app.listen(PORT, config.HOST, () => {
    console.log(
        `\nDeployment Successful!\n\n June X Session Server listening on http://${config.HOST}:${PORT}` +
        `\n (if this port is not your panel's allocated port, set PORT=<allocated port> in the panel env)`,
    );
    // init() first: the guard needs to know whether storage actually connected.
    Promise.resolve(init(config))
        .then(() => {
            const result = checkConfig(config, sessionStore);
            const ok = reportPreflight(result);
            // Refusing up-front beats refusing after the user has linked: a pairing that
            // cannot be stored would otherwise burn a live code and drop the credentials.
            if (!ok) {
                pairingEnabled = false;
                console.error('Pairing is DISABLED until the errors above are fixed. Reading stored sessions still works.');
            }
        })
        .catch((e) => {
            pairingEnabled = false;
            console.error('Startup failed:', e.message);
        });
});

module.exports = app;
