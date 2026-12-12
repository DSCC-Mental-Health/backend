'use strict';

// Emotion label for a journal entry, from a Hugging Face inference endpoint
// running j-hartmann/emotion-english-distilroberta-base (or a compatible one).
//
// classify(text) never throws. It returns what to store on the entry:
//   { status: 'classified', label, scores, model }
//   { status: 'failed' }    the endpoint errored or answered something unusable
//   { status: 'skipped' }   EMOTION_API_TOKEN isn't set
// Saving an entry never waits on, or fails because of, the classifier.
//
// The label is for the recruit's own view only. Nothing reacts to it: no
// alerts, no escalation (migration 008).
//
// PRIVACY: when configured, the entry text is sent to this endpoint. With
// Hugging Face's hosted API that is a third party; self-host the model if
// that isn't acceptable. The text is never logged here.

// The seven labels the model has, and the only ones the database accepts.
const LABELS = ['anger', 'disgust', 'fear', 'joy', 'neutral', 'sadness', 'surprise'];
const MAX_INPUT_CHARS = 2000; // the model reads ~512 tokens; more is wasted

function modelNameFromUrl(url) {
  const match = /\/models\/(.+?)\/?$/.exec(url || '');
  return (match ? match[1] : 'custom').slice(0, 200);
}

// Accepts [[{label, score}, …]] or [{label, score}, …].
function parseScores(body) {
  const list = Array.isArray(body) && Array.isArray(body[0]) ? body[0] : body;
  if (!Array.isArray(list)) return null;
  const scores = {};
  for (const item of list) {
    const label = item && typeof item.label === 'string' ? item.label.toLowerCase() : null;
    if (LABELS.includes(label) && typeof item.score === 'number' && Number.isFinite(item.score)) {
      scores[label] = Number(item.score.toFixed(4));
    }
  }
  const label = topLabel(scores);
  return label ? { label, scores } : null;
}

// The label with the highest score, or null if there are none. Ties go to the
// alphabetically first label, the same as public.top_emotion() in SQL. The
// label isn't stored: it is always worked out from the scores (migration 009).
function topLabel(scores) {
  if (!scores || typeof scores !== 'object') return null;
  const labels = Object.keys(scores).filter((k) => typeof scores[k] === 'number').sort();
  if (!labels.length) return null;
  return labels.reduce((a, b) => (scores[b] > scores[a] ? b : a));
}

function createEmotionClient({ token, url, timeoutMs = 8000, logger, fetchImpl = globalThis.fetch }) {
  const model = modelNameFromUrl(url);

  return {
    enabled: Boolean(token && url),
    model,

    async classify(text) {
      if (!token || !url) return { status: 'skipped' };
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ inputs: String(text).slice(0, MAX_INPUT_CHARS) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          logger.warn('emotion_classify_failed', { status: res.status });
          return { status: 'failed' };
        }
        const parsed = parseScores(await res.json());
        if (!parsed) {
          logger.warn('emotion_classify_failed', { reason: 'unusable-response' });
          return { status: 'failed' };
        }
        return { status: 'classified', label: parsed.label, scores: parsed.scores, model };
      } catch (err) {
        logger.warn('emotion_classify_failed', { name: err && err.name });
        return { status: 'failed' };
      }
    },
  };
}

module.exports = { createEmotionClient, parseScores, topLabel, modelNameFromUrl, LABELS };
