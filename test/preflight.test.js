const test = require('node:test');
const assert = require('node:assert');
const { checkConfig, reportPreflight, REVOKED_INTAKE_KEYS } = require('../store/preflight');

const okStore = { isConfigured: () => true };
const noStore = { isConfigured: () => false };
const base = { SESSION_PREFIX: 'JUNE-X~', APP_STATE_BUDGET: 20480, INTAKE_URL: '', INTAKE_KEY: '' };

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('preflight: healthy config produces no errors and no warnings', () => {
  withEnv({ SESSION_ID_LENGTH: undefined }, () => {
    const r = checkConfig(base, okStore);
    assert.deepStrictEqual(r.errors, []);
    assert.deepStrictEqual(r.warnings, []);
    assert.strictEqual(reportPreflight(r, { log: () => {}, error: () => {} }), true);
  });
});

test('preflight: no storage is a hard error and disables pairing', () => {
  const r = checkConfig(base, noStore);
  assert.strictEqual(r.errors.length, 1);
  assert.match(r.errors[0], /DATABASE_URL/);
  assert.strictEqual(reportPreflight(r, { log: () => {}, error: () => {} }), false);
});

test('preflight: SESSION_ID_LENGTH is validated at boot, not after the link', () => {
  withEnv({ SESSION_ID_LENGTH: '99' }, () => {
    const r = checkConfig(base, okStore);
    assert.strictEqual(r.errors.length, 1);
    assert.match(r.errors[0], /SESSION_ID_LENGTH/);
  });
  withEnv({ SESSION_ID_LENGTH: 'abc' }, () => {
    assert.match(checkConfig(base, okStore).errors[0], /SESSION_ID_LENGTH/);
  });
  withEnv({ SESSION_ID_LENGTH: '8' }, () => {
    assert.deepStrictEqual(checkConfig(base, okStore).errors, []);
  });
});

test('preflight: intake misconfigurations are warnings, not refusals', () => {
  const noKey = checkConfig({ ...base, INTAKE_URL: 'https://vault/x' }, okStore);
  assert.deepStrictEqual(noKey.errors, []);
  assert.match(noKey.warnings.join(' '), /INTAKE_KEY is empty/);

  const noUrl = checkConfig({ ...base, INTAKE_KEY: 'k' }, okStore);
  assert.match(noUrl.warnings.join(' '), /INTAKE_URL is empty/);

  const badUrl = checkConfig({ ...base, INTAKE_URL: 'vault/x', INTAKE_KEY: 'k' }, okStore);
  assert.match(badUrl.warnings.join(' '), /does not look like an http/);
});

test('preflight: the shared committed default is called out at boot', () => {
  const shared = [...REVOKED_INTAKE_KEYS][0];
  const r = checkConfig({ ...base, INTAKE_URL: 'https://vault/x', INTAKE_KEY: shared }, okStore);
  assert.match(r.warnings.join(' '), /shared committed default/);
  assert.match(r.warnings.join(' '), /docs\/INTAKE_KEY\.md/);
  // a private key raises nothing
  const quiet = checkConfig({ ...base, INTAKE_URL: 'https://vault/x', INTAKE_KEY: 'a-private-value' }, okStore);
  assert.deepStrictEqual(quiet.warnings, []);
});

test('preflight: tiny or invalid budgets are warned about', () => {
  assert.match(checkConfig({ ...base, APP_STATE_BUDGET: 512 }, okStore).warnings.join(' '), /smaller than a single app-state key/);
  assert.match(checkConfig({ ...base, APP_STATE_BUDGET: -5 }, okStore).warnings.join(' '), /not a non-negative number/);
});

test('preflight: a prefix without "~" warns because handle lookups depend on it', () => {
  const r = checkConfig({ ...base, SESSION_PREFIX: 'JUNEX' }, okStore);
  assert.match(r.warnings.join(' '), /no "~"/);
});
