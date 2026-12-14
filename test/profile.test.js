'use strict';

// HTTP coverage with a per-request Supabase fake. No Clerk or Supabase
// credentials are required. The real RPCs are exercised separately in SQL.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { createApiRouter } = require('../src/routes');
const { loadConfig } = require('../src/config');

const ID = 'user_profile_test';
const RECRUIT = { company_id: 8, is_commander: false };
const UNASSIGNED = { company_id: null, is_commander: false };
const COMMANDER = { company_id: null, is_commander: true };
const COMPANY = { id: 8, name: 'Example', batch_number: '01/26', start_date: '2026-12-07', end_date: '2027-01-22' };
const ANSWERS = {
  copingPreferences: ['calm', 'write'], supportPreference: 'menu_only',
  checkinTime: '22:30', onboardingCompleted: true,
};
const NOW = new Date('2026-12-13T16:00:00Z'); // First minute of week 2 in Singapore
let state;
let server;
let base;

beforeEach(() => {
  state = { membership: RECRUIT, settings: {}, when: NOW, calls: [], filters: [], errors: [] };
});

before(async () => {
  const db = {
    async rpc(name, args) {
      state.calls.push({ name, args });
      if (state.failure === name) return { error: { code: 'XX000', message: 'private details' } };
      if (name === 'my_membership') return { data: state.membership };
      if (name === 'commander_request') return { data: state.scope ?? { status: 'forbidden' } };
      if (name === 'my_settings') return { data: state.settings };
      if (name === 'save_my_settings') return { data: { ...state.settings, ...args.p_settings } };
      if (name === 'export_my_data') return { data: { profiles: [state.settings], journalEntries: [] } };
      throw new Error('Unexpected database request');
    },
    from(table) {
      assert.equal(table, 'company_recruits');
      return {
        select() { return this; },
        eq(field, value) { state.filters.push([field, value]); return this; },
        async maybeSingle() {
          if (state.failure === table) return { error: { code: 'XX000' } };
          return { data: { platoon: 2, section: 3, companies: COMPANY } };
        },
      };
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({
    config: loadConfig({}),
    logger: { error(name, fields) { state.errors.push({ name, fields }); }, warn() {}, info() {} },
    now: () => state.when,
    clerk: { verifySessionToken: async () => ({ userId: ID }) },
    supabase: { createUserClient: () => db },
  }));
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = 'http://127.0.0.1:' + server.address().port + '/api';
});

after(() => new Promise((resolve) => server.close(resolve)));

async function call(method, path, body, signedIn = true) {
  const headers = {};
  if (signedIn) headers.authorization = 'Bearer ' + randomUUID();
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

test('health is public and never depends on the database', async () => {
  const res = await call('GET', '/health', undefined, false);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.deepEqual(state.calls, []);
});

test('every personal route requires authentication', async () => {
  for (const [method, path] of [
    ['GET', '/me'], ['GET', '/me/onboarding'], ['PUT', '/me/onboarding'],
    ['PATCH', '/me/settings'], ['GET', '/me/export'],
  ]) {
    const res = await call(method, path, undefined, false);
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  }
  assert.deepEqual(state.calls, []);
});

test('GET me supplies safe defaults for a new user and no recruit scope for staff', async () => {
  for (const [membership, role] of [[UNASSIGNED, 'unassigned'], [COMMANDER, 'commander']]) {
    state.membership = membership;
    const res = await call('GET', '/me');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.deepEqual(res.body, {
      id: ID, role, company: null, platoon: null, section: null, bmtWeek: null,
      displayName: null, aiSummaries: false, disclosurePreference: 'any',
      copingPreferences: [], supportPreference: 'ask_me_first', checkinTime: null, onboardingCompleted: false,
    });
  }
  assert.deepEqual(state.filters, []);
  assert.deepEqual(state.calls.filter((call) => call.name === 'commander_request'), [
    { name: 'commander_request', args: { p_action: 'scope' } },
  ]);
});

test('GET me returns each verified staff role without exposing assignment data or trusting client roles', async () => {
  state.membership = COMMANDER;
  state.settings = { role: 'CO' };
  for (const role of ['CO', 'OC', 'PC', 'PS', 'SC']) {
    state.scope = { status: 'ok', role, companyId: 8, name: 'Example', platoon: 2, section: 1, children: [], highkeys: [] };
    const res = await call('GET', '/me?role=CO&companyId=99');
    assert.equal(res.status, 200);
    assert.equal(res.body.role, role);
    for (const field of ['company', 'bmtWeek', 'platoon', 'section']) assert.equal(res.body[field], null);
    for (const field of ['companyId', 'units', 'children', 'highkeys']) assert.equal(Object.hasOwn(res.body, field), false);
  }
  const lookups = state.calls.filter((call) => call.name === 'commander_request');
  assert.equal(lookups.length, 5);
  for (const lookup of lookups) assert.deepEqual(lookup.args, { p_action: 'scope' });
});

test('GET me keeps unverified staff restricted and reports a failed scope lookup', async () => {
  state.membership = COMMANDER;
  state.settings = { role: 'OC' };
  assert.equal((await call('GET', '/me?role=CO')).body.role, 'commander');
  state.scope = { status: 'ok', role: 'admin', children: [], highkeys: [] };
  assert.equal((await call('GET', '/me')).body.role, 'commander');
  state.failure = 'commander_request';
  const res = await call('GET', '/me');
  assert.equal(res.status, 500);
  assert.equal(res.body.error.code, 'DATABASE_ERROR');
});

test('GET me selects only the caller and computes the BMT week in Singapore', async () => {
  state.settings = { ...ANSWERS, displayName: 'Jun', aiSummaries: true, disclosurePreference: 'phone' };
  const res = await call('GET', '/me?userId=someone_else');
  assert.deepEqual(state.filters, [['user_id', ID], ['company_id', 8]]);
  assert.deepEqual(res.body, {
    id: ID, role: 'recruit', ...state.settings, platoon: 2, section: 3, bmtWeek: 2,
    company: { id: 8, name: 'Example', batchNumber: '01/26', startDate: '2026-12-07', endDate: '2027-01-22' },
  });
  state.when = new Date('2026-12-13T15:59:59Z');
  assert.equal((await call('GET', '/me')).body.bmtWeek, 1);
  state.when = new Date('2027-01-22T16:00:00Z');
  assert.equal((await call('GET', '/me')).body.bmtWeek, null);
  assert.equal(state.calls.some((call) => call.name === 'commander_request'), false);
});

test('onboarding reads and writes require enrolment as a recruit', async () => {
  for (const [membership, code] of [[UNASSIGNED, 'NOT_ENROLLED'], [COMMANDER, 'RECRUITS_ONLY']]) {
    state.membership = membership;
    for (const method of ['GET', 'PUT']) {
      const res = await call(method, '/me/onboarding', method === 'PUT' ? ANSWERS : undefined);
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, code);
    }
  }
  assert.ok(state.calls.every((c) => c.name === 'my_membership'));
});

test('GET and PUT onboarding return only the four answers, including a disabled reminder', async () => {
  state.settings = { ...ANSWERS, aiSummaries: true, displayName: 'Jun' };
  const read = await call('GET', '/me/onboarding');
  assert.deepEqual(read.body, ANSWERS);
  const updated = { ...ANSWERS, checkinTime: null, copingPreferences: [] };
  const res = await call('PUT', '/me/onboarding', updated);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, updated);
  assert.deepEqual(state.calls.at(-1), { name: 'save_my_settings', args: { p_settings: updated } });
});

test('PUT onboarding rejects incomplete, invalid, and unexpected answers before writing', async () => {
  for (const [body, code] of [
    [{}, 'INCOMPLETE_ONBOARDING'], [{ ...ANSWERS, aiSummaries: true }, 'UNKNOWN_FIELD'],
    [{ ...ANSWERS, copingPreferences: [''] }, 'INVALID_COPING_PREFERENCES'],
    [{ ...ANSWERS, copingPreferences: 'sleep' }, 'INVALID_COPING_PREFERENCES'],
    [{ ...ANSWERS, supportPreference: 'phone' }, 'INVALID_SUPPORT_PREFERENCE'],
    [{ ...ANSWERS, checkinTime: '24:00' }, 'INVALID_CHECKIN_TIME'],
    [{ ...ANSWERS, checkinTime: '8:00' }, 'INVALID_CHECKIN_TIME'],
    [{ ...ANSWERS, onboardingCompleted: 1 }, 'INVALID_ONBOARDING_COMPLETED'],
  ]) {
    const res = await call('PUT', '/me/onboarding', body);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, code);
  }
  assert.ok(state.calls.every((c) => c.name === 'my_membership'));
});

test('PATCH settings sends a single partial update and keeps the two support choices distinct', async () => {
  state.membership = UNASSIGNED;
  state.settings = { ...ANSWERS, aiSummaries: true };
  const patch = { displayName: 'Jun', aiSummaries: false, disclosurePreference: 'anonymous', checkinTime: '00:00' };
  const res = await call('PATCH', '/me/settings', { ...patch, displayName: '  Jun  ' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ...ANSWERS, ...patch });
  assert.deepEqual(state.calls.at(-1), { name: 'save_my_settings', args: { p_settings: patch } });
});

test('PATCH settings rejects unknown fields, empty changes, invalid consent, names and disclosure choices', async () => {
  for (const [body, code] of [
    [{ userId: 'someone_else' }, 'UNKNOWN_FIELD'], [{ role: 'commander' }, 'UNKNOWN_FIELD'],
    [[], 'INVALID_BODY'], [{}, 'NOTHING_TO_UPDATE'], [{ aiSummaries: 'false' }, 'INVALID_CONSENT'],
    [{ displayName: ' ' }, 'INVALID_DISPLAY_NAME'], [{ displayName: 'a'.repeat(81) }, 'INVALID_DISPLAY_NAME'],
    [{ disclosurePreference: 'menu_only' }, 'INVALID_DISCLOSURE_PREFERENCE'],
  ]) {
    const res = await call('PATCH', '/me/settings', body);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, code);
  }
  assert.ok(state.calls.every((c) => c.name === 'my_membership'));
});

test('GET export is a private download and never forwards a caller-supplied identity', async () => {
  state.membership = COMMANDER;
  state.settings = { displayName: 'Jun' };
  const res = await call('GET', '/me/export?userId=someone_else');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="steady-data.json"/);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.deepEqual(res.body, {
    id: ID, exportedAt: NOW.toISOString(), data: { profiles: [state.settings], journalEntries: [] },
  });
  assert.deepEqual(state.calls.at(-1), { name: 'export_my_data', args: undefined });
});

test('database errors never echo the underlying message or partially return an export', async () => {
  for (const [method, path, failure, body] of [
    ['GET', '/me', 'company_recruits'], ['GET', '/me/onboarding', 'my_settings'],
    ['PUT', '/me/onboarding', 'save_my_settings', ANSWERS], ['PATCH', '/me/settings', 'save_my_settings', { aiSummaries: true }],
    ['GET', '/me/export', 'export_my_data'],
  ]) {
    state.failure = failure;
    const res = await call(method, path, body);
    assert.equal(res.status, 500);
    assert.equal(res.body.error.code, 'DATABASE_ERROR');
    assert.equal(res.headers.has('content-disposition'), false);
    assert.doesNotMatch(JSON.stringify([state.errors, res.body]), /private details/);
  }
});
