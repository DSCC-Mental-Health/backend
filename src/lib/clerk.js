'use strict';

const { verifyToken } = require('@clerk/backend');

// Verifies Clerk session tokens: the app signs in with Clerk and sends its
// session token as "Authorization: Bearer <token>".
//
//  • CLERK_JWT_KEY    — the instance's public key (PEM). Tokens are checked
//                       with no network call. Preferred.
//  • CLERK_SECRET_KEY — used when no JWT key is set: the SDK fetches the
//                       signing keys from Clerk and caches them.
//
// verifySessionToken(token) never throws. It resolves to one of:
//   { userId }                         the token is genuine and current
//   { error: 'invalid', reason }       bad, expired or foreign token  -> 401
//   { error: 'unavailable', reason }   our keys or Clerk are the problem -> 503
//
// `reason` is the SDK's short code (e.g. 'token-expired'), safe to log. The
// token itself is never logged or kept.

// Failures that are about this server's setup or reaching Clerk, not about
// the caller's token.
const UNAVAILABLE_REASONS = new Set([
  'secret-key-invalid',
  'jwk-local-missing',
  'jwk-remote-failed-to-load',
  'jwk-remote-invalid',
  'jwk-failed-to-resolve',
]);

function createClerkVerifier(config, verifyTokenImpl = verifyToken) {
  const configured = Boolean(config.clerkJwtKey || config.clerkSecretKey);
  const options = config.clerkJwtKey ? { jwtKey: config.clerkJwtKey } : { secretKey: config.clerkSecretKey };
  // Checked here, not through the SDK's `authorizedParties` option: the SDK
  // also refuses tokens with no `azp` at all, which is every token from the
  // native app (it has no web origin).
  const authorizedParties = config.clerkAuthorizedParties;

  return {
    configured,

    async verifySessionToken(token) {
      if (!configured) return { error: 'unavailable', reason: 'clerk-not-configured' };

      let claims;
      try {
        claims = await verifyTokenImpl(token, options);
      } catch (err) {
        const reason = err && typeof err.reason === 'string' ? err.reason : null;
        // No reason code means it wasn't a verdict on the token (e.g. the
        // network call for the signing keys failed).
        if (!reason || UNAVAILABLE_REASONS.has(reason)) {
          return { error: 'unavailable', reason: reason || 'clerk-unreachable' };
        }
        return { error: 'invalid', reason };
      }

      if (!claims || typeof claims.sub !== 'string' || !claims.sub) {
        return { error: 'invalid', reason: 'token-missing-sub' };
      }
      if (authorizedParties.length && claims.azp && !authorizedParties.includes(claims.azp)) {
        return { error: 'invalid', reason: 'token-invalid-authorized-parties' };
      }
      return { userId: claims.sub };
    },
  };
}

module.exports = { createClerkVerifier, UNAVAILABLE_REASONS };

// Clerk's Backend API, for the one thing the server does to a Clerk user:
// deleting it (DELETE /api/me), after reading it to refuse the shared demo
// account. Needs CLERK_SECRET_KEY; the JWT key alone
// can only verify tokens. Returns null when there is no secret key, and the
// route then refuses before deleting anything.
function createClerkAdmin(config, createClerkClientImpl) {
  if (!config.clerkSecretKey) return null;
  const create = createClerkClientImpl || require('@clerk/backend').createClerkClient;
  const client = create({ secretKey: config.clerkSecretKey });
  return {
    getUser: (userId) => client.users.getUser(userId),
    deleteUser: (userId) => client.users.deleteUser(userId),
  };
}

module.exports.createClerkAdmin = createClerkAdmin;
