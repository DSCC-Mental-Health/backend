'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { loadConfig } = require('../src/config');
const { createApiRouter } = require('../src/routes');
const { meetsReportingMinimum } = require('../src/services/commanderService');

const silent = { info() {}, warn() {}, error() {} };
const company = '/companies/8';
const events = company + '/highkeys';
const codes = company + '/codes';
const reports = ['overview', 'patterns', 'insights'];
const routes = [
  ['GET', '/scope'], ...reports.map((path) => ['GET', '/' + path]),
  ['POST', events], ['PATCH', events + '/1'], ['DELETE', events + '/1'],
  ['GET', codes], ['POST', codes], ['PATCH', codes + '/2'],
];
const calls = [];
let server;
let base;
let response;
let commander;
let clock = 0;

before(async () => {
  const supabase = {
    getServiceClient: () => { throw new Error('No service-role access'); },
    createUserClient: () => ({
      async rpc(fn, args) {
        if (fn === 'my_membership') return { data: { is_commander: commander, company_id: 8 } };
        assert.equal(fn, 'commander_request');
        calls.push(args);
        return response;
      },
    }),
  };
  const clerk = { verifySessionToken: async () => ({ userId: 'user_staff' }) };
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ config: loadConfig({}), clerk, supabase, logger: silent, limitNow: () => clock }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port + '/api/commander';
});

after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  calls.length = 0;
  clock += 61000;
  commander = true;
  response = { data: { status: 'forbidden' } };
});

async function call(method, path, body, signedIn = true) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(signedIn && { authorization: 'Bearer ' + randomUUID() }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, cache: res.headers.get('cache-control'), body: res.status === 204 ? null : await res.json() };
}

test('all ten commander routes require authentication and a database commander row', async () => {
  commander = false;
  for (const [method, path] of routes) {
    assert.equal((await call(method, path, undefined, false)).status, 401);
    const res = await call(method, path);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'COMMANDERS_ONLY');
  }
  assert.equal(calls.length, 0);
});

test('every commander request fails closed for a missing or mismatched staff assignment', async () => {
  for (const [method, path] of routes) {
    const res = await call(method, path);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'OUT_OF_SCOPE');
  }
  assert.equal(calls.length, routes.length);
});

test('scope exposes only assigned units and named milestones, no roster or private columns', async () => {
  for (const role of ['CO', 'OC', 'PC', 'PS', 'SC']) {
    const platoon = ['PC', 'PS', 'SC'].includes(role) ? 2 : null;
    const section = role === 'SC' ? 3 : null;
    response.data = {
      status: 'ok', companyId: 8, role, name: 'Company', platoon, section,
      children: ['SC', 'CO'].includes(role) ? [] : [3],
      highkeys: [{ highkeyId: 5, name: 'Field camp', user_id: 'private' }], roster: ['private'],
    };
    const res = await call('GET', '/scope');
    assert.equal(res.status, 200);
    assert.equal(res.cache, 'private, no-store');
    assert.equal(res.body.reportingEnabled, false);
    assert.equal(res.body.minimumParticipants, 10);
    const [unit] = res.body.units;
    assert.equal(unit.canEditHighkeys, role === 'OC' || role === 'PC');
    assert.equal(unit.unitType, section ? 'section' : platoon ? 'platoon' : 'company');
    if (role === 'PC') assert.equal(unit.children[0].section, 3);
    if (role === 'OC') assert.equal(unit.children[0].platoon, 3);
    assert.equal(JSON.stringify(res.body).includes('private'), false);
    assert.deepEqual(calls.at(-1), { p_action: 'scope' });
  }
});

test('the minimum is ten distinct participants and malformed counts fail closed', () => {
  for (const count of [0, 1, 5, 9, 9.5, 10.5, '10', null, undefined, NaN, Infinity]) {
    assert.equal(meetsReportingMinimum(count), false);
  }
  assert.equal(meetsReportingMinimum(10), true);
  assert.equal(meetsReportingMinimum(11), true);
});

test('a hidden or missing subgroup also suppresses the parent and siblings', () => {
  assert.equal(meetsReportingMinimum(30, []), false);
  assert.equal(meetsReportingMinimum(30, null), false);
  assert.equal(meetsReportingMinimum(29, [10, 10, 9]), false);
  assert.equal(meetsReportingMinimum(29, [10, 10]), false);
  assert.equal(meetsReportingMinimum(30, [10, null, 20]), false);
  assert.equal(meetsReportingMinimum(30, [20, 20]), false);
  assert.equal(meetsReportingMinimum(30, [10, 10, 10]), true);
});

test('all reports stay disabled below, at and above the minimum even if SQL returns metrics', async () => {
  for (const path of reports) {
    for (const checkedIn of [undefined, 9, 10, 100]) {
      response.data = { status: checkedIn === undefined ? 'disabled' : 'ok', checkedIn, reportingEnabled: true };
      const res = await call('GET', '/' + path + '?unitType=section&companyId=8&platoon=2&unitId=3');
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { error: { code: 'FEATURE_DISABLED', message: 'Group reports are not available yet.' } });
      assert.deepEqual(calls.at(-1), { p_action: path, p_company_id: 8, p_platoon: 2, p_section: 3, p_days: 7 });
    }
  }
});

test('rejects ambiguous unit coordinates, extra fields and arbitrary time windows', async () => {
  response.data = { status: 'invalid' };
  for (const query of ['unitType=company&unitId=8&companyId=9', 'unitType=company&unitId=8&days=0',
    'unitType=platoon&unitId=1', 'unitType=section&companyId=8&section=2',
    'unitType=company&companyId=8&minimumParticipants=1', 'unitType=company&companyId=8&reportingEnabled=true',
    'unitType=company&companyId=8&role=OC', 'unitType=company&unitId=8&section=1']) {
    assert.equal((await call('GET', '/overview?' + query)).status, 400);
    assert.deepEqual(calls.at(-1), { p_action: 'overview', p_invalid: true });
  }
});

test('add, edit and remove a milestone, preserving omitted fields', async () => {
  const event = { highkeyId: 1, name: 'Confinement', weekNumber: 1, scheduledDate: null };
  response.data = { status: 'ok', event: { ...event, internal: true } };
  const added = await call('POST', events, { highkeyId: 1, weekNumber: 1 });
  assert.equal(added.status, 201);
  assert.deepEqual(added.body, { event });
  assert.deepEqual(calls.at(-1), { p_action: 'add', p_company_id: 8, p_highkey_id: 1, p_changes: { weekNumber: 1 } });
  const patch = { scheduledDate: '2028-02-29' };
  assert.equal((await call('PATCH', events + '/1', patch)).status, 200);
  assert.deepEqual(calls.at(-1), { p_action: 'edit', p_company_id: 8, p_highkey_id: 1, p_changes: patch });
  assert.equal((await call('DELETE', events + '/1')).status, 204);
  assert.deepEqual(calls.at(-1), { p_action: 'remove', p_company_id: 8, p_highkey_id: 1 });
});

test('invalid milestone input and identity overrides never reach the operation', async () => {
  response.data = { status: 'invalid' };
  for (const body of [{}, { weekNumber: 1 }, { highkeyId: 1 }, { weekNumber: 21, highkeyId: 1 },
    { scheduledDate: '2026-02-29', highkeyId: 1 }, { scheduledDate: '2026-13-01', highkeyId: 1 },
    { weekNumber: 1, highkeyId: 1, userId: 2 }]) {
    assert.equal((await call('POST', events, body)).status, 400);
    assert.deepEqual(calls.at(-1), { p_action: 'add', p_company_id: 8, p_invalid: true });
  }
  assert.equal((await call('PATCH', events + '/1', { highkeyId: 2 })).body.error.code, 'UNKNOWN_FIELD');
  assert.equal((await call('DELETE', events + '/1', { actor: 2 })).body.error.code, 'UNKNOWN_FIELD');
});

test('list, issue and disable a section code without exposing issuer identity', async () => {
  const row = { id: 2, code: 'TESTP2S3' + randomUUID().slice(0, 4).toUpperCase(),
    platoon: 2, section: 3, active: true, expiresAt: null, created_by: 'private' };
  response.data = { status: 'ok', codes: [row], code: row };
  const list = await call('GET', codes);
  assert.equal(list.status, 200);
  assert.equal(list.body.codes.length, 1);
  assert.equal(list.body.codes[0].code.split('-').length, 4);
  assert.equal(list.body.codes[0].created_by, undefined);
  assert.equal((await call('POST', codes, { platoon: 2, section: 3 })).status, 201);
  assert.deepEqual(calls.at(-1), { p_action: 'create_code', p_company_id: 8, p_platoon: 2, p_section: 3 });
  row.active = false;
  assert.equal((await call('PATCH', codes + '/2', { active: false })).body.code.active, false);
  assert.deepEqual(calls.at(-1), { p_action: 'disable_code', p_company_id: 8, p_code_id: 2 });
});

test('rejects self-chosen codes, invalid section numbers and reactivation', async () => {
  response.data = { status: 'invalid' };
  for (const body of [{ platoon: 0, section: 1 }, { platoon: 1, section: 21 }, { platoon: 1, section: 2, code: '' }]) {
    assert.equal((await call('POST', codes, body)).status, 400);
    assert.deepEqual(calls.at(-1), { p_action: 'create_code', p_company_id: 8, p_invalid: true });
  }
  assert.equal((await call('PATCH', codes + '/2', { active: true })).body.error.code, 'INVALID_CODE_STATUS');
});

test('safe error codes for conflicts, expired companies, lookup failures and failed audit writes', async () => {
  for (const [status, expected, code] of [['duplicate', 409, 'ALREADY_EXISTS'], ['ended', 410, 'COMPANY_ENDED'],
    ['not_found', 404, 'EVENT_NOT_FOUND'], ['retry', 503, 'CODE_UNAVAILABLE'], ['unexpected', 500, 'DATABASE_ERROR']]) {
    response.data = { status };
    const res = await call('POST', codes, { platoon: 2, section: 1 });
    assert.equal(res.status, expected);
    assert.equal(res.body.error.code, code);
  }
  response = { error: { code: 'XX000', message: 'private' } };
  const failed = await call('GET', '/scope');
  assert.equal(failed.status, 500);
  assert.equal(JSON.stringify(failed.body).includes('private'), false);
});
