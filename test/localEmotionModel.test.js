'use strict';

// The emotion model that runs inside the API: the logic with a fake model,
// then the real files in models/steady-emotion on made-up sentences.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createLocalEmotionModel, splitTokens, MODEL_NAME } = require('../src/services/localEmotionModel');
const { LABELS } = require('../src/services/emotionClient');
const { loadConfig } = require('../src/config');

const silent = { info() {}, warn() {}, error() {} };
const all = (value, over = {}) => ({ ...Object.fromEntries(LABELS.map((l) => [l, value])), ...over });
// One token per word.
const fake = (score) => async () => ({
  encode: (text) => ({ ids: text.split(' ').map((_, i) => i), tokens: text.split(' ') }),
  score,
});

test('only EMOTION_LOCAL_MODEL=on turns the local model on', () => {
  assert.equal(loadConfig({ EMOTION_LOCAL_MODEL: 'on' }).emotionLocalModel, true);
  for (const value of [undefined, '', 'off', 'true', 'ON']) {
    assert.equal(loadConfig({ EMOTION_LOCAL_MODEL: value }).emotionLocalModel, false);
  }
});

test('long entries are cut at sentence ends and every token is kept', () => {
  const tokens = Array.from({ length: 100 }, (_, i) => (i === 49 ? '.' : 'w'));
  const ids = tokens.map((_, i) => i);
  const pieces = splitTokens(ids, tokens, 62);
  assert.deepEqual(pieces.map((p) => p.length), [50, 50]);
  assert.deepEqual(pieces.flat(), ids);
  assert.deepEqual(splitTokens(ids, tokens.map(() => 'w'), 62).map((p) => p.length), [62, 38]);

  const sampled = splitTokens(ids, tokens.map(() => 'w'), 10, 4);
  assert.deepEqual(sampled.map((p) => p[0]), [0, 30, 60, 90], 'first and last pieces are always read');
});

test('scores are averaged over the pieces by length', async () => {
  const model = createLocalEmotionModel({
    logger: silent,
    load: fake(async (piece) => all(0, piece.length === 62 ? { joy: 1 } : { sadness: 1 })),
  });
  const result = await model.classify(Array(93).fill('w').join(' '));
  assert.deepEqual(result, {
    status: 'classified', label: 'joy', scores: all(0, { joy: 0.6667, sadness: 0.3333 }), model: MODEL_NAME,
  });
});

test('a model that fails to load, throws, is slow or returns nonsense still lets the entry save', async () => {
  const failed = { status: 'failed' };
  const classify = (load, timeoutMs) => createLocalEmotionModel({ logger: silent, load, timeoutMs }).classify('a b');
  assert.deepEqual(await classify(async () => { throw new Error('missing'); }), failed);
  assert.deepEqual(await classify(fake(async () => { throw new Error('bad'); })), failed);
  assert.deepEqual(await classify(fake(async () => all(NaN))), failed);
  assert.deepEqual(await classify(() => new Promise(() => {}), 20), failed);
});

test('the real model labels short and long entries', async () => {
  const model = createLocalEmotionModel({ logger: silent, timeoutMs: 30000 });
  const label = async (text) => (await model.classify(text)).label;
  assert.equal(await label('Made a good friend in my bunk, we talk every night before lights out.'), 'joy');
  assert.equal(await label("Live firing next week and I'm really nervous I'll mess up."), 'fear');
  const long = 'I miss home and I feel sad and lonely tonight.\n'.repeat(30);
  const result = await model.classify(long);
  assert.equal(result.label, 'sadness');
  assert.deepEqual(Object.keys(result.scores).sort(), [...LABELS].sort());
});
