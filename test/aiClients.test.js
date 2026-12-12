'use strict';

// The emotion classifier and Claude text clients, with fetch faked.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createEmotionClient, parseScores, topLabel, modelNameFromUrl } = require('../src/services/emotionClient');
const { createClaudeClient } = require('../src/services/claudeClient');
const { DEFAULT_EMOTION_API_URL, loadConfig } = require('../src/config');

const silent = { info() {}, warn() {}, error() {} };
const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });

test('Hugging Face scores: nested or flat lists, top label wins, unknown labels dropped', () => {
  const nested = [[{ label: 'joy', score: 0.912345 }, { label: 'neutral', score: 0.05 }, { label: 'LABEL_9', score: 0.9999 }]];
  assert.deepEqual(parseScores(nested), { label: 'joy', scores: { joy: 0.9123, neutral: 0.05 } });
  assert.deepEqual(parseScores([{ label: 'Fear', score: 0.6 }, { label: 'sadness', score: 0.4 }]).label, 'fear');
  assert.equal(parseScores({ error: 'Model is loading' }), null);
  assert.equal(parseScores([]), null);
});

test('topLabel: highest score, ties to the alphabetically first label (same as SQL top_emotion)', () => {
  assert.equal(topLabel({ joy: 0.9, fear: 0.1 }), 'joy');
  assert.equal(topLabel({ sadness: 0.5, anger: 0.5 }), 'anger');
  assert.equal(topLabel({}), null);
  assert.equal(topLabel(null), null);
});

test('emotion client: skipped without a token, classified or failed with one', async () => {
  assert.deepEqual(await createEmotionClient({ token: null, url: DEFAULT_EMOTION_API_URL, logger: silent }).classify('x'), { status: 'skipped' });

  let sent;
  const ok = createEmotionClient({
    token: 'hf_test', url: DEFAULT_EMOTION_API_URL, logger: silent,
    fetchImpl: async (url, init) => { sent = { url, init }; return reply(200, [[{ label: 'sadness', score: 0.7 }]])(); },
  });
  assert.deepEqual(await ok.classify('y'.repeat(5000)), {
    status: 'classified', label: 'sadness', scores: { sadness: 0.7 }, model: 'j-hartmann/emotion-english-distilroberta-base',
  });
  assert.equal(sent.init.headers.authorization, 'Bearer hf_test');
  assert.equal(JSON.parse(sent.init.body).inputs.length, 2000, 'long entries are cut before sending');

  for (const fetchImpl of [reply(503, { error: 'loading' }), reply(200, { error: 'x' }), async () => { throw new Error('net'); }]) {
    const client = createEmotionClient({ token: 'hf_test', url: DEFAULT_EMOTION_API_URL, logger: silent, fetchImpl });
    assert.deepEqual(await client.classify('z'), { status: 'failed' });
  }
});

test('model name comes from the endpoint URL', () => {
  assert.equal(modelNameFromUrl(DEFAULT_EMOTION_API_URL), 'j-hartmann/emotion-english-distilroberta-base');
  assert.equal(modelNameFromUrl('https://my-host.example/classify'), 'custom');
});

test('config: emotion settings, with the hosted model as the default URL', () => {
  const c = loadConfig({ EMOTION_API_TOKEN: 'hf_x', EMOTION_TIMEOUT_MS: '5000' });
  assert.equal(c.emotionApiToken, 'hf_x');
  assert.equal(c.emotionApiUrl, DEFAULT_EMOTION_API_URL);
  assert.equal(c.emotionTimeoutMs, 5000);
  assert.equal(loadConfig({}).emotionApiToken, null);
  assert.throws(() => loadConfig({ EMOTION_TIMEOUT_MS: '50' }));
});

test('Claude generateText: joins the text blocks, and fails with a short code', async () => {
  let body;
  const client = createClaudeClient({
    apiKey: 'sk-test', model: 'claude-haiku-5-5',
    fetchImpl: async (url, init) => { body = JSON.parse(init.body); return reply(200, { content: [{ type: 'text', text: ' What helped? ' }] })(); },
  });
  assert.equal(await client.generateText({ system: 's', user: 'u', maxTokens: 50 }), 'What helped?');
  assert.deepEqual(body, { model: 'claude-haiku-5-5', max_tokens: 50, system: 's', messages: [{ role: 'user', content: 'u' }] });

  const failing = createClaudeClient({ apiKey: 'sk-test', model: 'm', fetchImpl: reply(529, {}) });
  await assert.rejects(failing.generateText({ system: 's', user: 'u' }), { code: 'CLAUDE_HTTP_529' });
  const empty = createClaudeClient({ apiKey: 'sk-test', model: 'm', fetchImpl: reply(200, { content: [] }) });
  await assert.rejects(empty.generateText({ system: 's', user: 'u' }), { code: 'CLAUDE_NO_TEXT' });
});
