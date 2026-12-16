'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allowedOrigin } = require('../src/lib/origins');
const { createRequestLimit } = require('../src/middleware/requestLimit');
const { createInsightsService } = require('../src/services/insightsService');
const { createJournalService } = require('../src/services/journalService');
const { createJoinService } = require('../src/services/joinService');
const { readRange } = require('../src/services/checkinsService');
const { buildDeps, createApiRouter } = require('../src/routes');
const { meetsReportingMinimum } = require('../src/lib/reportingPrivacy');
const { loadConfig } = require('../src/config');

test('CORS allows only our web origins, explicit extra origins, and native requests', () => {
  for (const origin of [undefined, 'http://localhost:8081', 'http://127.0.0.1:3000',
    'https://steady-dscc.expo.app', 'https://steady-dscc--abc123.expo.app']) {
    assert.ok(allowedOrigin(origin));
  }
  for (const origin of ['null', 'https://steady-dscc.expo.app.invalid', 'https://other.expo.app']) {
    assert.equal(allowedOrigin(origin), false);
  }
  assert.ok(allowedOrigin('https://example.org', ['https://example.org']));
});

test('request budget is per account, rolling and expires at one minute', () => {
  let now = 0;
  const check = createRequestLimit({ now: () => now });
  const res = { set: (header, delay) => {
    assert.equal(header, 'Retry-After');
    assert.equal(delay, '60');
  } };
  for (let i = 0; i < 60; i++) check('one', res);
  assert.throws(() => check('one', res), { status: 429, code: 'RATE_LIMITED' });
  check('two', res);
  now = 60000;
  check('one', res);
});

test('invalid calendar dates always return validation errors', () => {
  for (const from of ['2026-13-01', '2026-01-32', '2026-02-30', '0000-01-01']) {
    assert.throws(() => readRange({ from }), { status: 400, code: 'INVALID_DATE' });
  }
});

test('no-body writes reject additional fields before any side effects', async () => {
  const journal = createJournalService({});
  for (const operation of [journal.remove, journal.followUp, createJoinService({}).leave]) {
    await assert.rejects(operation({ body: { extra: true } }), { status: 400, code: 'UNKNOWN_FIELD' });
  }
});

test('summary consent must be explicit before cache access or model use', async () => {
  for (const data of [null, {}, { ai_summaries: false }]) {
    const db = {
      from(name) { assert.equal(name, 'profiles'); return this; },
      select() { return this; }, eq() { return this; }, maybeSingle() { return { data }; },
    };
    const service = createInsightsService({});
    assert.deepEqual(await service.getInsights(db, 'one'), { generatedAt: null, cards: [] });
  }
});

test('classifier is disabled by default', () => {
  assert.equal(buildDeps({ config: loadConfig({}) }).emotion.enabled, false);
});

test('withdrawal after follow-up claim stops transmission and releases claim', async () => {
  const calls = [];
  const db = {
    rpc(name) {
      calls.push(name);
      if (name === 'claim_journal_follow_up') return { data: { status: 'claimed' } };
      if (name === 'consume_ai_generation') return { data: { allowed: true } };
      return {};
    },
    from() { return this; }, select() { return this; }, eq() { return this; },
    maybeSingle() { return { data: { ai_follow_up_consent: false } }; },
  };
  let sent = false;
  const journal = createJournalService({ claude: { enabled: true, generateText() { sent = true; } } });
  await assert.rejects(journal.followUp({ db, params: { id: crypto.randomUUID() }, auth: { userId: 'one' } }),
    { status: 403, code: 'CONSENT_REQUIRED' });
  assert.equal(sent, false);
  assert.equal(calls.at(-1), 'release_journal_follow_up');
});

test('the API exposes only the 30 documented operations', () => {
  // Compare method and path pairs so adding an unreviewed operation fails
  // even when it reuses an existing path or replaces another operation.
  const allowed = {
    get: [
      '/checkins', '/checkins/today', '/events', '/events/upcoming', '/health', '/insights', '/insights/patterns',
      '/join', '/journal', '/journal/:id', '/journal/prompt', '/me', '/me/onboarding', '/moods',
      '/support/resources', '/tools', '/tools/:slug',
    ],
    post: [
      '/checkins', '/join', '/join/preview', '/journal', '/journal/:id/follow-up',
      '/support/handoff', '/tools/:slug/sessions',
    ],
    put: ['/me/onboarding'],
    patch: ['/journal/:id', '/me/settings'],
    delete: ['/join', '/journal/:id', '/me'],
  };
  function operations(router) {
    return router.stack.flatMap(({ route, handle }) => {
      if (route) return Object.keys(route.methods).map((method) => method + ' ' + route.path);
      return handle.stack ? operations(handle) : [];
    });
  }
  const expected = Object.entries(allowed).flatMap(([method, paths]) => paths.map((path) => method + ' ' + path));
  const actual = operations(createApiRouter({ config: loadConfig({}) }));
  assert.deepEqual(actual.sort(), expected.sort());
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
