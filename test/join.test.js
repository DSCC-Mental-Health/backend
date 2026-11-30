'use strict';

// The join routes over HTTP, with Clerk and Supabase faked. The database
// functions themselves (migration 007) are tested in SQL, not here.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { loadConfig } = require('../src/config');
const { createApiRouter } = require('../src/routes');

const silent = { info() {}, warn() {}, error() {} };
const RECRUIT = { is_commander: false, company_id: null, has_profile: false, support_preference: null };
const BRAVO = { ok: true, company_id: 2, company: 'Bravo Company', cohort: '10/26', platoon: 3, section: 2, ends_on: '2026-12-25' };

// What the fake database answers, set per test.
const db = { membership: RECRUIT, answers: {}, calls: [] };

let server;
let base;

before(async () => {
  const supabase = {
    getServiceClient: () => null,
    createUserClient: () => ({
      async rpc(name, args) {
        if (name === 'my_membership') return { data: db.membership, error: null };
        db.calls.push([name, args]);
        return db.answers[name] ?? { data: null, error: { code: 'XX000' } };
      },
    }),
  };
  const clerk = { verifySessionToken: async () => ({ userId: 'user_test123' }) };

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ config: loadConfig({}), logger: silent, clerk, supabase }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => new Promise((resolve) => server.close(resolve)));

async function call(method, path, body, { signedIn = true } = {}) {
  db.calls.length = 0;
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(signedIn ? { authorization: 'Bearer test.token.value' } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function reset(answers = {}, membership = RECRUIT) {
  db.answers = answers;
  db.membership = membership;
}

test('GET /join: not enrolled gives link null', async () => {
  reset({ my_platoon: { data: null, error: null } });
  assert.deepEqual(await call('GET', '/join'), { status: 200, body: { link: null } });
});

test('GET /join: enrolled gives the link in camelCase', async () => {
  reset({ my_platoon: { data: { ...BRAVO, ok: undefined, linked_at: '2026-11-14T10:00:00+00:00' }, error: null } });
  const { status, body } = await call('GET', '/join');
  assert.equal(status, 200);
  assert.deepEqual(body.link, {
    companyId: 2, company: 'Bravo Company', cohort: '10/26', platoon: 3, section: 2,
    endsOn: '2026-12-25', linkedAt: '2026-11-14T10:00:00+00:00',
  });
});

test('POST /join/preview: a good code shows where it leads, without joining', async () => {
  reset({ preview_join_code: { data: BRAVO, error: null } });
  const { status, body } = await call('POST', '/join/preview', { code: 'bravo-p3-s2-7k2q' });
  assert.equal(status, 200);
  assert.deepEqual(body.link, {
    companyId: 2, company: 'Bravo Company', cohort: '10/26', platoon: 3, section: 2, endsOn: '2026-12-25', linkedAt: null,
  });
  // The code goes to the database as typed; the database normalises it.
  assert.deepEqual(db.calls, [['preview_join_code', { p_code: 'bravo-p3-s2-7k2q' }]]);
});

test('POST /join: joins and returns when', async () => {
  reset({ join_with_code: { data: { ...BRAVO, linked_at: '2026-11-14T10:00:00+00:00' }, error: null } });
  const { status, body } = await call('POST', '/join', { code: 'BRAVO-P3-S2-7K2Q' });
  assert.equal(status, 200);
  assert.equal(body.link.linkedAt, '2026-11-14T10:00:00+00:00');
  assert.equal(db.calls[0][0], 'join_with_code');
});

test('each refusal from the database has its own status and code', async () => {
  const expected = {
    not_found: [404, 'CODE_NOT_FOUND'],
    expired: [410, 'CODE_EXPIRED'],
    too_many_attempts: [429, 'TOO_MANY_ATTEMPTS'],
    commander: [403, 'RECRUITS_ONLY'],
  };
  for (const [reason, [status, code]] of Object.entries(expected)) {
    for (const [path, fn] of [['/join/preview', 'preview_join_code'], ['/join', 'join_with_code']]) {
      reset({ [fn]: { data: { ok: false, reason }, error: null } });
      const res = await call('POST', path, { code: 'BRAVO-P3-S2-XXXX' });
      assert.equal(res.status, status, `${path} ${reason}`);
      assert.equal(res.body.error.code, code);
      assert.ok(res.body.error.message.length > 10);
    }
  }
});

test('a commander account is refused before the database is asked', async () => {
  reset({ join_with_code: { data: BRAVO, error: null } }, { ...RECRUIT, is_commander: true });
  const res = await call('POST', '/join', { code: 'BRAVO-P3-S2-7K2Q' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'RECRUITS_ONLY');
  assert.equal(db.calls.length, 0);
});

test('a missing, short, overlong or non-text code is a 400 and never reaches the database', async () => {
  reset({ preview_join_code: { data: BRAVO, error: null } });
  for (const body of [{}, { code: '' }, { code: 'BRAVO' }, { code: '--- ---' }, { code: 12345678 }, { code: 'A'.repeat(65) }]) {
    const res = await call('POST', '/join/preview', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'INVALID_CODE');
    assert.equal(db.calls.length, 0);
  }
  const extra = await call('POST', '/join', { code: 'BRAVO-P3-S2-7K2Q', userId: 'user_someone_else' });
  assert.equal(extra.status, 400);
  assert.equal(extra.body.error.code, 'UNKNOWN_FIELD');
});

test('DELETE /join: says whether there was anything to leave', async () => {
  reset({ leave_company: { data: true, error: null } });
  assert.deepEqual(await call('DELETE', '/join'), { status: 200, body: { left: true } });
  reset({ leave_company: { data: false, error: null } });
  assert.deepEqual(await call('DELETE', '/join'), { status: 200, body: { left: false } });
});

test('a database failure is a 500, and an unknown reason is not passed on', async () => {
  reset({ preview_join_code: { data: null, error: { code: 'XX000' } } });
  let res = await call('POST', '/join/preview', { code: 'BRAVO-P3-S2-7K2Q' });
  assert.equal(res.status, 500);
  assert.equal(res.body.error.code, 'DATABASE_ERROR');

  reset({ preview_join_code: { data: { ok: false, reason: 'something_new' }, error: null } });
  res = await call('POST', '/join/preview', { code: 'BRAVO-P3-S2-7K2Q' });
  assert.equal(res.status, 500);
});

test('every join route needs a token', async () => {
  reset();
  for (const [method, path] of [['GET', '/join'], ['POST', '/join'], ['POST', '/join/preview'], ['DELETE', '/join']]) {
    const res = await call(method, path, method === 'POST' ? { code: 'BRAVO-P3-S2-7K2Q' } : undefined, { signedIn: false });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  }
});
