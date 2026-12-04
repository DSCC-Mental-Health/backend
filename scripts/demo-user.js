'use strict';

// Creates (or resets) the shared demo account that the app's login screen
// shows as a hint, so anyone can try Steady without signing up.
//
//   npm run demo-user
//
// Safe to run again: it finds the account by email and puts the password,
// name and flags back to what is below. Development Clerk instance only.
//
// The demo account is an ordinary recruit with two extras:
//   publicMetadata.demo = true  -> the app hides Change password and Delete
//                                  account, and DELETE /api/me refuses it.
//                                  Only the backend can write publicMetadata.
//   unsafeMetadata.onboardingComplete -> it lands on Home, not onboarding.
//
// The email and password must match DEMO_ACCOUNT in the frontend repo's
// src/constants/demo.js. They are not secrets: the login screen shows them.

process.env.NODE_ENV = process.env.NODE_ENV || 'test'; // keep Sentry quiet
require('dotenv').config({ quiet: true });

const { createClerkClient } = require('@clerk/backend');
const { loadConfig } = require('../src/config');

const DEMO = {
  email: 'demo+clerk_test@example.com',
  password: 'Steady-Demo-7Kq2',
  firstName: 'Demo',
  lastName: 'Recruit',
};

const ONBOARDING = {
  onboardingComplete: true,
  onboarding: { coping: ['calm', 'write'] },
};

async function main() {
  const config = loadConfig();
  if (!config.clerkSecretKey) throw new Error('CLERK_SECRET_KEY is not set in .env.');
  if (!config.clerkSecretKey.startsWith('sk_test_')) {
    throw new Error('This only runs against a Clerk development instance (sk_test_…).');
  }
  const clerk = createClerkClient({ secretKey: config.clerkSecretKey });

  const { data } = await clerk.users.getUserList({ emailAddress: [DEMO.email], limit: 1 });
  let user = data[0];

  if (user) {
    // Someone may have changed the password or the onboarding answers.
    user = await clerk.users.updateUser(user.id, {
      password: DEMO.password,
      firstName: DEMO.firstName,
      lastName: DEMO.lastName,
      skipPasswordChecks: true,
      signOutOfOtherSessions: false,
    });
    console.log(`Reset the demo account (${user.id}).`);
  } else {
    user = await clerk.users.createUser({
      emailAddress: [DEMO.email],
      password: DEMO.password,
      firstName: DEMO.firstName,
      lastName: DEMO.lastName,
      skipPasswordChecks: true,
    });
    console.log(`Created the demo account (${user.id}).`);
  }

  // publicMetadata is replaced, not merged, by updateUser, so use the
  // metadata endpoint, which deep-merges and leaves other keys alone.
  await clerk.users.updateUserMetadata(user.id, {
    publicMetadata: { demo: true },
    unsafeMetadata: ONBOARDING,
  });

  console.log(`  email     ${DEMO.email}`);
  console.log(`  password  ${DEMO.password}`);
  console.log('  flags     publicMetadata.demo = true, onboarding complete');
}

main().catch((err) => {
  const detail = err && err.errors && err.errors[0] ? `${err.errors[0].code}: ${err.errors[0].message}` : err.message;
  console.error(`Demo account not set up: ${detail}`);
  process.exitCode = 1;
});
