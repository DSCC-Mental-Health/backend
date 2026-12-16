'use strict';

// Moods, check-ins and journal routes over HTTP, with Clerk, Supabase,
// Claude and the emotion classifier faked. The database rules themselves
// (migration 008) are tested in SQL, not here.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { loadConfig } = require('../src/config');
const { createApiRouter } = require('../src/routes');

const silent = { info() {}, warn() {}, error() {} };
const USER = 'user_test123';
const ENTRY_ID = '3f1c2a5e-8b7d-4c2a-9e1f-0a1b2c3d4e5f';
const CHECKIN_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
// 01:30 on 8 Dec in Singapore, still 7 Dec in UTC: "today" must be the 8th.
const NOW = new Date('2026-12-07T17:30:00Z');

const RECRUIT = { is_commander: false, company_id: 2, has_profile: true, support_preference: 'any' };
const UNASSIGNED = { ...RECRUIT, company_id: null };
const COMMANDER = { ...RECRUIT, is_commander: true, company_id: null };

const ROW = {
  id: ENTRY_ID, entry_type: 'free_write', prompt: null, content: 'Long day.', mood_id: 3,
  checkin_id: null, highkey_id: null, emotion_status: 'skipped', emotion_scores: null,
  ai_follow_up_consent: true, follow_up_question: null, follow_up_answer: null,
  created_at: '2026-12-07T12:00:00+00:00', updated_at: '2026-12-07T12:00:00+00:00',
};

// ---- fakes ---------------------------------------------------------------
// Each query the code builds is recorded as { table, op, filters, payload, ... }
// and answered by state.answer(query); RPCs by state.rpc[name].
const state = {};

function fakeQuery(table) {
  const q = { table, op: 'select', filters: [], orders: [], payload: null, columns: null, options: null, single: null, range: null };
  const chain = {
    select(columns, options) { if (q.op === 'select') q.columns = columns; q.options = options || q.options; return chain; },
    insert(payload) { q.op = 'insert'; q.payload = payload; return chain; },
    update(payload) { q.op = 'update'; q.payload = payload; return chain; },
    delete() { q.op = 'delete'; return chain; },
    eq(c, v) { q.filters.push(['eq', c, v]); return chain; },
    gte(c, v) { q.filters.push(['gte', c, v]); return chain; },
    lte(c, v) { q.filters.push(['lte', c, v]); return chain; },
    lt(c, v) { q.filters.push(['lt', c, v]); return chain; },
    order(c, o) { q.orders.push([c, o.ascending]); return chain; },
    range(a, b) { q.range = [a, b]; return chain; },
    maybeSingle() { q.single = 'maybe'; return chain; },
    single() { q.single = 'one'; return chain; },
    then(resolve, reject) {
      state.queries.push(q);
      return Promise.resolve(state.answer(q)).then(resolve, reject);
    },
  };
  return chain;
}

const claude = {
  enabled: true,
  async generateText(args) {
    state.claudeCalls.push(args);
    if (state.claudeError) throw Object.assign(new Error('x'), { code: 'CLAUDE_HTTP_529' });
    return state.claudeText;
  },
};
const emotion = {
  async classify(text) { state.classified.push(text); return state.emotionResult; },
};

// The HTTP server is shared. Give each scenario its own rate-limit window.
let minute = 0;
let server;
let base;

before(async () => {
  const supabase = {
    getServiceClient: () => null,
    createUserClient: () => ({
      from: (table) => fakeQuery(table),
      async rpc(name, args) {
        if (name === 'my_membership') return { data: state.membership, error: null };
        state.rpcCalls.push([name, args]);
        return state.rpc[name] ?? { data: null, error: { code: 'XX000' } };
      },
    }),
  };
  const clerk = { verifySessionToken: async () => ({ userId: USER }) };
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({
    config: loadConfig({}), logger: silent, clerk, supabase, claude, emotion, now: () => NOW, limitNow: () => minute * 60_000,
  }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function reset({ membership = RECRUIT, answer = () => ({ data: null, error: null }), rpc = {}, claudeText = 'What helped most today?',
  claudeError = false, claudeEnabled = true, emotionResult = { status: 'skipped' } } = {}) {
  minute++;
  Object.assign(state, {
    membership, answer, rpc, claudeText, claudeError, emotionResult,
    queries: [], rpcCalls: [], claudeCalls: [], classified: [],
  });
  claude.enabled = claudeEnabled;
}

async function call(method, path, body, { signedIn = true } = {}) {
  state.queries.length = 0;
  state.rpcCalls.length = 0;
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(signedIn ? { authorization: 'Bearer test.token.value' } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const has = (q, method, col, val) => q.filters.some(([m, c, v]) => m === method && c === col && v === val);
const rpcNames = () => state.rpcCalls.map(([n]) => n);

// ---- access ----------------------------------------------------------------

const ROUTES = [
  ['POST', '/checkins'], ['GET', '/checkins/today'], ['GET', '/checkins'],
  ['GET', '/journal/prompt'], ['POST', '/journal'], ['GET', '/journal'],
  ['GET', `/journal/${ENTRY_ID}`], ['PATCH', `/journal/${ENTRY_ID}`], ['DELETE', `/journal/${ENTRY_ID}`],
  ['POST', `/journal/${ENTRY_ID}/follow-up`],
];

test('every route needs a token', async () => {
  reset();
  for (const [method, path] of [['GET', '/moods'], ...ROUTES]) {
    const res = await call(method, path, method === 'POST' || method === 'PATCH' ? {} : undefined, { signedIn: false });
    assert.equal(res.status, 401, `${method} ${path}`);
  }
});

test('check-ins and journal are for enrolled recruits only', async () => {
  for (const [membership, code] of [[UNASSIGNED, 'NOT_ENROLLED'], [COMMANDER, 'RECRUITS_ONLY']]) {
    reset({ membership });
    for (const [method, path] of ROUTES) {
      const res = await call(method, path, method === 'POST' || method === 'PATCH' ? {} : undefined);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(res.body.error.code, code);
      assert.equal(state.queries.length, 0);
    }
  }
});

test('GET /moods works for any signed-in user, lowest score first', async () => {
  reset({ membership: UNASSIGNED, answer: () => ({ data: [{ id: 1, name: 'Rough', score: 1, color: '#D9652B' }], error: null }) });
  const res = await call('GET', '/moods');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { moods: [{ id: 1, name: 'Rough', score: 1, color: '#D9652B' }] });
  assert.deepEqual(state.queries[0].orders, [['score', true]]);
});

// ---- check-ins -------------------------------------------------------------

test('POST /checkins saves for the token user and answers in camelCase', async () => {
  reset({ answer: (q) => ({ data: { id: CHECKIN_ID, mood_id: 2, note: 'Tired', checkin_date: '2026-12-08', created_at: '2026-12-07T17:30:00+00:00' }, error: null }) });
  const res = await call('POST', '/checkins', { moodId: 2, note: 'Tired' });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.checkin, { id: CHECKIN_ID, moodId: 2, note: 'Tired', date: '2026-12-08', createdAt: '2026-12-07T17:30:00.000Z' });
  assert.deepEqual(state.queries[0].payload, { user_id: USER, mood_id: 2, note: 'Tired' });
});

test('a second check-in on the same day is 409 ALREADY_CHECKED_IN', async () => {
  reset({ answer: () => ({ data: null, error: { code: '23505' } }) });
  const res = await call('POST', '/checkins', { moodId: 2 });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'ALREADY_CHECKED_IN');
});

test('a bad check-in body never reaches the database', async () => {
  reset();
  for (const body of [{}, { moodId: '2' }, { moodId: 0 }, { moodId: 2, note: 5 }, { moodId: 2, note: 'x'.repeat(2001) }, { moodId: 2, userId: 'user_other' }]) {
    const res = await call('POST', '/checkins', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(state.queries.length, 0);
  }
});

test('GET /checkins/today uses the Singapore date, not UTC', async () => {
  reset({ answer: () => ({ data: null, error: null }) });
  const res = await call('GET', '/checkins/today');
  assert.deepEqual(res.body, { checkin: null });
  assert.ok(has(state.queries[0], 'eq', 'checkin_date', '2026-12-08'));
  assert.ok(has(state.queries[0], 'eq', 'user_id', USER));
});

test('GET /checkins defaults to the last 30 Singapore days and checks the range', async () => {
  reset({ answer: () => ({ data: [], error: null }) });
  let res = await call('GET', '/checkins');
  assert.deepEqual(res.body, { from: '2026-11-09', to: '2026-12-08', checkins: [] });
  res = await call('GET', '/checkins?from=2026-12-01&to=2026-11-01');
  assert.equal(res.body.error.code, 'INVALID_RANGE');
  res = await call('GET', '/checkins?from=2026-02-30');
  assert.equal(res.body.error.code, 'INVALID_DATE');
});

// ---- journal: entries --------------------------------------------------------

test('POST /journal stores a classified emotion with its status, model and time', async () => {
  reset({
    emotionResult: { status: 'classified', label: 'joy', scores: { joy: 0.91, neutral: 0.05 }, model: 'j-hartmann/emotion-english-distilroberta-base' },
    answer: (q) => ({ data: { ...ROW, ...q.payload, id: ENTRY_ID, created_at: ROW.created_at, updated_at: ROW.updated_at }, error: null }),
  });
  const res = await call('POST', '/journal', { entryType: 'free_write', content: 'Got mail today.', moodId: 4 });
  assert.equal(res.status, 201);
  const row = state.queries[0].payload;
  assert.equal(row.user_id, USER);
  assert.equal(row.emotion_status, 'classified');
  assert.equal('emotion_label' in row, false, 'the label is worked out from the scores, not stored');
  assert.equal(row.emotion_model, 'j-hartmann/emotion-english-distilroberta-base');
  assert.equal(row.classified_at, NOW.toISOString());
  assert.equal(row.ai_follow_up_consent, false, 'consent is off unless asked for');
  assert.deepEqual(res.body.entry.emotion, { status: 'classified', label: 'joy', score: 0.91 });
});

test('POST /journal with the classifier off or failing stores no label', async () => {
  for (const status of ['skipped', 'failed']) {
    reset({ emotionResult: { status }, answer: (q) => ({ data: { ...ROW, ...q.payload }, error: null }) });
    const res = await call('POST', '/journal', { entryType: 'free_write', content: 'x', aiFollowUpConsent: true });
    assert.equal(res.status, 201);
    const row = state.queries[0].payload;
    assert.equal(row.emotion_status, status);
    assert.equal('emotion_label' in row, false);
    assert.equal(row.emotion_scores, null);
    assert.equal(row.ai_follow_up_consent, true);
    assert.deepEqual(res.body.entry.emotion, { status });
  }
});

test('POST /journal checks the body before classifying or saving', async () => {
  reset();
  const bad = [
    {}, { entryType: 'diary', content: 'x' }, { entryType: 'free_write', content: '' },
    { entryType: 'free_write', content: 'x'.repeat(10001) }, { entryType: 'prompted', content: 'x' },
    { entryType: 'free_write', content: 'x', prompt: 'p' }, { entryType: 'free_write', content: 'x', checkinId: 'nope' },
    { entryType: 'free_write', content: 'x', aiFollowUpConsent: 'yes' }, { entryType: 'free_write', content: 'x', userId: 'user_other' },
  ];
  for (const body of bad) {
    const res = await call('POST', '/journal', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(state.queries.length, 0);
  }
  assert.equal(state.classified.length, 0);
});

test("linking someone else's check-in or an event off the schedule is 400 INVALID_LINK", async () => {
  reset({ answer: () => ({ data: null, error: { code: '23503' } }) });
  const res = await call('POST', '/journal', { entryType: 'free_write', content: 'x', checkinId: CHECKIN_ID, highkeyId: 7 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'INVALID_LINK');
});

test('GET /journal is newest first with ties by id, and pages', async () => {
  reset({ answer: () => ({ data: [ROW], count: 41, error: null }) });
  const res = await call('GET', '/journal?limit=10&offset=20&from=2026-12-01&to=2026-12-07');
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 41);
  assert.equal(res.body.entries[0].id, ENTRY_ID);
  const q = state.queries[0];
  assert.deepEqual(q.orders, [['created_at', false], ['id', false]]);
  assert.deepEqual(q.range, [20, 29]);
  assert.ok(has(q, 'gte', 'created_at', '2026-12-01T00:00:00+08:00'));
  assert.ok(has(q, 'lt', 'created_at', '2026-12-08T00:00:00+08:00'));
  assert.equal((await call('GET', '/journal?limit=51')).status, 400);
});

test('GET /journal/:id is 404 for a bad or unknown id', async () => {
  reset({ answer: () => ({ data: null, error: null }) });
  assert.equal((await call('GET', '/journal/not-a-uuid')).status, 404);
  assert.equal(state.queries.length, 0);
  const res = await call('GET', `/journal/${ENTRY_ID}`);
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'ENTRY_NOT_FOUND');
});

test('PATCH /journal/:id: new text is classified again; an answer needs a question', async () => {
  reset({
    emotionResult: { status: 'failed' },
    answer: (q) => (q.op === 'select' ? { data: ROW, error: null } : { data: { ...ROW, ...q.payload }, error: null }),
  });
  let res = await call('PATCH', `/journal/${ENTRY_ID}`, { content: 'Edited.' });
  assert.equal(res.status, 200);
  const update = state.queries.find((q) => q.op === 'update');
  assert.equal(update.payload.emotion_status, 'failed');
  assert.equal('emotion_label' in update.payload, false);
  assert.ok(has(update, 'eq', 'user_id', USER));

  res = await call('PATCH', `/journal/${ENTRY_ID}`, { followUpAnswer: 'Sleep.' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'NO_FOLLOW_UP_QUESTION');
  assert.equal((await call('PATCH', `/journal/${ENTRY_ID}`, {})).body.error.code, 'NOTHING_TO_UPDATE');
});

test('DELETE /journal/:id is 204, or 404 when nothing was deleted', async () => {
  reset({ answer: () => ({ data: [{ id: ENTRY_ID }], error: null }) });
  assert.equal((await call('DELETE', `/journal/${ENTRY_ID}`)).status, 204);
  reset({ answer: () => ({ data: [], error: null }) });
  assert.equal((await call('DELETE', `/journal/${ENTRY_ID}`)).status, 404);
});

// ---- journal: AI prompt ------------------------------------------------------

const schedule = (q) => {
  if (q.table === 'companies') return { data: { start_date: '2026-10-23' }, error: null };
  if (q.table === 'company_highkeys') return { data: has(q, 'eq', 'highkey_id', 5) ? { scheduled_date: '2026-12-10', highkeys: { name: 'Field camp' } } : null, error: null };
  return { data: null, error: null };
};

test('prompt: Claude off gives a fixed prompt without using the AI limit', async () => {
  reset({ claudeEnabled: false, answer: schedule });
  const res = await call('GET', '/journal/prompt');
  assert.equal(res.status, 200);
  assert.equal(res.body.source, 'fallback');
  assert.ok(res.body.prompt.length > 10);
  assert.deepEqual(rpcNames(), []);
});

test('prompt: uses one AI generation and sends only type, event and week', async () => {
  reset({ answer: schedule, claudeText: '  "What are you hoping goes well at field camp?"  ', rpc: { consume_ai_generation: { data: { allowed: true, remaining: 12 }, error: null } } });
  const res = await call('GET', '/journal/prompt?type=event&highkeyId=5');
  assert.deepEqual(res.body, { prompt: 'What are you hoping goes well at field camp?', highkeyId: 5, source: 'ai', aiRemaining: 12 });
  assert.deepEqual(state.rpcCalls, [['consume_ai_generation', { p_kind: 'journal_prompt' }]]);
  assert.equal(state.claudeCalls[0].user, 'Prompt type: event\nBMT event: Field camp (in 2 days)\nBMT week: 7');
});

test('prompt: at the daily limit or when Claude fails, a fixed prompt still comes back', async () => {
  reset({ answer: schedule, rpc: { consume_ai_generation: { data: { allowed: false, remaining: 0 }, error: null } } });
  let res = await call('GET', '/journal/prompt');
  assert.equal(res.body.source, 'fallback');
  assert.equal(res.body.aiRemaining, 0);
  assert.equal(state.claudeCalls.length, 0);

  reset({ answer: schedule, claudeError: true, rpc: { consume_ai_generation: { data: { allowed: true, remaining: 3 }, error: null } } });
  res = await call('GET', '/journal/prompt');
  assert.equal(res.status, 200);
  assert.equal(res.body.source, 'fallback');
});

test("prompt: an event that isn't on the company schedule is 404; a missing id is 400", async () => {
  reset({ answer: schedule });
  let res = await call('GET', '/journal/prompt?type=event&highkeyId=99');
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'EVENT_NOT_FOUND');
  res = await call('GET', '/journal/prompt?type=event');
  assert.equal(res.status, 400);
});

// ---- journal: AI follow-up -----------------------------------------------------

const claimed = (extra = {}) => ({
  claim_journal_follow_up: { data: { status: 'claimed' }, error: null },
  consume_ai_generation: { data: { allowed: true, remaining: 7 }, error: null },
  complete_journal_follow_up: { data: true, error: null },
  release_journal_follow_up: { data: null, error: null },
  ...extra,
});

test('follow-up: claim, use one generation, ask Claude with the entry, save', async () => {
  reset({ rpc: claimed(), answer: () => ({ data: { ...ROW, prompt: 'How was today?' }, error: null }) });
  const res = await call('POST', `/journal/${ENTRY_ID}/follow-up`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { followUpQuestion: 'What helped most today?', aiRemaining: 7 });
  assert.deepEqual(rpcNames(), ['claim_journal_follow_up', 'consume_ai_generation', 'complete_journal_follow_up']);
  assert.deepEqual(state.rpcCalls[1][1], { p_kind: 'journal_follow_up' });
  assert.equal(state.claudeCalls[0].user, 'Prompt: How was today?\n<entry>Long day.</entry>');
});

test('follow-up: no consent, already asked, in progress or unknown never call Claude', async () => {
  const cases = [
    [{ status: 'consent_required' }, 403, 'CONSENT_REQUIRED'],
    [{ status: 'in_progress' }, 409, 'FOLLOW_UP_IN_PROGRESS'],
    [{ status: 'not_found' }, 404, 'ENTRY_NOT_FOUND'],
  ];
  for (const [data, status, code] of cases) {
    reset({ rpc: { claim_journal_follow_up: { data, error: null } } });
    const res = await call('POST', `/journal/${ENTRY_ID}/follow-up`);
    assert.equal(res.status, status);
    assert.equal(res.body.error.code, code);
    assert.deepEqual(rpcNames(), ['claim_journal_follow_up']);
  }
  reset({ rpc: { claim_journal_follow_up: { data: { status: 'exists', question: 'Earlier?' }, error: null } } });
  const res = await call('POST', `/journal/${ENTRY_ID}/follow-up`);
  assert.deepEqual(res.body, { followUpQuestion: 'Earlier?', aiRemaining: null });
  assert.equal(state.claudeCalls.length, 0);
});

test('follow-up: limit reached, Claude off or failing all release the claim', async () => {
  const cases = [
    [{ rpc: claimed({ consume_ai_generation: { data: { allowed: false, remaining: 0 }, error: null } }) }, 429, 'AI_LIMIT_REACHED'],
    [{ rpc: claimed(), claudeEnabled: false }, 503, 'AI_UNAVAILABLE'],
    [{ rpc: claimed(), claudeError: true }, 502, 'AI_FAILED'],
    [{ rpc: claimed(), claudeText: 'x'.repeat(301) }, 502, 'AI_FAILED'],
  ];
  for (const [opts, status, code] of cases) {
    reset({ ...opts, answer: () => ({ data: ROW, error: null }) });
    const res = await call('POST', `/journal/${ENTRY_ID}/follow-up`);
    assert.equal(res.status, status, code);
    assert.equal(res.body.error.code, code);
    assert.equal(rpcNames().at(-1), 'release_journal_follow_up', code);
    assert.ok(!rpcNames().includes('complete_journal_follow_up'));
  }
});
