'use strict';

const { ApiError, badRequest, forbidden, databaseError } = require('../lib/errors');
const { requireObjectBody } = require('../lib/validate');

// Joining a company with a section's code (migration 007). The database
// functions do the work and the checks; this turns their answers into API
// responses.
//
// A code is typed as BRAVO-P3-S2-7K2Q. Case, spaces and dashes don't matter:
// the database normalises it. Codes are never logged.

const CODE_MAX_LENGTH = 64;
const CODE_MIN_CHARACTERS = 8; // letters and digits; the join_codes format

// The database's refusal reasons → what the API answers.
const REFUSALS = {
  not_found: [404, 'CODE_NOT_FOUND', 'No section has that code. Check it with your commander.'],
  expired: [410, 'CODE_EXPIRED', 'That code is no longer active. Ask your commander for the current one.'],
  too_many_attempts: [429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes. Wait 15 minutes, then check the code with your commander.'],
  commander: [403, 'RECRUITS_ONLY', "Commander accounts can't join as a recruit."],
};

// A row from the database functions → the `link` object the app shows.
const link = (r) => ({
  companyId: r.company_id,
  company: r.company,
  cohort: r.cohort,
  platoon: r.platoon ?? null,
  section: r.section ?? null,
  endsOn: r.ends_on,                  // 'YYYY-MM-DD', the company's POP
  linkedAt: r.linked_at ?? null,
});

function readCode(body) {
  const input = requireObjectBody(body, ['code']);
  if (typeof input.code !== 'string' || input.code.length > CODE_MAX_LENGTH
      || input.code.replace(/[^A-Za-z0-9]/g, '').length < CODE_MIN_CHARACTERS) {
    // Too short to be a code: not sent to the database, so it doesn't count
    // as a wrong guess.
    throw badRequest('INVALID_CODE', 'Enter the whole code, like BRAVO-P3-S2-7K2Q.');
  }
  return input.code;
}

function createJoinService({ logger }) {
  // Runs one of the code functions and returns its `ok` result, or throws
  // the matching refusal.
  async function withCode(req, fn, what) {
    if (req.auth.role === 'commander') throw forbidden(REFUSALS.commander[1], REFUSALS.commander[2]);
    const code = readCode(req.body);

    const { data, error } = await req.db.rpc(fn, { p_code: code });
    if (error || !data) throw databaseError(what, error, logger);
    if (data.ok !== true) {
      const [status, errorCode, message] = REFUSALS[data.reason] || [];
      if (!status) throw databaseError(what, null, logger);
      throw new ApiError(status, errorCode, message);
    }
    return { link: link(data) };
  }

  return {
    // The caller's current enrolment: { link } or { link: null }.
    async current(req) {
      const { data, error } = await req.db.rpc('my_platoon');
      if (error) throw databaseError('load your platoon', error, logger);
      return { link: data ? link(data) : null };
    },

    // body: { "code": "BRAVO-P3-S2-7K2Q" } — what the code would join.
    preview: (req) => withCode(req, 'preview_join_code', 'check the code'),

    // body: { "code": "…" } — join that section, or move to it.
    join: (req) => withCode(req, 'join_with_code', 'join with that code'),

    // Removes the caller's own enrolment. Their own data is untouched.
    async leave(req) {
      requireObjectBody(req.body, [], { optional: true });
      const { data, error } = await req.db.rpc('leave_company');
      if (error) throw databaseError('leave your platoon', error, logger);
      return { left: data === true };
    },
  };
}

module.exports = { createJoinService, REFUSALS };
