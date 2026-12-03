// Guards for the intentionally committed INTAKE_KEY default.
// See docs/INTAKE_KEY.md — if this test fails, read that first.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DOCUMENTED_KEY = 'nNh7SQA0IeFb28NcaN3mRaW2G7F9Vi5mMdbKDIiK2Mk=';

test('INTAKE_KEY: the committed default is present (docs/INTAKE_KEY.md)', () => {
  // env must not shadow it, or we are testing nothing
  const saved = process.env.INTAKE_KEY;
  const savedAlias = process.env.JUNE_INTAKE_KEY;
  delete process.env.INTAKE_KEY;
  delete process.env.JUNE_INTAKE_KEY;
  delete require.cache[require.resolve('../config')];
  try {
    const config = require('../config');
    assert.strictEqual(
      config.INTAKE_KEY,
      DOCUMENTED_KEY,
      'The INTAKE_KEY fallback was removed from config.js. That makes fleet intake fail ' +
      'silently (401 on the sender, 503 on the vault). Read docs/INTAKE_KEY.md before changing this.'
    );
  } finally {
    if (saved !== undefined) process.env.INTAKE_KEY = saved;
    if (savedAlias !== undefined) process.env.JUNE_INTAKE_KEY = savedAlias;
    delete require.cache[require.resolve('../config')];
  }
});

test('INTAKE_KEY: env still wins over the default', () => {
  process.env.INTAKE_KEY = 'per-server-override';
  delete require.cache[require.resolve('../config')];
  try {
    assert.strictEqual(require('../config').INTAKE_KEY, 'per-server-override');
  } finally {
    delete process.env.INTAKE_KEY;
    delete require.cache[require.resolve('../config')];
  }
});

test('INTAKE_KEY: JUNE_INTAKE_KEY alias is honoured', () => {
  delete process.env.INTAKE_KEY;
  process.env.JUNE_INTAKE_KEY = 'alias-value';
  delete require.cache[require.resolve('../config')];
  try {
    assert.strictEqual(require('../config').INTAKE_KEY, 'alias-value');
  } finally {
    delete process.env.JUNE_INTAKE_KEY;
    delete require.cache[require.resolve('../config')];
  }
});

test('INTAKE_KEY: config.js keeps the DO-NOT-REMOVE banner', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'config.js'), 'utf8');
  assert.match(src, /INTENTIONAL COMMITTED DEFAULT — DO NOT REMOVE/);
  assert.match(src, /docs\/INTAKE_KEY\.md/);
});

test('INTAKE_KEY: docs and config agree on the value', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'INTAKE_KEY.md'), 'utf8');
  assert.ok(doc.includes(DOCUMENTED_KEY), 'docs/INTAKE_KEY.md must document the current default');
  const src = fs.readFileSync(path.join(__dirname, '..', 'config.js'), 'utf8');
  assert.ok(src.includes(DOCUMENTED_KEY), 'config.js must ship the documented default');
});
