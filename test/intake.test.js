// Contract tests for the fleet intake endpoint. These exercise the real Express
// router with a stubbed storage backend, so no database is needed.
const test = require('node:test');
const assert = require('node:assert');

const store = require('../store/sessionStore');
const express = require('express');

// ── stub the storage layer before the router is required ─────────────────────
const saved = { sessions: [], keys: [] };
store.isConfigured = () => true;
store.saveSession = async (blob) => { saved.sessions.push(blob); return 'abc123'; };
store.saveKeys = async (id, rows) => { saved.keys.push({ id, rows }); return rows.length; };

process.env.INTAKE_KEY = 'test-key';
const intakeRoute = require('../routes/intake');

const credsValue = JSON.stringify({ noiseKey: { private: 'x' }, me: { id: '234@x' } });
const verRow = { type: 'app-state-sync-version', id: 'regular', value: JSON.stringify({ version: 5, hash: 'h' }) };
const keyRow = { type: 'app-state-sync-key', id: 'k1=', value: JSON.stringify({ keyData: {} }) };

async function withServer(fn) {
  const app = express();
  app.use(express.json({ limit: '30mb' }));
  app.use('/intake', intakeRoute);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function post(base, body, key = 'test-key') {
  return fetch(`${base}/intake/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

const snapshot = (extra = {}) => ({
  version: 2,
  sessionCreds: [{ key: 'creds', value: credsValue }],
  sessionKeys: [],
  ...extra,
});

test('intake: app-state rows supplied by the sender are stored and reported', async () => {
  saved.sessions.length = 0; saved.keys.length = 0;
  await withServer(async (base) => {
    const r = await post(base, { phone: '2348158109977', snapshot: snapshot({ sessionKeys: [verRow, keyRow] }) });
    const body = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(body.handle, 'JUNE-X~abc123');
    assert.strictEqual(body.appState, 'stored');
    assert.strictEqual(body.appStateRows, 2);
    assert.strictEqual(saved.keys[0].id, 'abc123');
    assert.deepStrictEqual(saved.keys[0].rows.map((x) => x.type), ['app-state-sync-version', 'app-state-sync-key']);
  });
});

test('intake: an over-budget snapshot arrives without app-state and still mints a handle', async () => {
  saved.sessions.length = 0; saved.keys.length = 0;
  await withServer(async (base) => {
    // this is exactly what the sending site produces after the budget gate skipped it
    const r = await post(base, {
      phone: '2348158109977',
      snapshot: snapshot({ sessionKeys: [{ type: 'pre-key', id: '1', value: '{}' }] }),
    });
    const body = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(body.appState, 'none');
    assert.strictEqual(body.appStateRows, 0);
    assert.strictEqual(saved.keys.length, 0, 'pre-keys must never be persisted');
    assert.strictEqual(saved.sessions.length, 1, 'the creds row is still stored');
  });
});

test('intake: a malformed app-state row is rejected before anything is written', async () => {
  saved.sessions.length = 0; saved.keys.length = 0;
  await withServer(async (base) => {
    const r = await post(base, {
      phone: '2348158109977',
      snapshot: snapshot({ sessionKeys: [{ type: 'app-state-sync-key', id: 'k1=', value: 'not json' }] }),
    });
    assert.strictEqual(r.status, 400);
    assert.strictEqual((await r.json()).error, 'bad_key_row');
    assert.strictEqual(saved.sessions.length, 0, 'no partial write');
    assert.strictEqual(saved.keys.length, 0);
  });
});

test('intake: a key-write failure never costs the session', async () => {
  saved.sessions.length = 0; saved.keys.length = 0;
  const realSaveKeys = store.saveKeys;
  store.saveKeys = async () => { throw new Error('mongo down'); };
  try {
    await withServer(async (base) => {
      const r = await post(base, { phone: '234', snapshot: snapshot({ sessionKeys: [verRow] }) });
      const body = await r.json();
      assert.strictEqual(r.status, 200, 'the handle must still be issued');
      assert.strictEqual(body.appState, 'none');
      assert.strictEqual(saved.sessions.length, 1);
    });
  } finally {
    store.saveKeys = realSaveKeys;
  }
});

test('intake: auth and creds validation still gate the route', async () => {
  await withServer(async (base) => {
    assert.strictEqual((await post(base, { phone: '234' }, 'wrong-key')).status, 401);
    const noCreds = await post(base, { phone: '234', snapshot: { sessionKeys: [] } });
    assert.strictEqual(noCreds.status, 400);
    assert.strictEqual((await noCreds.json()).error, 'bad_snapshot');
    const badCreds = await post(base, { phone: '234', snapshot: { sessionCreds: [{ key: 'creds', value: '{"x":1}' }] } });
    assert.strictEqual(badCreds.status, 400);
    assert.strictEqual((await badCreds.json()).error, 'bad_creds');
  });
});
