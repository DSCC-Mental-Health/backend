'use strict';

const { ApiError, databaseError } = require('../lib/errors');

// Bearer-token authentication for the API routes.
//
// 1. Verifies the Clerk session token (Authorization: Bearer <token>).
// 2. Creates a request-scoped Supabase client carrying that same token.
//    Supabase trusts Clerk tokens (third-party auth), so every query runs as
//    the user and row-level security applies.
// 3. Loads the user's role from TRUSTED tables only (commanders,
//    company_recruits) via my_membership(). Roles in the request body or in
//    user-editable Clerk metadata are never used.
//
// Sets:
//   req.auth = { userId, role: 'recruit' | 'commander' | 'unassigned',
//                companyId, supportPreference, hasProfile }
//   req.db   = Supabase client acting as this user (for this request only)
//
// userId is the Clerk user id ('user_…'), the same value the database reads
// as requesting_user_id(). The token itself is not stored on req and is
// never logged.

const { createRequestLimit } = require('./requestLimit');
const BEARER = /^Bearer ([A-Za-z0-9\-_.~+/]+=*)$/;

function roleFrom(membership) {
  if (membership.is_commander) return 'commander';
  if (membership.company_id !== null && membership.company_id !== undefined) return 'recruit';
  return 'unassigned';
}

function createAuthenticate({ supabase, clerk, logger, limitNow }) {
  const checkLimit = createRequestLimit({ now: limitNow });
  return async function authenticate(req, res, next) {
    const match = BEARER.exec(req.get('authorization') || '');
    if (!match) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Missing or invalid Authorization header. Use "Bearer <session_token>".');
    }
    const sessionToken = match[1];

    const verified = await clerk.verifySessionToken(sessionToken);
    if (verified.error === 'unavailable') {
      logger.warn('auth_unavailable', { reason: verified.reason });
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Could not verify your session. Try again shortly.');
    }
    if (verified.error) {
      throw new ApiError(401, 'INVALID_TOKEN', 'Invalid or expired token.');
    }

    checkLimit(verified.userId, res);
    const db = supabase.createUserClient(sessionToken);
    const { data: membership, error: membershipError } = await db.rpc('my_membership');
    if (membershipError || !membership) throw databaseError('load your account', membershipError, logger);

    req.db = db;
    req.auth = Object.freeze({
      userId: verified.userId,
      role: roleFrom(membership),
      companyId: membership.company_id ?? null,
      supportPreference: membership.support_preference ?? null,
      hasProfile: Boolean(membership.has_profile),
    });
    next();
  };
}

module.exports = { createAuthenticate, roleFrom };
