'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildClaudePayload, validateCards } = require('../src/services/insightCards');
const { createInsightsService } = require('../src/services/insightsService');

const stats = {
  today: '2026-12-14', user_id: 'excluded', checkins: 9,
  highkeys: [
    { highkey_id: 7879, name: 'Field camp', date: '2026-12-03', status: 'past', week: 5,
      before: { avg: 1, n: 1 }, after: { avg: 3, n: 4 }, note: 'excluded' },
    { highkey_id: '8212', name: 'POP', date: '2027-01-08', status: 'upcoming' },
  ],
};
const event = (highkeyId) => ({ kind: 'event', title: 'Looking back', body: 'Your week in review.', highkeyId });

test('insight payload omits absolute dates and database ids while retaining relative event context', () => {
  const payload = buildClaudePayload(stats);
  assert.doesNotMatch(JSON.stringify(payload), /2026-|2027-|7879|8212|excluded/);
  assert.equal(Object.hasOwn(payload, 'today'), false);
  const [first, second] = payload.highkeys;
  assert.equal(Object.hasOwn(first, 'date'), false);
  assert.notEqual(first.highkeyId, second.highkeyId);
  assert.equal(first.status, 'past');
  assert.equal(first.week, 5);
  assert.equal(first.before.avg, null);
  assert.equal(first.after.avg, 3);
});

test('only issued references resolve and invalid event cards are dropped', () => {
  const refs = new Map();
  const { highkeys } = buildClaudePayload(stats, refs);
  const ref = highkeys[1].highkeyId;
  const raw = [event(7879), event(-999), event(String(ref)), event(ref), { ...event(ref), kind: 'pattern' }];
  const cards = validateCards(raw, refs);
  assert.deepEqual(cards.map((card) => card.highkeyId), [8212, null]);
});

test('concurrent insight generations restore their own real ids before caching and responding', async () => {
  async function generate(id) {
    const db = {
      from(table) {
        return {
          select() { return this; },
          eq() { return table === 'daily_checkins' ? { count: 9 } : this; },
          maybeSingle() { return { data: table === 'profiles' ? { ai_summaries: true } : null }; },
        };
      },
      rpc() { return { data: { ...stats, highkeys: [{ ...stats.highkeys[0], highkey_id: id }] } }; },
    };
    let stored;
    const service = {
      rpc(name, args) {
        if (name === 'claim_insight_generation') return { data: { claimed: true } };
        if (name === 'complete_insight_generation') {
          stored = args.p_cards;
          return { data: { ok: true, generated_at: '2026-12-14T12:00:00Z' } };
        }
        throw new Error('Unexpected RPC');
      },
    };
    const insights = createInsightsService({
      supabase: { getServiceClient: () => service }, logger: { info() {}, warn() {}, error() {} }, config: {},
      claude: {
        enabled: true,
        async generateCards(payload) {
          await new Promise((resolve) => setImmediate(resolve));
          assert.doesNotMatch(JSON.stringify(payload), /2026-|2027-|7879|8212|excluded/);
          return [event(payload.highkeys[0].highkeyId)];
        },
      },
    });
    const result = await insights.getInsights(db, 'test-account');
    assert.deepEqual(stored, result.cards);
    assert.equal(result.cards[0].highkeyId, id);
  }
  await Promise.all([generate(7879), generate(8212)]);
});
