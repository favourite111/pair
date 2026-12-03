# Fleet intake contract

Two servers, two roles:

| role | what it runs | env |
|---|---|---|
| **pairing site** (this repo, e.g. Koyeb/Render) | `/code`, `/qr`, `GET /session/:id` | `INTAKE_URL`, `INTAKE_KEY` point at the vault |
| **session vault / main server** | `POST /intake/session`, holds the handles | `INTAKE_KEY` must match |

When `INTAKE_URL` is set, the pairing site mints handles in the **vault** instead
of its own database. When it is not set, everything stays local. Both paths now
behave the same way for app-state.

---

## POST /intake/session

```
POST <INTAKE_URL>
Authorization: Bearer <INTAKE_KEY>
content-type: application/json
```

### Request

```jsonc
{
  "phone": "2348158109977",
  "snapshot": {
    "version": 2,                       // 2 = sender measures app-state; 1/absent = old sender
    "createdAt": 1750000000000,
    "sessionCreds": [
      { "key": "creds", "value": "<creds.json as a string>", "updated_at": 1750000000000 }
    ],
    "sessionKeys": [
      // app-state — kept only when the sender's budget allowed it
      { "type": "app-state-sync-key",     "id": "<base64 key id>", "value": "<JSON>", "updated_at": 0 },
      { "type": "app-state-sync-version", "id": "regular",         "value": "<JSON>", "updated_at": 0 },
      // everything else (pre-key, session, sender-key, identity-key, …) — ignored by the vault
      { "type": "pre-key", "id": "123", "value": "<JSON>", "updated_at": 0 }
    ],
    "sessionAuthMeta": [{ "key": "status", "value": "verified" }]
  }
}
```

Notes:

- `appState` may also be present (`{status:"skipped", bytes, budget}`) when the
  sender's gate dropped the rows. It is informational; the vault keys off
  `sessionKeys`, not this field.
- **Pre-keys / session / sender keys are never persisted.** Bots rebuild them
  from the creds seed (the static-blob contract).
- app-state is **all-or-nothing**: rows of one family without the other are
  worse than none (`Invalid patch mac`), so a sender must drop both or keep both.

### Response

```jsonc
// 200 — stored
{
  "ok": true,
  "handle": "JUNE-X~abc123",
  "token": "JUNE-X~abc123",
  "appState": "stored",     // "stored" | "none"
  "appStateRows": 2
}
```

```jsonc
// 400 bad_snapshot | bad_creds | bad_key_row   — nothing written
// 401 unauthorized                             — bad key
// 429 rate_limited                             — 20/hour/IP
// 503 intake_disabled | no_storage             — server misconfigured
// 500 store_failed                             — database error
{ "ok": false, "error": "bad_key_row", "message": "…" }
```

### Guarantees the receiver makes

1. **Validation before writing.** A malformed app-state row aborts the request
   with `400` and **no partial write** — no orphan creds row, no half a key set.
2. **App-state failure never costs the session.** If `saveKeys()` throws (DB
   hiccup), the handle is still minted and `appState` comes back `"none"`.
   The bot then degrades to "no chatModify" instead of failing to load.
3. **Cascade on delete.** PG: `june_keys` has `ON DELETE CASCADE`. Mongo: the
   TTL purge deletes the key rows for the sessions it expires.
4. **Idempotent refresh.** Accepting the same handle again upserts
   `(shortId, type, keyId)` rather than appending.

---

## What the bot asks for afterwards

```
GET  /session/:id          → text/plain   gzip+b64(creds.json)     (unchanged)
GET  /session/:id/keys     → JSON         { ok, count, appState, keys:[{type,id,value}] }
```

`keys: []` with `appState: "none"` covers three cases deliberately — the handle
predates the feature, the account was over budget, or the handle is unknown. Bots
treat all three identically: restore creds, rebuild Signal keys from the seed,
and accept that `chatModify()` (archive/pin/mute/star/labels) is unavailable.

**Skipped app-state is a feature cut, not a broken session.** Messages, sending,
mark-read receipts and delete-for-everyone all work without it — mark-read goes
out as a receipt (`messages-send.js:105`), and delete-for-everyone is a
`protocolMessage` revoke, neither of which touches app state.

---

## Deploying the two servers in order

1. **Vault first.** Deploy this repo (or your main server) with
   `INTAKE_KEY=<secret>`. Version 2 snapshots and `/session/:id/keys` must exist
   there before senders start relying on them.
2. **Then the pairing site.** Set `INTAKE_URL` + `INTAKE_KEY`. Set
   `APP_STATE_BUDGET` on **both** (the sender decides, the vault stores).
3. **Verify.** One pairing on the site should log:

```
[pair xxxx] app-state: 15577 B across 32 key rows (budget 20480)
[pair xxxx] intake → JUNE-X~Z34EAJ · app-state stored
```

and on the vault:

```
[intake] stored session → JUNE-X~Z34EAJ · app-state stored (27 rows)
```

4. **Sanity check the read path:**
   ```
   curl -s https://<vault>/session/JUNE-X~Z34EAJ/keys | jq '.count, .appState'
   ```

If step 3 says `app-state none` while the sender said `stored`, the two servers
are on different `APP_STATE_BUDGET` values, or the vault predates this change.
