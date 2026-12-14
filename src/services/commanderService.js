'use strict';

const { ApiError, badRequest, forbidden, notFound, databaseError } = require('../lib/errors');
const { requireObjectBody } = require('../lib/validate');

const noBody = (req) => requireObjectBody(req.body, [], { optional: true });

const MINIMUM_PARTICIPANTS = 10;

// A necessary privacy check for future reports, never permission to release
// one. Inputs are counts of distinct participants in the same time window.
// Withhold the whole breakdown AND its parent total if even one subgroup is
// too small or missing. Otherwise subtraction could reveal a hidden count.
// The disabled report routes never request these counts.
function meetsReportingMinimum(participants, subunitCounts) {
  const enough = (n) => Number.isSafeInteger(n) && n >= MINIMUM_PARTICIPANTS;
  if (!enough(participants)) return false;
  if (subunitCounts === undefined) return true; // Leaf unit.
  if (!Array.isArray(subunitCounts) || subunitCounts.length === 0) return false;
  let remaining = participants;
  for (const count of subunitCounts) {
    if (!enough(count) || count > remaining) return false;
    remaining -= count;
  }
  return remaining === 0;
}

function positive(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw badRequest('INVALID_UNIT', name + ' must be a valid positive whole number.');
  }
  return value;
}

function param(value, name, max) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw badRequest('INVALID_UNIT', name + ' must be a positive whole number.');
  }
  return positive(Number(value), name, max);
}

function scheduleChanges(body, creating) {
  const fields = ['weekNumber', 'scheduledDate'];
  const { weekNumber, scheduledDate, highkeyId } = requireObjectBody(body,
    creating ? [...fields, 'highkeyId'] : fields);
  const changes = {};
  if (weekNumber !== undefined) changes.weekNumber = weekNumber;
  if (scheduledDate !== undefined) changes.scheduledDate = scheduledDate;
  if (!Object.keys(changes).length || (creating && weekNumber == null && scheduledDate == null)) {
    throw badRequest('INVALID_SCHEDULE', 'Choose a week or a date for this milestone.');
  }
  if (weekNumber != null && (!Number.isInteger(weekNumber) || weekNumber < 1 || weekNumber > 20)) {
    throw badRequest('INVALID_SCHEDULE', 'Week must be a whole number from 1 to 20.');
  }
  if (scheduledDate != null && (typeof scheduledDate !== 'string'
      || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(scheduledDate)
      || !Number.isFinite(Date.parse(scheduledDate))
      || new Date(scheduledDate).toISOString().slice(0, 10) !== scheduledDate)) {
    throw badRequest('INVALID_SCHEDULE', 'Choose a valid date in YYYY-MM-DD format.');
  }
  return { p_changes: changes, ...(creating ? { p_highkey_id: positive(highkeyId, 'highkeyId') } : {}) };
}

function reportParams(req) {
  noBody(req);
  const { unitType, unitId, companyId, platoon, section, days = '7' } = requireObjectBody(
    req.query, ['unitType', 'unitId', 'companyId', 'platoon', 'section', 'days']);
  // A platoon or section number alone does not identify a unit.
  const company = unitType === 'company' ? (companyId ?? unitId) : companyId;
  const p = unitType === 'platoon' ? (platoon ?? unitId) : platoon;
  const s = unitType === 'section' ? (section ?? unitId) : section;
  if (!['company', 'platoon', 'section'].includes(unitType)
      || (unitType === 'company' && (p !== undefined || s !== undefined))
      || (unitType === 'platoon' && s !== undefined)
      || (unitId !== undefined && unitId !== { company, platoon: p, section: s }[unitType])) {
    throw badRequest('INVALID_UNIT', 'Choose a company, platoon or section in your scope.');
  }
  return {
    p_company_id: param(company, 'companyId'),
    p_platoon: unitType === 'company' ? null : param(p, 'platoon', 20),
    p_section: unitType === 'section' ? param(s, 'section', 20) : null,
    p_days: param(days, 'days', 366),
  };
}

// No database row or audit record is returned verbatim.
function codeOut(row) {
  const { id, platoon, section, active, expiresAt } = row;
  const middle = 'P' + platoon + 'S' + section;
  const parts = /^([A-Z0-9]{1,8})P\d{1,2}S\d{1,2}([A-Z0-9]{4})$/.exec(row.code);
  const code = parts && row.code === parts[1] + middle + parts[2]
    ? [parts[1], 'P' + platoon, 'S' + section, parts[2]].join('-') : row.code;
  return { id, code, platoon, section, active, expiresAt };
}

function createCommanderService({ logger }) {
  // A single transaction checks assignment, does the operation and logs
  // the outcome. Supabase derives the actor from the same verified session
  // as req.auth.userId. Even a malformed request records only the attempt.
  async function run(req, action, parse) {
    const args = { p_action: action };
    let invalid;
    try {
      if (req.params.id !== undefined) args.p_company_id = param(req.params.id, 'companyId');
      Object.assign(args, parse());
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      invalid = e;
      args.p_invalid = true;
    }
    const { data, error } = await req.db.rpc('commander_request', args);
    if (error || !data) throw databaseError('check commander access', error, logger);
    if (data.status === 'forbidden') throw forbidden('OUT_OF_SCOPE', 'This action is outside your staff assignment.');
    if (invalid) throw invalid;
    switch (data.status) {
      case 'ok': return data;
      case 'disabled': throw forbidden('FEATURE_DISABLED', 'Group reports are not available yet.');
      case 'invalid': throw badRequest('INVALID_SCHEDULE', 'Choose a valid week or date.');
      case 'not_found': throw notFound('EVENT_NOT_FOUND', 'No such milestone is available.');
      case 'ended': throw new ApiError(410, 'COMPANY_ENDED', 'This company has already passed out.');
      case 'duplicate': throw new ApiError(409, 'ALREADY_EXISTS', action === 'create_code'
        ? 'This section already has an active code.' : 'This milestone is already scheduled.');
      case 'retry': throw new ApiError(503, 'CODE_UNAVAILABLE', 'Could not create a section code. Please try again.');
      default: throw databaseError('complete the commander request', null, logger);
    }
  }

  return {
    async scope(req) {
      const { role, companyId, name, platoon, section, children, highkeys } = await run(req, 'scope', () => noBody(req));
      const unitType = section != null ? 'section' : platoon != null ? 'platoon' : 'company';
      const unit = {
        role, companyId, name, unitType, platoon, section, canEditHighkeys: ['OC', 'PC'].includes(role),
        children: children.map((n) => unitType === 'company'
          ? { companyId, unitType: 'platoon', platoon: n, section: null, name: 'Platoon ' + n }
          : { companyId, unitType: 'section', platoon, section: n, name: 'Section ' + n }),
      };
      return {
        units: [unit],
        highkeys: highkeys.map(({ highkeyId, name }) => ({ highkeyId, name })),
        minimumParticipants: MINIMUM_PARTICIPANTS,
        reportingEnabled: false,
      };
    },

    async report(req, action) {
      await run(req, action, () => reportParams(req));
      // Fail closed even if the database is upgraded before the API.
      throw forbidden('FEATURE_DISABLED', 'Group reports are not available yet.');
    },

    async schedule(req, action) {
      const data = await run(req, action, () => {
        if (action === 'add') return scheduleChanges(req.body, true);
        const p_highkey_id = param(req.params.highkeyId, 'highkeyId');
        if (action === 'remove') {
          noBody(req);
          return { p_highkey_id };
        }
        return { p_highkey_id, ...scheduleChanges(req.body, false) };
      });
      if (action === 'remove') return;
      const { highkeyId, name, weekNumber, scheduledDate } = data.event;
      return { event: { highkeyId, name, weekNumber, scheduledDate } };
    },

    async codes(req, action) {
      const data = await run(req, action, () => {
        if (action === 'list_codes') return noBody(req);
        if (action === 'disable_code') {
          const { active } = requireObjectBody(req.body, ['active']);
          if (active !== false) throw badRequest('INVALID_CODE_STATUS', 'Only switching off a code is supported.');
          return { p_code_id: param(req.params.codeId, 'codeId') };
        }
        const { platoon, section } = requireObjectBody(req.body, ['platoon', 'section']);
        return { p_platoon: positive(platoon, 'platoon', 20), p_section: positive(section, 'section', 20) };
      });
      return action === 'list_codes' ? { codes: data.codes.map(codeOut) } : { code: codeOut(data.code) };
    },
  };
}

module.exports = { createCommanderService, meetsReportingMinimum };
