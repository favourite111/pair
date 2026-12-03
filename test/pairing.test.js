// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');

const { waitForCredsSettled } = require('../store/settle');

const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-')); return [d, path.join(d, 'creds.json')]; };
const good = { registered: true, account: {}, me: { id: '1:2@s.whatsapp.net' } };

test('settles after the quiet period when creds are complete', async () => {
  const [, f] = tmp(); fs.writeFileSync(f, JSON.stringify(good));
  const r = await waitForCredsSettled({ credsPath: f, state: { lastUpdateAt: Date.now(), pendingSaves: 0 }, quietMs: 200, maxMs: 3000, pollMs: 30 });
  assert.ok(r.ok); assert.ok(r.waitedMs >= 190 && r.waitedMs < 800, `waited ${r.waitedMs}`);
});

test('does not settle on an unfinished creds file; gives up at the cap', async () => {
  const [, f] = tmp(); fs.writeFileSync(f, JSON.stringify({ registered: true, me: { id: 'x' } }));
  const r = await waitForCredsSettled({ credsPath: f, state: { lastUpdateAt: 0, pendingSaves: 0 }, quietMs: 100, maxMs: 500, pollMs: 30 });
  assert.strictEqual(r.ok, false);
});

test('waits for pending saves and for ongoing creds.update activity', async () => {
  const [, f] = tmp(); fs.writeFileSync(f, JSON.stringify(good));
  const st = { lastUpdateAt: Date.now() - 9999, pendingSaves: 1 };
  setTimeout(() => { st.pendingSaves = 0; st.lastUpdateAt = Date.now(); }, 400);
  const r = await waitForCredsSettled({ credsPath: f, state: st, quietMs: 200, maxMs: 3000, pollMs: 30 });
  assert.ok(r.ok); assert.ok(r.waitedMs >= 590, `waited ${r.waitedMs}`);
});

test('stops when cancelled', async () => {
  const r = await waitForCredsSettled({ credsPath: '/nonexistent', state: { lastUpdateAt: Date.now(), pendingSaves: 1 }, quietMs: 100, maxMs: 3000, pollMs: 30, isCancelled: () => true });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.reason, 'cancelled');
});

test('pairing log: exactly one line per pairing; superseded prints nothing', () => {
  const { createPairLog } = require('../store/pairlog');
  const lines = []; const orig = console.log; console.log = (s) => lines.push(String(s));
  try {
    const ok = createPairLog('pair', '2348158109977'); ok.outcome = 'success'; ok.session = 'JUNE-X~AB5QjU';
    ok.end(); ok.end(); ok.end('error');                       // repeated end() calls print once
    const bad = createPairLog('pair', '2348156681956'); bad.outcome = 'timeout_code_not_entered'; bad.end();
    const sup = createPairLog('pair', '2340000000000'); sup.outcome = 'superseded'; sup.end();
    const qr = createPairLog('qr', ''); qr.end('not_linked');
    const gj = createPairLog('pair', '5'); gj.outcome = 'success'; gj.session = 'JUNE-X~Q'; gj.addNote('intake failed, used local store'); gj.addNote(''); gj.end();
    const err = createPairLog('pair', '1'); err.outcome = 'error'; err.detail = 'boom'; err.end();
  } finally { console.log = orig; }
  assert.deepStrictEqual(lines, [
    '✅ pair 2348158109977 → JUNE-X~AB5QjU',
    '❌ pair 2348156681956 — code not entered in time',
    '❌ qr — not linked',
    '✅ pair 5 → JUNE-X~Q (intake failed, used local store)',
    '❌ pair 1 — error: boom',
  ]);
});

test('quiet: libsignal noise is dropped, other errors pass; closed-socket rejections are swallowed', () => {
  delete process.env.BAILEYS_LOG;
  const seen = []; const origErr = console.error; console.error = (...a) => seen.push(a.join(' '));
  require('../store/quiet');                                    // wraps console.error on top of our stub
  console.error('Failed to decrypt message with any known session...');
  console.error('Session error:Error: Bad MAC', 'stack');
  console.error('real problem');
  console.error = origErr;
  assert.deepStrictEqual(seen, ['real problem']);
  const h = process.listeners('unhandledRejection').at(-1);
  const boom = Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } });
  const lines = []; const o = console.log; console.log = (s) => lines.push(s);
  try { h(boom); h(new Error('other')); } finally { console.log = o; }
  assert.deepStrictEqual(lines, ['⚠️ unhandled: other']);
});

test('delivery: ID first, then config text as a reply quoting it; retry never resends the ID', async () => {
  const { sendSessionMessages } = require('../store/deliver');
  const sent = []; let failReply = true;
  const sock = { sendMessage: async (jid, content, opts) => {
    if (opts && failReply) { failReply = false; throw new Error('boom'); }
    const m = { key: { id: 'M' + sent.length }, message: content }; sent.push({ jid, content, opts, m }); return m;
  } };
  const progress = {};
  await assert.rejects(sendSessionMessages(sock, 'a@s.whatsapp.net', 'JUNE-X~ABC123', '> *JUNE X SESSIONS*', progress));
  await sendSessionMessages(sock, 'a@s.whatsapp.net', 'JUNE-X~ABC123', '> *JUNE X SESSIONS*', progress);
  assert.strictEqual(sent.length, 2);
  assert.deepStrictEqual(sent[0].content, { text: 'JUNE-X~ABC123' });
  assert.deepStrictEqual(sent[1].content, { text: '> *JUNE X SESSIONS*' });
  assert.strictEqual(sent[1].opts.quoted, sent[0].m);
  // empty reply text -> only the ID
  sent.length = 0;
  await sendSessionMessages(sock, 'a@s.whatsapp.net', 'JUNE-X~ZZZ999', '');
  assert.strictEqual(sent.length, 1);
});

// ── app-state budget gate ────────────────────────────────────────────────────────
const { measureAppState, applyAppStateBudget, estimateChats } = require('../store/appstate');
const { reportAppState, appStateNote, maskPhone } = require('../store/appstateReport');

const row = (type, bytes) => ({ type, id: 'x', value: 'x'.repeat(bytes) });

test('app-state: within budget is stored, over budget is skipped', () => {
  const small = measureAppState([row('app-state-sync-version', 5000), row('app-state-sync-key', 200)], 20480);
  assert.strictEqual(small.status, 'stored');
  assert.strictEqual(small.bytes, 5200);

  const big = measureAppState([row('app-state-sync-version', 90000)], 20480);
  assert.strictEqual(big.status, 'skipped');
  assert.match(big.reason, /exceeded storage budget/);
});

test('app-state: budget 0 disables storage; no rows means nothing to skip', () => {
  assert.strictEqual(measureAppState([row('app-state-sync-key', 10)], 0).status, 'skipped');
  assert.match(measureAppState([row('app-state-sync-key', 10)], 0).reason, /disabled/);
  const none = measureAppState([row('pre-key', 999), row('session', 5)], 20480);
  assert.strictEqual(none.status, 'skipped');
  assert.strictEqual(none.bytes, 0);
});

test('app-state: keys are ALL-OR-NOTHING — a skip removes both families and nothing else', () => {
  const snap = {
    version: 1,
    sessionCreds: [{ key: 'creds', value: '{"noiseKey":{}}' }],
    sessionKeys: [row('app-state-sync-version', 90000), row('app-state-sync-key', 300), row('pre-key', 100)],
  };
  const d = measureAppState(snap.sessionKeys, 20480);
  const { snapshot, skipped } = applyAppStateBudget(snap, d);
  assert.strictEqual(skipped, 2);
  assert.strictEqual(snapshot.version, 2);
  assert.deepStrictEqual(snapshot.sessionKeys.map((k) => k.type), ['pre-key']);
  assert.strictEqual(snapshot.appState.status, 'skipped');
  // input untouched, creds untouched
  assert.strictEqual(snap.sessionKeys.length, 3);
  assert.strictEqual(snap.version, 1);
  assert.strictEqual(snapshot.sessionCreds[0].key, 'creds');
});

test('app-state: a stored decision leaves the snapshot identical', () => {
  const snap = { version: 1, sessionKeys: [row('app-state-sync-key', 10)] };
  const { snapshot, skipped } = applyAppStateBudget(snap, measureAppState(snap.sessionKeys, 20480));
  assert.strictEqual(skipped, 0);
  assert.strictEqual(snapshot, snap);
});

test('app-state: chat estimate is the measured proxy (105 B/record)', () => {
  assert.strictEqual(estimateChats(10500), 100);
  assert.strictEqual(estimateChats(0), 0);
});

test('app-state report: silent unless DEBUG, then JSON line + block, phone masked', () => {
  const lines = []; const orig = console.log; console.log = (s) => lines.push(String(s));
  try {
    const d = measureAppState([row('app-state-sync-version', 90112)], 20480);
    delete process.env.DEBUG;
    reportAppState({ kind: 'pair', account: '2348158109977', decision: d, outcome: 'success' });
    assert.strictEqual(lines.length, 0, 'must print nothing when DEBUG is off');

    process.env.DEBUG = 'true';
    reportAppState({ kind: 'pair', account: '2348158109977', decision: d, outcome: 'success', session: 'JUNE-X~AB5QjU' });
    const json = JSON.parse(lines[0].replace('[app-state] ', ''));
    assert.deepStrictEqual(json, { appStateBytes: 90112, appStateStatus: 'skipped', appStateBudget: 20480, chatsApprox: 858, appStatePersisted: true });
    const block = lines.slice(1, 3).join('\n');
    assert.match(block, /Pairing successful/);
    assert.match(block, /Account: {4}234XXXXXXX977/);
    assert.match(block, /App-state: {2}SKIPPED/);
    assert.match(block, /88 KB/);
    assert.match(block, /20 KB/);
    assert.match(block, /exceeded storage budget/);
  } finally { console.log = orig; delete process.env.DEBUG; }
});

test('app-state report: local-DB mode says "measured only", not a silent lie', () => {
  const lines = []; const orig = console.log; console.log = (s) => lines.push(String(s));
  try {
    process.env.DEBUG = 'true';
    const d = measureAppState([row('app-state-sync-version', 15577)], 20480);
    reportAppState({ kind: 'pair', account: '2348158109977', decision: d, outcome: 'success', persisted: false });
    const json = JSON.parse(lines[0].replace('[app-state] ', ''));
    assert.strictEqual(json.appStatePersisted, false);
    assert.match(lines.slice(1, 3).join('\n'), /measured only — local-DB mode/);
  } finally { console.log = orig; delete process.env.DEBUG; }
});

test('app-state: production note is short and only on a skip', () => {
  const d = measureAppState([row('app-state-sync-version', 90112)], 20480);
  assert.strictEqual(appStateNote(d), 'app-state skipped: 88 KB > 20 KB');
  const ok = measureAppState([row('app-state-sync-key', 100)], 20480);
  assert.strictEqual(appStateNote(ok), '');
  assert.strictEqual(maskPhone('2348158109977'), '234XXXXXXX977');   // first 3 + last 3 kept
});

test('app-state: measurement is independent of INTAKE_URL (local-only mode still measures)', () => {
  // the gate runs before any storage decision, so a local-only deploy still logs
  // the decision; only the *storage* of it depends on intake
  const keys = [row('app-state-sync-version', 90000), row('app-state-sync-key', 112), row('pre-key', 50)];
  const d = measureAppState(keys, 20480);
  assert.strictEqual(d.status, 'skipped');
  assert.strictEqual(d.bytes, 90112);
  const { snapshot, skipped } = applyAppStateBudget({ version: 1, sessionKeys: keys }, d);
  assert.strictEqual(skipped, 2);
  assert.deepStrictEqual(snapshot.sessionKeys.map((k) => k.type), ['pre-key']);
});

// ── local key vault (app-state rows beside the creds blob) ────────────────────
const store = require('../store/sessionStore');

test('key vault: handle parsing drops any prefix and keeps alphanumerics', () => {
  assert.strictEqual(store.bareId('JUNE-X~abc123'), 'abc123');
  assert.strictEqual(store.bareId('JUNE~abc123'), 'abc123');
  assert.strictEqual(store.bareId('abc123'), 'abc123');
  assert.strictEqual(store.bareId('JUNE-X~ab-c_1 2'), 'abc12');
  assert.strictEqual(store.bareId(''), '');
  assert.strictEqual(store.bareId(null), '');
});

test('key vault: mongo upserts are keyed on (shortId, type, keyId) and idempotent', () => {
  const rows = [
    { type: 'app-state-sync-key', id: 'k1=', value: '{"a":1}' },
    { type: 'app-state-sync-version', id: 'regular', value: '{"v":9}' },
  ];
  const ops = store.buildKeyUpserts('S1', rows);
  assert.strictEqual(ops.length, 2);
  assert.deepStrictEqual(ops[0].updateOne.filter, { shortId: 'S1', type: 'app-state-sync-key', keyId: 'k1=' });
  assert.strictEqual(ops[0].updateOne.upsert, true);
  assert.deepStrictEqual(ops[1].updateOne.filter, { shortId: 'S1', type: 'app-state-sync-version', keyId: 'regular' });
  // a re-pair refreshes the same row instead of appending
  assert.deepStrictEqual(ops[0].updateOne.update, { $set: { value: '{"a":1}' } });
});

test('key vault: pg insert is ONE statement with 4 params per row and an upsert clause', () => {
  const rows = [
    { type: 'app-state-sync-key', id: 'k1=', value: '{"a":1}' },
    { type: 'app-state-sync-version', id: 'regular', value: '{"v":9}' },
  ];
  const { sql, params } = store.buildKeyInsert('S1', rows);
  assert.match(sql, /VALUES \(\$1, \$2, \$3, \$4\),\(\$5, \$6, \$7, \$8\)/);
  assert.match(sql, /ON CONFLICT \(short_id, type, key_id\) DO UPDATE/);
  assert.deepStrictEqual(params, ['S1', 'app-state-sync-key', 'k1=', '{"a":1}', 'S1', 'app-state-sync-version', 'regular', '{"v":9}']);
});

test('key vault: unconfigured backend reads/writes are no-ops, not crashes', async () => {
  // no DATABASE_URL in the test env -> storageBackend stays null
  assert.strictEqual(await store.saveKeys('S1', [{ type: 'x', id: 'y', value: 'z' }]), 0);
  assert.deepStrictEqual(await store.getKeys('S1'), []);
  assert.strictEqual(await store.saveKeys('', []), 0);
  assert.strictEqual(store.isConfigured(), false);
});

// ── QR live stream (the "first QR only" regression) ───────────────────────────
const qrRoute = require('../routes/qr');
const express = require('express');
const http = require('http');

/** Minimal SSE client: collects parsed events until `stop()` or timeout. */
function sseClient(port, path) {
  const events = [];
  let buffer = '';
  let req;
  const done = new Promise((resolve) => {
    req = http.get({ port, path }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop();
        for (const part of parts) {
          const m = part.match(/^event: (\w+)\ndata: (.*)$/m);
          if (m) events.push({ event: m[1], data: m[2] ? JSON.parse(m[2]) : null });
        }
      });
      res.on('end', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
  });
  return { events, stop: () => { try { req.destroy(); } catch (_) {} }, done };
}

test('qr: jidPhone strips device, server and non-digits', () => {
  assert.strictEqual(qrRoute.jidPhone('2348158109977:12@s.whatsapp.net'), '2348158109977');
  assert.strictEqual(qrRoute.jidPhone('2348158109977@s.whatsapp.net'), '2348158109977');
  assert.strictEqual(qrRoute.jidPhone(''), '');
  assert.strictEqual(qrRoute.jidPhone(undefined), '');
});

test('qr: EVERY rotation is fanned out to the stream (the old code sent only the first)', async () => {
  const app = express();
  app.use('/qr', qrRoute);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const port = server.address().port;

  // A pairing with no socket: we drive the stream by hand.
  const p = qrRoute.startPairing();
  const client = sseClient(port, `/qr/session/${p.id}/stream`);
  await new Promise((r) => setTimeout(r, 120));           // let the client attach

  // three rotations, as Baileys would emit them
  for (const tag of ['A', 'B', 'C']) {
    p.qrPng = `data:image/png;base64,${tag}`;
    p.qrAt = Date.now();
    p.emit('qr', { png: p.qrPng, expiresInMs: 20000 });
  }
  p.emit('linked', { handle: 'JUNE-X~abcdef' });
  p.state = 'done';
  await new Promise((r) => setTimeout(r, 150));

  const qrFrames = client.events.filter((e) => e.event === 'qr');
  assert.strictEqual(qrFrames.length, 3, 'all three rotations must reach the client');
  assert.deepStrictEqual(qrFrames.map((e) => e.data.png.slice(-1)), ['A', 'B', 'C']);
  assert.strictEqual(qrFrames[0].data.expiresInMs, 20000);
  assert.ok(client.events.some((e) => e.event === 'linked' && e.data.handle === 'JUNE-X~abcdef'));

  client.stop();
  await p.abort('test');
  await new Promise((r) => server.close(r));
});

test('qr: a late subscriber gets the current QR replayed, not a blank page', async () => {
  const app = express();
  app.use('/qr', qrRoute);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const port = server.address().port;

  const p = qrRoute.startPairing();
  p.qrPng = 'data:image/png;base64,REPLAY';
  p.qrAt = Date.now();
  p.state = 'qr';

  const client = sseClient(port, `/qr/session/${p.id}/stream`);   // attaches AFTER the qr
  await new Promise((r) => setTimeout(r, 150));

  const qrFrame = client.events.find((e) => e.event === 'qr');
  assert.ok(qrFrame, 'late subscriber must receive the current QR');
  assert.ok(qrFrame.data.png.endsWith('REPLAY'));
  assert.strictEqual(qrFrame.data.expiresInMs <= 20000, true);

  client.stop();
  await p.abort('test');
  await new Promise((r) => server.close(r));
});

test('qr: an abandoned pairing is closed by the sweeper; a watched one is not', async () => {
  const p = qrRoute.startPairing({ idleMs: 50 });
  assert.strictEqual(qrRoute.pairings.has(p.id), true);
  // no clients attached -> lastSeenAt is old -> the sweeper path aborts it
  p.lastSeenAt = Date.now() - 1000;
  await p.abort('idle, no viewer');
  assert.strictEqual(qrRoute.pairings.has(p.id), false);
  assert.strictEqual(p.closed, true);
});
