'use strict';

// The emotion classifier and Claude text clients, with fetch faked.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createEmotionClient, parseScores, topLabel, modelNameFromUrl } = require('../src/services/emotionClient');
const { createClaudeClient } = require('../src/services/claudeClient');
const { loadConfig } = require('../src/config');
const modelUrl = 'https://model.example.invalid/models/j-hartmann/emotion-english-distilroberta-base';

const silent = { info() {}, warn() {}, error() {} };
const selfHosted = { url: modelUrl, approvedUrl: modelUrl, token: true, logger: silent };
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
  assert.deepEqual(await createEmotionClient({ token: null, url: modelUrl, logger: silent }).classify('x'), { status: 'skipped' });

  let sent;
  const ok = createEmotionClient({
    ...selfHosted,
    fetchImpl: async (url, init) => { sent = { url, init }; return reply(200, [[{ label: 'sadness', score: 0.7 }]])(); },
  });
  assert.deepEqual(await ok.classify('y'.repeat(5000)), {
    status: 'classified', label: 'sadness', scores: { sadness: 0.7 }, model: 'j-hartmann/emotion-english-distilroberta-base',
  });
  assert.equal(sent.init.redirect, 'error');
  assert.equal(JSON.parse(sent.init.body).inputs.length, 2000, 'long entries are cut before sending');

  for (const fetchImpl of [reply(503, { error: 'loading' }), reply(200, { error: 'x' }), async () => { throw new Error('net'); }]) {
    const client = createEmotionClient({ ...selfHosted, fetchImpl });
    assert.deepEqual(await client.classify('z'), { status: 'failed' });
  }
});

test('model name comes from the endpoint URL', () => {
  assert.equal(modelNameFromUrl(modelUrl), 'j-hartmann/emotion-english-distilroberta-base');
  assert.equal(modelNameFromUrl('https://my-host.example/classify'), 'custom');
});

test('classifier requires an approved, exact self-hosted HTTPS URL and a credential', async () => {
  const { buildDeps } = require('../src/routes');
  const env = { EMOTION_API_URL: modelUrl, EMOTION_API_TOKEN: true };
  const enabled = (settings) => buildDeps({ config: loadConfig(settings) }).emotion.enabled;
  assert.equal(enabled(env), false);
  assert.equal(enabled({ ...env, EMOTION_APPROVED_SELF_HOSTED_URL: modelUrl }), true);
  assert.equal(loadConfig({}).emotionApiUrl, null);
  assert.equal(loadConfig({ EMOTION_TIMEOUT_MS: '5000' }).emotionTimeoutMs, 5000);
  assert.throws(() => loadConfig({ EMOTION_TIMEOUT_MS: '50' }));
  let calls = 0;
  for (const url of ['https://router.huggingface.co/models/model', 'https://example.hf.space/',
    'http://model.invalid/', 'https://model.invalid/?query', 'https://model.invalid/#fragment', 'invalid']) {
    const client = createEmotionClient({ ...selfHosted, url, approvedUrl: url, fetchImpl: () => { calls++; } });
    assert.deepEqual(await client.classify('x'), { status: 'skipped' });
  }
  for (const override of [{ token: null }, { url: null }, { approvedUrl: modelUrl + '/other' }]) {
    const client = createEmotionClient({ ...selfHosted, ...override, fetchImpl: () => { calls++; } });
    assert.deepEqual(await client.classify('x'), { status: 'skipped' });
  }
  assert.equal(calls, 0);
  assert.equal(parseScores([{ label: 'joy', score: 2 }]), null);
});

test('Claude generateText: joins the text blocks, and fails with a short code', async () => {
  let body;
  const client = createClaudeClient({
    apiKey: true, model: 'claude-haiku-5-5',
    fetchImpl: async (url, init) => { body = JSON.parse(init.body); return reply(200, { content: [{ type: 'text', text: ' What helped? ' }] })(); },
  });
  assert.equal(await client.generateText({ system: 's', user: 'u', maxTokens: 50 }), 'What helped?');
  assert.deepEqual(body, { model: 'claude-haiku-5-5', max_tokens: 50, system: 's', messages: [{ role: 'user', content: 'u' }] });

  const failing = createClaudeClient({ apiKey: true, model: 'm', fetchImpl: reply(529, {}) });
  await assert.rejects(failing.generateText({ system: 's', user: 'u' }), { code: 'CLAUDE_HTTP_529' });
  const empty = createClaudeClient({ apiKey: true, model: 'm', fetchImpl: reply(200, { content: [] }) });
  await assert.rejects(empty.generateText({ system: 's', user: 'u' }), { code: 'CLAUDE_NO_TEXT' });
});
