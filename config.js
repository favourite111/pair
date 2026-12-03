require('dotenv').config();

module.exports = {
    // Delete stored sessions older than this many days (checked at startup and every 6h). Default 30.
    // Set SESSION_TTL_DAYS=0 to keep everything forever. Bots that re-fetch a deleted session ID will fail.
    SESSION_TTL_DAYS: process.env.SESSION_TTL_DAYS === undefined || process.env.SESSION_TTL_DAYS === '' ? 30 : (parseFloat(process.env.SESSION_TTL_DAYS) || 0),
    // How long after the connection opens to wait for credentials to stop changing before reading them.
    // Session is read once WhatsApp has been quiet for SESSION_SETTLE_MS (cap SESSION_SETTLE_MAX_MS).
    SESSION_SETTLE_MS: parseInt(process.env.SESSION_SETTLE_MS, 10) || 4000,
    SESSION_SETTLE_MAX_MS: parseInt(process.env.SESSION_SETTLE_MAX_MS, 10) || 20000,
    // App-state storage budget, in bytes. App-state (chat/label/archive sync) is the only
    // irreplaceable part of a session and the only part that grows with chat count
    // (~105 B per chat). Measured at pairing time: within budget -> stored (full
    // chatModify support); over budget -> skipped (messages/mark-read still work, but
    // archive/pin/mute/star/labels stop). 20 KB ~= 300 chats. 0 = never store it.
    APP_STATE_BUDGET: process.env.APP_STATE_BUDGET !== undefined && process.env.APP_STATE_BUDGET !== ''
        ? (parseInt(process.env.APP_STATE_BUDGET, 10) || 0)
        : 20480,
    // Baileys' own (very verbose, JSON) logger. Off unless BAILEYS_LOG=debug|trace — DEBUG alone no longer floods the log.
    BAILEYS_LOG: process.env.BAILEYS_LOG || "",
    // Linked-device identity shown in WhatsApp > Linked devices. Format "os:Browser" with os = ubuntu | macos | windows.
    // Some accounts reject the Mac OS/Safari identity (official WhatsApp Web = Chrome/Linux works), so default to ubuntu:Chrome.
    PAIR_BROWSER: process.env.PAIR_BROWSER || "ubuntu:Chrome",
    // Port to listen on. Hosting panels assign a port and use different env var
    // names for it (PORT, SERVER_PORT, APP_PORT, HTTP_PORT, RAILWAY_PORT, …), so
    // try them all. FALLBACK 50900. If your panel shows an "allocated port",
    // set PORT=<that number> in the panel's env vars to be certain.
    PORT: (() => {
      const raw =
        process.env.PORT ||
        process.env.SERVER_PORT ||
        process.env.APP_PORT ||
        process.env.HTTP_PORT ||
        process.env.RAILWAY_PORT ||
        process.env.KOYEB_PORT ||
        process.env.RENDER_PORT ||
        process.env.VCAP_APP_PORT ||
        50900;
      const n = parseInt(raw, 10);
      return Number.isFinite(n) && n > 0 ? n : 50900;
    })(),
    // Bind address — must be 0.0.0.0 so the panel's port mapping can reach it.
    HOST: process.env.HOST || process.env.BIND_HOST || "0.0.0.0",
    // set DEBUG=true for full per-event pairing logs (default: quiet)
    DEBUG: /^(1|true|yes|on)$/i.test(String(process.env.DEBUG || '')),
    SESSION_PREFIX: process.env.SESSION_PREFIX || "JUNE-X~",
    DATABASE_URL: process.env.DATABASE_URL || "",
    BOT_REPO: process.env.BOT_REPO || "https://github.com/eminentboy11/velvet-sparrow-sessions",
    // Text of the reply that quotes the session ID message. Empty = send the ID only. (Replaces MSG_FOOTER.)
    SESSION_REPLY_TEXT: process.env.SESSION_REPLY_TEXT !== undefined ? process.env.SESSION_REPLY_TEXT : "> *JUNE X SESSIONS*",
    // Main June session server (dbapi) intake — when set, fresh sessions are
    // pushed there and the returned fleet-wide JUNE-X~ handle is delivered
    // instead of a local one. Leave empty to use local database IDs only.
    INTAKE_URL: process.env.INTAKE_URL || "",
    // ── INTENTIONAL COMMITTED DEFAULT — DO NOT REMOVE ────────────────────────
    // This default exists so a missing env var cannot silently break fleet intake:
    // unset INTAKE_KEY means routes/intake.js answers 503 intake_disabled and every
    // paired session quietly falls back to local storage instead of the shared
    // vault. That failure is invisible in the logs and was hit in production once.
    //
    // Canonical documentation, rotation procedure and the "don't drop this again"
    // checklist: docs/INTAKE_KEY.md
    // A regression test pins this value: test/config.test.js
    //
    // Env always wins. Set INTAKE_KEY (or JUNE_INTAKE_KEY) to override per server.
    // ──────────────────────────────────────────────────────────────────────────
    INTAKE_KEY: process.env.INTAKE_KEY || process.env.JUNE_INTAKE_KEY || "nNh7SQA0IeFb28NcaN3mRaW2G7F9Vi5mMdbKDIiK2Mk=",
};
