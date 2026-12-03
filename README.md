# velvet-sparrow-sessions

WhatsApp session server for the **June X** fleet — pairing-code + QR login, short session IDs only (`JUNE-X~` + 6 chars), MongoDB or PostgreSQL storage.

> Forked from [mrfr8nk/sessions-server](https://github.com/mrfr8nk/sessions-server) (MIT). Rebranded for June X — pairing logic unchanged, internals cleaned.

## Endpoints

| Route | What it does |
|---|---|
| `DATABASE_URL` | **required** | `postgresql://…` (Neon/Supabase/…) or `mongodb(srv)://…` (Atlas). Without it pairing is refused — there is no long-session fallback. |
| `SESSION_PREFIX` | `JUNE-X~` | Session ID prefix |
| `SESSION_ID_LENGTH` | `6` | Random part length of short IDs (4–20). Default gives 13-char handles (`JUNE-X~abcdef`) |
| `SESSION_REPLY_TEXT` | `> *JUNE X SESSIONS*` | Delivery is two plain messages: the session ID first, then this text sent as a reply quoting it. Empty = ID only. (Replaces `MSG_FOOTER`.) |
| `PAIR_BROWSER` | `ubuntu:Chrome` | Linked-device identity shown in WhatsApp. Format `os:Browser` (`ubuntu`, `macos`, `windows`). Some accounts refuse `macos:Safari` and fail with "Couldn't link device"; Chrome on Ubuntu is accepted. |
| `GET /qr` | — | QR page (static UI). Starts a pairing via `POST /qr/session/pair`, then streams codes from `GET /qr/session/:id/stream` (SSE: `qr`, `status`, `linked`, `error`, `heartbeat`). Every rotation is pushed — the page no longer freezes on the first code. `GET /qr/session/:id/state` is a JSON fallback; `DELETE /qr/session/:id` cancels. `QR_IDLE_CLOSE_MS` (default `90000`) closes an abandoned pairing. |
| `GET /session/:id/keys` | — | App-state rows for a handle: `{ok, shortId, count, appState:"stored"\|"none", keys:[{type,id,value}]}`. Empty `keys` means predates the feature, over budget, or unknown handle — bots treat all three the same. Stored beside the creds blob in `june_keys` (Mongo) / `june_keys` (PG, cascades on session delete). |
| `APP_STATE_BUDGET` | `20480` | Bytes of app-state (chat/label/archive sync) a session may store. Within budget → stored, so archive/pin/mute/star/labels work. Over budget → **skipped before it is sent**, so those stop but messages, mark-read receipts and delete-for-everyone still work. `0` = never store (pre-B behaviour, now logged). Measured once at pairing; never deleted afterwards. With `DEBUG=true` every pairing prints a JSON line `[app-state] {appStateBytes, appStateStatus, appStateBudget}` plus a readable block. |
| `DEBUG` | `false` | `true` = extra per-event debug lines (disconnect reasons, `creds.update`). Off = exactly **one log line per pairing** (`✅ pair 2348… → JUNE-X~…` or `❌ pair 2348… — reason`). Does not turn on Baileys' own JSON log. |
| `BAILEYS_LOG` | _(off)_ | Set to `debug` or `trace` to see Baileys' raw JSON log. Leave empty in production. |
| `SESSION_TTL_DAYS` | `30` | Stored sessions older than this many days are deleted (checked at startup and every 6 h). `0` = keep forever. A bot that re-fetches a deleted session ID will fail to load it. |
| `SESSION_SETTLE_MS` | `4000` | After the link completes, the session is sent once WhatsApp has stopped changing the credentials for this long (and `creds.json` is complete). Raise it if bots ever fail to load a fresh session. |
| `SESSION_SETTLE_MAX_MS` | `20000` | Hard cap on that wait; the session is sent anyway when it expires. |
| `INTAKE_URL` | *(empty)* | Optional: main June server intake endpoint (`https://…/v1/intake/session`). When set (with `INTAKE_KEY`), fresh sessions are pushed to the fleet vault and the returned handle works on **any** June X pairing site. |
| `INTAKE_KEY` | *(committed default)* | The main server's `JUNE_INTAKE_KEY` (sent as Bearer). A fallback ships in `config.js` **on purpose** so a missing env var cannot silently break fleet intake — it is not a secret. Read [`docs/INTAKE_KEY.md`](docs/INTAKE_KEY.md) before changing or removing it. |
| `PORT` | `50900` | Listen port |

## Deploy

### Render
1. New → Web Service → connect this repo
2. Build `npm install` · Start `npm start` · Health check `/health`
3. Env vars: set `DATABASE_URL` (the rest have June X defaults)
4. Or import `render.yaml` (Blueprint) — everything pre-filled

### Koyeb
1. Create Service → GitHub → this repo
2. Builder: Buildpack · Run: `npm start` · Port: `50900` (or leave auto)
3. Env vars: same as above (`DATABASE_URL` is the only required one)

### Heroku
Deploy button in `app.json`, or:
```
heroku create
heroku config:set DATABASE_URL=postgres://… SESSION_PREFIX=JUNE-X~
git push heroku main
```

**Free-tier tip:** Render/Koyeb free instances sleep after ~15 min idle. Add an uptime monitor pinging `/health` every 10 minutes so pairing never hits a cold start.

## Multi-site intake (how the fleet stays connected)

**Key handling: [`docs/INTAKE_KEY.md`](docs/INTAKE_KEY.md)** — the committed `INTAKE_KEY`
default, why it exists, how to rotate it, and what fails silently without it.

**Full wire contract: [`docs/INTAKE_CONTRACT.md`](docs/INTAKE_CONTRACT.md).** Order of
deployment matters: vault first, pairing site second.



When `INTAKE_URL` + `INTAKE_KEY` are configured, pairing on **this** site
registers the session in the **main** June session server's vault and delivers
the canonical `JUNE-X~xxxxxx` handle — the same handle a pairing done on the
main site would produce. Bots fetch it by handle exactly as usual, so it does
not matter which pairing site a user visited. If intake is unset or unreachable,
the site falls back to its own database IDs. Snapshots are version 2: the sending site measures app-state against `APP_STATE_BUDGET` and either includes it (stored in the vault's `june_keys`, readable via `GET /session/:id/keys`) or deliberately omits it — the response's `appState` field says which.

## Local run

```
cp .env.example .env   # add your DATABASE_URL
npm install
npm start              # or: node index.js
```

## License

MIT — see LICENSE (original copyright retained per MIT).
