'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allowedOrigin } = require('../src/lib/origins');
const { createRequestLimit } = require('../src/middleware/requestLimit');
const { createInsightsService } = require('../src/services/insightsService');
const { createJournalService } = require('../src/services/journalService');
const { createJoinService } = require('../src/services/joinService');
const { readRange } = require('../src/services/checkinsService');
const { buildDeps } = require('../src/routes');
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
