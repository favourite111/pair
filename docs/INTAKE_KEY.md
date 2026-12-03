# INTAKE_KEY — the committed default

## Why this file exists

`config.js` ships a **hardcoded fallback** for `INTAKE_KEY`. That is deliberate
and it has been removed by accident before, so the rule is written down here
rather than living in one person's head.

```
INTAKE_KEY: process.env.INTAKE_KEY || process.env.JUNE_INTAKE_KEY || "nNh7…Mk="
```

Current value (also pinned by `test/config.test.js` so a deletion fails CI):

```
nNh7SQA0IeFb28NcaN3mRaW2G7F9Vi5mMdbKDIiK2Mk=
```

## Why a default at all

`INTAKE_KEY` has two roles, and both fail *quietly* when it is empty:

| role | where | what "empty" looks like when it breaks |
|---|---|---|
| **sender** | `routes/pair.js`, `routes/qr.js` | `INTAKE_URL` set but no key → the vault returns `401 unauthorized` on every push. The site silently falls back to **local** storage, so users get handles that only work on that one server. Nothing in the pairing log looks wrong. |
| **receiver** | `routes/intake.js` | unset key → `503 intake_disabled`. Every other site in the fleet can no longer mint canonical `JUNE-X~` handles. |

Both are "working" states as far as the code is concerned, which is exactly why
they are dangerous. A committed default means a fresh deploy, a missing env var,
or a forgotten dashboard setting cannot silently split the fleet.

## Consequences you accept by keeping it

- **The key is not a secret any more.** It has been in git history since
  `a41b91a` (30 Oct 2026) and is in this file. Anyone with repo access has it.
- Therefore: **repo must stay private.** If it is ever made public or forked
  publicly, rotate immediately — see below.
- Do not reuse this value for anything else. It is this vault's key and nothing
  more.
- Protection against abuse is not the key, it is:
  - the per-IP rate limiter in `routes/intake.js` (20 requests/hour/IP)
  - the vault being reachable only by the pairing sites
  - `INPUT` validation on every row before anything is written

## DO NOT REMOVE

`config.js` carries this banner above the line:

```
// ── INTENTIONAL COMMITTED DEFAULT — DO NOT REMOVE ────────────────────────
```

Guards in place so it cannot vanish silently:

1. **`test/config.test.js`** asserts the fallback equals the documented value.
   Removing it turns the suite red with a message pointing here.
2. **`store/preflight.js`** warns at boot when the key in use is the leaked one
   (`⚠️ config: INTAKE_KEY is the value that was committed to git history`), so
   you can see at a glance whether a server is on the shared default or has been
   overridden.
3. **This document**, linked from `config.js`, `README.md` and `.env.example`.

If a future change needs to make the default env-only, that change must:
update `docs/INTAKE_KEY.md`, update `test/config.test.js`, remove the banner in
`config.js`, and set the variable in **every** deployment — sender and vault.
That is a coordinated release, not a one-line cleanup.

## Rotating the key

Rotation is a deploy step, not a code step:

1. Generate a new value:
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
2. Set it as `INTAKE_KEY` on **the vault first** (the receiver). It keeps
   accepting the old value for as long as `config.js` still ships it, so there is
   no downtime window if you deploy the sender next.
3. Set the same value on **every pairing site** (`INTAKE_URL` sender).
4. Update the fallback in `config.js` **and** the value in this file **and** the
   assertion in `test/config.test.js`, then redeploy everything.
5. Remove the old value from `store/preflight.js`'s "leaked" list once nothing
   uses it, so the warning stays meaningful.
6. Verify with one pairing per site:

   ```
   [pair xxxx] intake → JUNE-X~ab12cd · app-state stored
   ```
   and on the vault:
   ```
   [intake] stored session → JUNE-X~ab12cd · app-state stored (27 rows)
   ```

   `HTTP 401` on the sender means the two sides disagree — check both env vars
   before anything else.

## Checklist for anyone touching config

- [ ] `INTAKE_KEY` fallback still present in `config.js`
- [ ] `test/config.test.js` green
- [ ] `docs/INTAKE_KEY.md` value matches `config.js`
- [ ] `.env.example` still says a default is shipped (it does, in the INTAKE block)
- [ ] Boot log free of `INTAKE_KEY is the value that was committed to git history`
      **unless** you are deliberately still on the default
