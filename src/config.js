'use strict';

// Reads configuration from environment variables (loaded from .env by dotenv
// in src/app.js). Secrets stay on the server: nothing here is ever sent to
// the frontend.

const crypto = require('node:crypto');

function intFromEnv(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  }
  return n;
}

// CLERK_JWT_KEY must be the instance's PEM public key. The usual mistake is
// pasting a Clerk publishable or secret key here. Verification would then
// fail for every user and look like "invalid token", so refuse to start.
// The value is never put in the error message.
function clerkJwtKeyFromEnv(env) {
  const raw = env.CLERK_JWT_KEY;
  if (!raw) return null;
  // Often stored on one line with "\n" for the line breaks; the SDK needs
  // real ones.
  const pem = raw.replace(/\\n/g, '\n').trim();
  try {
    crypto.createPublicKey(pem);
  } catch {
    throw new Error(
      'CLERK_JWT_KEY must be a PEM public key ("-----BEGIN PUBLIC KEY-----…"), from the Clerk dashboard: '
      + 'API keys -> JWT public key. It is not the publishable key (pk_…) or the secret key (sk_…). '
      + 'Leave it empty to verify with CLERK_SECRET_KEY instead.',
    );
  }
  return pem;
}

const DEFAULT_EMOTION_API_URL =
  'https://router.huggingface.co/hf-inference/models/j-hartmann/emotion-english-distilroberta-base';

function loadConfig(env = process.env) {
  const claudeTimeoutMs = intFromEnv(env, 'CLAUDE_TIMEOUT_MS', 30000, 5000, 120000);
  const leaseSeconds = intFromEnv(env, 'INSIGHTS_CLAIM_LEASE_SECONDS', 90, 30, 600);
  const emotionTimeoutMs = intFromEnv(env, 'EMOTION_TIMEOUT_MS', 8000, 1000, 30000);

  return {
    // Sign-in is Clerk's. One of these two verifies session tokens (see
    // src/lib/clerk.js); the JWT key wins when both are set.
    clerkJwtKey: clerkJwtKeyFromEnv(env),
    clerkSecretKey: env.CLERK_SECRET_KEY || null,
    // Optional, comma-separated: the web origins allowed to have issued a
    // token (its `azp` claim), e.g. "http://localhost:8081". Tokens from the
    // native app carry no origin and always pass this check.
    clerkAuthorizedParties: (env.CLERK_AUTHORIZED_PARTIES || '')
      .split(',').map((origin) => origin.trim()).filter(Boolean),

    supabaseUrl: env.SUPABASE_URL || null,
    supabaseAnonKey: env.SUPABASE_ANON_KEY || null,
    // Used ONLY for the insight-generation functions. Never for user reads.
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || null,

    anthropicApiKey: env.ANTHROPIC_API_KEY || null,
    anthropicModel: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
    claudeTimeoutMs,
    // The lock must outlive the slowest Claude call, or a second request
    // could start a duplicate generation.
    insightsLeaseSeconds: Math.max(leaseSeconds, Math.ceil(claudeTimeoutMs / 1000) + 30),

    // Emotion label for journal entries (optional). Without the token,
    // entries are saved with emotion_status 'skipped'. The token is a
    // Hugging Face access token; the URL can point at a self-hosted copy.
    emotionApiToken: env.EMOTION_API_TOKEN || null,
    emotionApiUrl: env.EMOTION_API_URL || DEFAULT_EMOTION_API_URL,
    emotionTimeoutMs,
  };
}

module.exports = { loadConfig, DEFAULT_EMOTION_API_URL };
