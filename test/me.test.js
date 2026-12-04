'use strict';

// DELETE /api/me over HTTP, with Clerk (verifier and Backend API) and
// Supabase faked. delete_my_account() itself (migration 008) is tested in SQL.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { loadConfig } = require('../src/config');
const { createApiRouter } = require('../src/routes');

const silent = { info() {}, warn() {}, error() {} };
const MEMBERSHIP = { is_commander: false, company_id: 2, has_profile: true, support_preference: null };

// Set per test.
const state = { rpc: {}, calls: [], clerkDeleted: [], clerkError: null, user: {}, getUserError: null };

function clerkError(status) {
  const err = new Error('clerk');
  err.status = status;
  return err;
}

async function start(clerkAdmin) {
  const supabase = {
    getServiceClient: () => null,
    createUserClient: () => ({
      async rpc(name) {
        if (name === 'my_membership') return { data: MEMBERSHIP, error: null };
        state.calls.push(name);
        return state.rpc[name] ?? { data: null, error: { code: 'XX000' } };
      },
    }),
  };
  const clerk = { verifySessionToken: async () => ({ userId: 'user_test123' }) };
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ config: loadConfig({}), logger: silent, clerk, supabase, clerkAdmin }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}/api` };
}

const fakeAdmin = {
  async getUser(userId) {
    if (state.getUserError) throw state.getUserError;
    return { id: userId, publicMetadata: {}, ...state.user };
  },
  async deleteUser(userId) {
    state.clerkDeleted.push(userId);
    if (state.clerkError) throw state.clerkError;
    return { id: userId };
  },
};

let withKey;
let withoutKey;

before(async () => {
  withKey = await start(fakeAdmin);
  withoutKey = await start(null);
});

after(async () => {
  await new Promise((resolve) => withKey.server.close(resolve));
  await new Promise((resolve) => withoutKey.server.close(resolve));
});

function reset({ rpc = { delete_my_account: { data: 7, error: null } }, clerkErr = null, user = {}, getUserErr = null } = {}) {
  state.rpc = rpc;
  state.user = user;
  state.getUserError = getUserErr;
  state.calls.length = 0;
  state.clerkDeleted.length = 0;
  state.clerkError = clerkErr;
}

async function del(base, { body, signedIn = true } = {}) {
  const res = await fetch(`${base}/me`, {
    method: 'DELETE',
    headers: {
      ...(signedIn ? { authorization: 'Bearer test.token.value' } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('DELETE /me: deletes the rows, then the Clerk user of the token', async () => {
  reset();
  assert.deepEqual(await del(withKey.base), { status: 200, body: { deleted: true } });
  assert.deepEqual(state.calls, ['delete_my_account']);
  assert.deepEqual(state.clerkDeleted, ['user_test123']);
});

test('DELETE /me: a Clerk user that is already gone still counts as deleted', async () => {
  reset({ clerkErr: clerkError(404) });
  assert.deepEqual(await del(withKey.base), { status: 200, body: { deleted: true } });
});

test('DELETE /me: Clerk failing after the data is gone is a 502 the app can retry', async () => {
  reset({ clerkErr: clerkError(500) });
  const res = await del(withKey.base);
  assert.equal(res.status, 502);
  assert.equal(res.body.error.code, 'ACCOUNT_DELETE_INCOMPLETE');
  assert.deepEqual(state.calls, ['delete_my_account']);
});

test('DELETE /me: a database failure stops before Clerk is touched', async () => {
  reset({ rpc: { delete_my_account: { data: null, error: { code: '42501' } } } });
  const res = await del(withKey.base);
  assert.equal(res.status, 500);
  assert.equal(res.body.error.code, 'DATABASE_ERROR');
  assert.equal(state.clerkDeleted.length, 0);
});

test('DELETE /me: no CLERK_SECRET_KEY means 503 and nothing is deleted', async () => {
  reset();
  const res = await del(withoutKey.base);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'ACCOUNT_DELETE_UNAVAILABLE');
  assert.equal(state.calls.length, 0);
});

test('DELETE /me: a body naming another user is refused', async () => {
  reset();
  const res = await del(withKey.base, { body: { userId: 'user_someone_else' } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'UNKNOWN_FIELD');
  assert.equal(state.calls.length, 0);
  assert.equal(state.clerkDeleted.length, 0);
});

test('DELETE /me: the demo account is refused and nothing is deleted', async () => {
  reset({ user: { publicMetadata: { demo: true } } });
  const res = await del(withKey.base);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'DEMO_ACCOUNT');
  assert.equal(state.calls.length, 0);
  assert.equal(state.clerkDeleted.length, 0);
});

test('DELETE /me: a retry after the Clerk user is gone still finishes', async () => {
  reset({ getUserErr: clerkError(404), clerkErr: clerkError(404) });
  assert.deepEqual(await del(withKey.base), { status: 200, body: { deleted: true } });
  assert.deepEqual(state.calls, ['delete_my_account']);
});

test('DELETE /me: Clerk failing on the demo check is a 502 and nothing is deleted', async () => {
  reset({ getUserErr: clerkError(500) });
  const res = await del(withKey.base);
  assert.equal(res.status, 502);
  assert.equal(res.body.error.code, 'ACCOUNT_DELETE_UNAVAILABLE');
  assert.equal(state.calls.length, 0);
  assert.equal(state.clerkDeleted.length, 0);
});

test('DELETE /me: no token is a 401', async () => {
  reset();
  const res = await del(withKey.base, { signedIn: false });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  assert.equal(state.clerkDeleted.length, 0);
});
