'use strict';

// End-to-end check of sign-in: Clerk token -> this API -> Supabase.
//
//   npm run smoke -- <clerk user id or email> [join code to look up]
//
// (Not named *-test.js: `node --test` would pick it up as a unit test.)
//
// Uses the real .env. It asks Clerk for a short-lived session token for that
// user (development instances only), calls this API and Supabase with it,
// then revokes the session. The token and keys are never printed.

process.env.NODE_ENV = process.env.NODE_ENV || 'test'; // keep Sentry quiet
require('dotenv').config({ quiet: true });

const { createClerkClient } = require('@clerk/backend');
const { loadConfig } = require('../src/config');
const { createSupabaseFactory } = require('../src/lib/supabase');

const line = (ok, label, detail) => console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);

async function main() {
  const who = process.argv[2];
  if (!who) throw new Error('Give a Clerk user id (user_…) or an email address.');

  const config = loadConfig();
  if (!config.clerkSecretKey) throw new Error('CLERK_SECRET_KEY is not set in .env.');
  if (!config.clerkSecretKey.startsWith('sk_test_')) {
    throw new Error('This only runs against a Clerk development instance (sk_test_…).');
  }
  const clerk = createClerkClient({ secretKey: config.clerkSecretKey });

  let userId = who;
  if (who.includes('@')) {
    const { data } = await clerk.users.getUserList({ emailAddress: [who], limit: 1 });
    if (!data.length) throw new Error('No Clerk user has that email address.');
    userId = data[0].id;
  }

  const session = await clerk.sessions.createSession({ userId });
  let failed = 0;
  const check = (ok, label, detail) => { if (!ok) failed += 1; line(ok, label, detail); };

  try {
    const { jwt } = await clerk.sessions.getToken(session.id);
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
    check(claims.sub === userId, 'Clerk issued a session token for the user', `sub ${claims.sub.slice(0, 9)}…`);
    check(claims.role === 'authenticated', 'Token carries role "authenticated"', `role ${JSON.stringify(claims.role)}`);

    // 1. Supabase on its own: does it accept a Clerk token?
    const db = createSupabaseFactory(config).createUserClient(jwt);
    const { data: membership, error } = await db.rpc('my_membership');
    check(!error && Boolean(membership), 'Supabase accepts the Clerk token',
      error ? `${error.code || ''} ${error.message || ''}`.trim() : `commander ${membership.is_commander}, company ${membership.company_id}`);

    // 2. This API, started in-process on a spare port.
    const app = require('../src/app');
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;

      const res = await fetch(`${base}/api/support/resources`, { headers: { authorization: `Bearer ${jwt}` } });
      const body = await res.json().catch(() => ({}));
      const count = Array.isArray(body.resources) ? body.resources.length : (Array.isArray(body) ? body.length : null);
      check(res.status === 200, 'GET /api/support/resources with the token',
        res.status === 200 ? `200${count === null ? '' : `, ${count} resources`}` : `${res.status} ${body.error && body.error.code}`);

      const none = await fetch(`${base}/api/support/resources`);
      check(none.status === 401, 'The same route without a token is refused', String(none.status));

      // 3. Joining (migration 007). Read-only: it looks, it doesn't join.
      const where = (l) => [l.company, l.platoon && `Platoon ${l.platoon}`, l.section && `Section ${l.section}`].filter(Boolean).join(', ');
      const mine = await fetch(`${base}/api/join`, { headers: { authorization: `Bearer ${jwt}` } });
      const mineBody = await mine.json().catch(() => ({}));
      check(mine.status === 200, 'GET /api/join with the token',
        mine.status === 200 ? (mineBody.link ? `in ${where(mineBody.link)}` : 'not joined') : `${mine.status} ${mineBody.error && mineBody.error.code}`);

      const code = process.argv[3];
      if (code) {
        const preview = await fetch(`${base}/api/join/preview`, {
          method: 'POST',
          headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        const previewBody = await preview.json().catch(() => ({}));
        check(preview.status === 200, 'POST /api/join/preview with the code given',
          preview.status === 200 ? `leads to ${where(previewBody.link)}` : `${preview.status} ${previewBody.error && previewBody.error.code}`);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await clerk.sessions.revokeSession(session.id).catch(() => {});
    console.log('      (test session revoked)');
  }

  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed: Clerk -> API -> Supabase works.');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  // Clerk API errors carry a list; show the first message only.
  const detail = err && err.errors && err.errors[0] ? `${err.errors[0].code}: ${err.errors[0].message}` : err.message;
  console.error(`Smoke test could not run: ${detail}`);
  process.exitCode = 1;
});
