'use strict';

// Steady's own emotion model, run inside this process: entry text never
// leaves the server. Off unless EMOTION_LOCAL_MODEL=on. Same interface and
// results as emotionClient.js, and a failure still allows saving.
// No entry text or scores are logged. Labels never trigger alerts or escalation.
//
// The model was trained on texts of at most 64 tokens (about 45 words), so a
// longer entry is read in pieces of that size and each score is the average
// over the pieces, weighted by their length.

const fs = require('node:fs/promises');
const path = require('node:path');

const { LABELS, topLabel } = require('./emotionClient');

const MODEL_NAME = 'steady-emotion-bmt-2027-01-02'; // saved as emotion_model; change it with the files
const MODEL_DIR = path.join(__dirname, '..', '..', 'models', 'steady-emotion');
const PIECE_TOKENS = 62; // 64 less the start and end tokens
const MAX_PIECES = 16; // about 700 words; longer entries are sampled evenly
const SENTENCE_END = /[.!?\u010A]$/; // \u010A is how the tokenizer writes a newline

// Cuts token ids into pieces, at the end of a sentence where there is one in
// the second half of the piece.
function splitTokens(ids, tokens, size = PIECE_TOKENS, maxPieces = MAX_PIECES) {
  const pieces = [];
  let start = 0;
  while (start < ids.length) {
    let end = Math.min(start + size, ids.length);
    if (end < ids.length) {
      for (let i = end; i > start + size / 2; i--) {
        if (SENTENCE_END.test(tokens[i - 1])) { end = i; break; }
      }
    }
    pieces.push(ids.slice(start, end));
    start = end;
  }
  if (pieces.length <= maxPieces) return pieces;
  return Array.from({ length: maxPieces }, (_, i) => pieces[Math.round((i * (pieces.length - 1)) / (maxPieces - 1))]);
}

async function loadModel(dir = MODEL_DIR) {
  const ort = require('onnxruntime-node');
  const { Tokenizer } = require('@huggingface/tokenizers');
  const readJson = async (name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));

  const config = await readJson('config.json');
  const labels = Object.keys(config.id2label).map((i) => config.id2label[i]);
  if ([...labels].sort().join() !== LABELS.join()) throw new Error('unexpected labels');
  const tokenizer = new Tokenizer(await readJson('tokenizer.json'), await readJson('tokenizer_config.json'));
  const session = await ort.InferenceSession.create(path.join(dir, 'model.onnx'), {
    intraOpNumThreads: 1, interOpNumThreads: 1, enableCpuMemArena: false, // keeps memory low
  });

  return {
    encode: (text) => tokenizer.encode(text, { add_special_tokens: false }),
    // One piece of token ids → { label: probability }.
    async score(piece) {
      const ids = [config.bos_token_id, ...piece, config.eos_token_id];
      const shape = [1, ids.length];
      const { logits } = await session.run({
        input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), shape),
        attention_mask: new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), shape),
      });
      return Object.fromEntries(labels.map((label, i) => [label, 1 / (1 + Math.exp(-logits.data[i]))]));
    },
  };
}

function createLocalEmotionModel({ timeoutMs = 8000, logger, load = loadModel, now = Date.now }) {
  // Starts loading straight away, so the first entry doesn't wait for it.
  const loading = Promise.resolve().then(() => load()).catch((err) => {
    logger.error('emotion_model_load_failed', { name: err && err.name, code: err && err.code });
    return null;
  });
  let queue = Promise.resolve(); // one entry at a time, to cap memory and CPU

  async function run(text, deadline) {
    const model = await loading;
    if (!model) return { status: 'failed' };
    const { ids, tokens } = model.encode(text);
    const pieces = splitTokens(ids, tokens);
    const total = pieces.reduce((n, piece) => n + piece.length, 0);
    const scores = Object.fromEntries(LABELS.map((label) => [label, 0]));
    for (const piece of pieces) {
      if (now() >= deadline) {
        logger.warn('emotion_classify_failed', { reason: 'timeout' });
        return { status: 'failed' };
      }
      const part = await model.score(piece);
      for (const label of LABELS) scores[label] += (part[label] * piece.length) / total;
    }
    for (const label of LABELS) scores[label] = Number(scores[label].toFixed(4));
    if (!total || !LABELS.every((label) => Number.isFinite(scores[label]))) return { status: 'failed' };
    return { status: 'classified', label: topLabel(scores), scores, model: MODEL_NAME };
  }

  return {
    enabled: true,
    model: MODEL_NAME,

    async classify(text) {
      const deadline = now() + timeoutMs;
      const result = queue.then(() => run(String(text), deadline)).catch((err) => {
        logger.warn('emotion_classify_failed', { name: err && err.name });
        return { status: 'failed' };
      });
      queue = result;
      // Don't hold up the save if the model is still loading or the queue is long.
      let timer;
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, { status: 'failed' }); });
      return Promise.race([result, timeout]).finally(() => clearTimeout(timer));
    },
  };
}

module.exports = { createLocalEmotionModel, loadModel, splitTokens, MODEL_NAME };
