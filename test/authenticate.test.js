'use strict';

// Run with `npm test`. No network and no real keys: the Clerk SDK verifies
// tokens signed here with a throwaway key pair, and Supabase is a fake.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');

const { loadConfig } = require('../src/config');
const { createClerkVerifier } = require('../src/lib/clerk');
const { createAuthenticate } = require('../src/middleware/authenticate');
const { createApiErrorHandler } = require('../src/middleware/errorHandlers');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// A token shaped like a Clerk session token.
function sign(claims = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  // `cat` marks it as a session token; the SDK refuses any other kind.
  const header = { alg: 'RS256', cat: 'cl_B7d4PD111AAA', typ: 'JWT', kid: 'ins_test' };
  const payload = {
    sub: 'user_test123',
    iss: 'https://example.clerk.accounts.dev',
    role: 'authenticated',
    iat: now - 5,
    nbf: now - 5,
    exp: now + 60,
    ...claims,
  };
  const body = `${b64url(header)}.${b64url(payload)}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url');
  return `${body}.${signature}`;
}

const config = (env) => loadConfig({ CLERK_JWT_KEY: PUBLIC_PEM, ...env });
const silent = { info() {}, warn() {}, error() {} };

// ---------------------------------------------------------------------
// src/lib/clerk.js, with the real SDK
// ---------------------------------------------------------------------

test('a genuine token gives the Clerk user id', async () => {
  const clerk = createClerkVerifier(config());
  assert.deepEqual(await clerk.verifySessionToken(sign()), { userId: 'user_test123' });
});

test('a JWT key written on one line with \\n still works', async () => {
  const oneLine = PUBLIC_PEM.trim().replace(/\n/g, '\\n');
  const clerk = createClerkVerifier(config({ CLERK_JWT_KEY: oneLine }));
  assert.deepEqual(await clerk.verifySessionToken(sign()), { userId: 'user_test123' });
});

test('a CLERK_JWT_KEY that is not a public key stops the server starting, without echoing it', () => {
  for (const wrong of ['pk_test_aGVsbG8ud29ybGQk', 'sk_test_not_a_real_key', 'hello']) {
    assert.throws(() => loadConfig({ CLERK_JWT_KEY: wrong }), (err) => {
      assert.match(err.message, /CLERK_JWT_KEY must be a PEM public key/);
      assert.ok(!err.message.includes(wrong));
      return true;
    });
  }
  assert.equal(loadConfig({ CLERK_JWT_KEY: '' }).clerkJwtKey, null);
});

test('an expired token is invalid', async () => {
  const now = Math.floor(Date.now() / 1000);
  const clerk = createClerkVerifier(config());
  const result = await clerk.verifySessionToken(sign({ iat: now - 600, nbf: now - 600, exp: now - 300 }));
  assert.deepEqual(result, { error: 'invalid', reason: 'token-expired' });
});

test('a token signed by another key is invalid', async () => {
  const clerk = createClerkVerifier(config());
  const result = await clerk.verifySessionToken(sign({}, other.privateKey));
  assert.deepEqual(result, { error: 'invalid', reason: 'token-invalid-signature' });
});

test('a token changed after signing is invalid', async () => {
  const clerk = createClerkVerifier(config());
  const [header, , signature] = sign().split('.');
  const now = Math.floor(Date.now() / 1000);
  const forged = b64url({ sub: 'user_someone_else', iat: now - 5, nbf: now - 5, exp: now + 60 });
  const result = await clerk.verifySessionToken(`${header}.${forged}.${signature}`);
  assert.equal(result.error, 'invalid');
});

test('garbage is invalid', async () => {
  const clerk = createClerkVerifier(config());
  assert.equal((await clerk.verifySessionToken('not.a.token')).error, 'invalid');
});

test('authorized parties: a web token from another origin is invalid, a native token passes', async () => {
  const clerk = createClerkVerifier(config({ CLERK_AUTHORIZED_PARTIES: 'http://localhost:8081, https://app.example.com' }));
  assert.equal((await clerk.verifySessionToken(sign({ azp: 'http://localhost:8081' }))).userId, 'user_test123');
  assert.deepEqual(await clerk.verifySessionToken(sign({ azp: 'https://evil.example' })), {
    error: 'invalid', reason: 'token-invalid-authorized-parties',
  });
  // The native app's tokens carry no origin.
  assert.equal((await clerk.verifySessionToken(sign())).userId, 'user_test123');
});

test('no Clerk key set is "unavailable", not "invalid"', async () => {
  const clerk = createClerkVerifier(loadConfig({}));
  assert.equal(clerk.configured, false);
  assert.deepEqual(await clerk.verifySessionToken(sign()), { error: 'unavailable', reason: 'clerk-not-configured' });
});

test('failing to reach Clerk is "unavailable"', async () => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  const clerk = createClerkVerifier(loadConfig({ CLERK_SECRET_KEY: 'sk_test_placeholder' }), offline);
  assert.deepEqual(await clerk.verifySessionToken(sign()), { error: 'unavailable', reason: 'clerk-unreachable' });

  const badKey = async () => { throw Object.assign(new Error('bad key'), { reason: 'secret-key-invalid' }); };
  const clerk2 = createClerkVerifier(loadConfig({ CLERK_SECRET_KEY: 'sk_test_placeholder' }), badKey);
  assert.deepEqual(await clerk2.verifySessionToken(sign()), { error: 'unavailable', reason: 'secret-key-invalid' });
});

// ---------------------------------------------------------------------
// src/middleware/authenticate.js, over HTTP
// ---------------------------------------------------------------------

let server;
let baseUrl;
const seen = { tokens: [], membershipError: null };

before(async () => {
  const supabase = {
    createUserClient(token) {
      seen.tokens.push(token);
      return {
        async rpc(name) {
          assert.equal(name, 'my_membership');
          if (seen.membershipError) return { data: null, error: seen.membershipError };
          return { data: { is_commander: false, company_id: 7, has_profile: true, support_preference: 'any' }, error: null };
        },
      };
    },
  };
  const authenticate = createAuthenticate({ supabase, clerk: createClerkVerifier(config()), logger: silent });

  const app = express();
  app.get('/whoami', authenticate, (req, res) => res.json({ auth: req.auth, hasDb: Boolean(req.db) }));
  app.use(createApiErrorHandler({ logger: silent, reportError: null }));

  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

async function whoami(authorization) {
  const res = await fetch(`${baseUrl}/whoami`, { headers: authorization ? { authorization } : {} });
  return { status: res.status, body: await res.json() };
}

test('no Authorization header: 401 UNAUTHENTICATED', async () => {
  const { status, body } = await whoami();
  assert.equal(status, 401);
  assert.equal(body.error.code, 'UNAUTHENTICATED');
});

test('a bad token: 401 INVALID_TOKEN, and Supabase is never called', async () => {
  seen.tokens.length = 0;
  const { status, body } = await whoami(`Bearer ${sign({}, other.privateKey)}`);
  assert.equal(status, 401);
  assert.equal(body.error.code, 'INVALID_TOKEN');
  assert.equal(seen.tokens.length, 0);
});

test('a genuine token: req.auth has the Clerk id, and Supabase gets the same token', async () => {
  seen.tokens.length = 0;
  const token = sign();
  const { status, body } = await whoami(`Bearer ${token}`);
  assert.equal(status, 200);
  assert.deepEqual(body, {
    auth: { userId: 'user_test123', role: 'recruit', companyId: 7, supportPreference: 'any', hasProfile: true },
    hasDb: true,
  });
  assert.deepEqual(seen.tokens, [token]);
});

test('Supabase refusing the token: 500 DATABASE_ERROR', async () => {
  seen.membershipError = { code: 'PGRST301' };
  try {
    const { status, body } = await whoami(`Bearer ${sign()}`);
    assert.equal(status, 500);
    assert.equal(body.error.code, 'DATABASE_ERROR');
  } finally {
    seen.membershipError = null;
  }
});

// ---------------------------------------------------------------------
// The whole app
// ---------------------------------------------------------------------

test('the app boots without the old Supabase login routes', async () => {
  process.env.NODE_ENV = 'test';
  // Set before the app loads .env (dotenv never overrides), so this test
  // doesn't depend on what the local .env holds.
  process.env.CLERK_JWT_KEY = PUBLIC_PEM;
  process.env.CLERK_SECRET_KEY = '';
  const app = require('../src/app');
  const appServer = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${appServer.address().port}`;
  try {
    for (const path of ['/api/login', '/api/signup', '/api/logout']) {
      const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 404, path);
      assert.equal((await res.json()).error.code, 'NOT_FOUND');
    }
    const profile = await fetch(`${url}/api/profile`);
    assert.equal(profile.status, 404);

    const guarded = await fetch(`${url}/api/support/resources`);
    assert.equal(guarded.status, 401);
    assert.equal((await guarded.json()).error.code, 'UNAUTHENTICATED');
  } finally {
    await new Promise((resolve) => appServer.close(resolve));
  }
});
