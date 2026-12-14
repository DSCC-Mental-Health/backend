'use strict';

const { ApiError, badRequest, databaseError } = require('../lib/errors');
const { requireObjectBody } = require('../lib/validate');
const { sgDateString, daysBetween } = require('../lib/sgDate');
const { createCommanderService } = require('./commanderService');

const ONBOARDING = ['copingPreferences', 'supportPreference', 'checkinTime', 'onboardingCompleted'];
const SETTINGS = [...ONBOARDING, 'displayName', 'aiSummaries', 'disclosurePreference'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function validateSettings(body, replace = false) {
  const input = requireObjectBody(body, replace ? ONBOARDING : SETTINGS);
  if (replace && !ONBOARDING.every((field) => Object.hasOwn(input, field))) {
    throw badRequest('INCOMPLETE_ONBOARDING', 'Send all four onboarding answers. Use null for no reminder.');
  }
  if (!Object.keys(input).length) throw badRequest('NOTHING_TO_UPDATE', 'Choose a setting to update.');

  const patch = { ...input };
  if (input.copingPreferences !== undefined) {
    const choices = input.copingPreferences;
    if (!Array.isArray(choices) || choices.length > 20
        || choices.some((choice) => typeof choice !== 'string' || !choice.trim() || choice.length > 64)) {
      throw badRequest('INVALID_COPING_PREFERENCES', 'Choose up to 20 coping options of 1 to 64 characters each.');
    }
    patch.copingPreferences = choices.map((choice) => choice.trim());
  }
  // How to be approached and what may be disclosed are independent choices.
  if (input.supportPreference !== undefined && !['ask_me_first', 'menu_only'].includes(input.supportPreference)) {
    throw badRequest('INVALID_SUPPORT_PREFERENCE', 'Choose ask_me_first or menu_only.');
  }
  if (input.disclosurePreference !== undefined && !['anonymous', 'phone', 'any'].includes(input.disclosurePreference)) {
    throw badRequest('INVALID_DISCLOSURE_PREFERENCE', 'Choose anonymous, phone or any.');
  }
  if (input.checkinTime !== undefined && input.checkinTime !== null
      && (typeof input.checkinTime !== 'string' || !TIME.test(input.checkinTime))) {
    throw badRequest('INVALID_CHECKIN_TIME', 'Use a time from 00:00 to 23:59 or null for no reminder.');
  }
  if (input.onboardingCompleted !== undefined && typeof input.onboardingCompleted !== 'boolean') {
    throw badRequest('INVALID_ONBOARDING_COMPLETED', 'onboardingCompleted must be true or false.');
  }
  if (input.aiSummaries !== undefined && typeof input.aiSummaries !== 'boolean') {
    throw badRequest('INVALID_CONSENT', 'aiSummaries must be true or false.');
  }
  if (input.displayName !== undefined && input.displayName !== null) {
    if (typeof input.displayName !== 'string' || !input.displayName.trim() || input.displayName.trim().length > 80
        || /[\u0000-\u001f\u007f]/.test(input.displayName)) {
      throw badRequest('INVALID_DISPLAY_NAME', 'Use a display name of 1 to 80 characters, or null to clear it.');
    }
    patch.displayName = input.displayName.trim();
  }
  return patch;
}

function onboarding(data) {
  return {
    copingPreferences: data.copingPreferences ?? [],
    supportPreference: data.supportPreference ?? 'ask_me_first',
    checkinTime: data.checkinTime ?? null,
    onboardingCompleted: data.onboardingCompleted === true,
  };
}

function settings(data) {
  return {
    ...onboarding(data),
    displayName: data.displayName ?? null,
    aiSummaries: data.aiSummaries === true,
    disclosurePreference: data.disclosurePreference ?? 'any',
  };
}

function createProfileService({ logger, now }) {
  const commander = createCommanderService({ logger });

  // Each RPC acts only on requesting_user_id(). No user id is accepted as
  // an input. Saving one patch across both tables takes one transaction.
  async function call(db, name, what, args) {
    const { data, error } = await db.rpc(name, args);
    if (error || !data) throw databaseError(what, error, logger);
    return data;
  }

  async function enrolment(req) {
    const { db, auth } = req;
    const empty = { role: auth.role, company: null, platoon: null, section: null, bmtWeek: null };
    if (auth.role === 'commander') {
      // Only the audited scope check verifies the active staff organisation,
      // assignment and role together. Keep the unit tree out of the profile.
      try {
        const { units } = await commander.scope(req);
        const role = units[0]?.role;
        return ['CO', 'OC', 'PC', 'PS', 'SC'].includes(role) ? { ...empty, role } : empty;
      } catch (error) {
        if (error instanceof ApiError && error.code === 'OUT_OF_SCOPE') return empty;
        throw error;
      }
    }
    if (auth.role !== 'recruit') return empty;

    const { data: row, error } = await db.from('company_recruits')
      .select('platoon, section, companies(id, name, batch_number, start_date, end_date)')
      .eq('user_id', auth.userId)
      .eq('company_id', auth.companyId)
      .maybeSingle();
    if (error) throw databaseError('load your company', error, logger);
    if (!row?.companies) return empty;
    const company = row.companies;
    const today = sgDateString(now());
    const active = today >= company.start_date && today <= company.end_date;
    return {
      role: auth.role,
      company: {
        id: company.id,
        name: company.name,
        batchNumber: company.batch_number,
        startDate: company.start_date,
        endDate: company.end_date,
      },
      platoon: row.platoon,
      section: row.section,
      bmtWeek: active ? Math.floor(daysBetween(company.start_date, today) / 7) + 1 : null,
    };
  }

  return {
    async getMe(req) {
      const [saved, link] = await Promise.all([
        call(req.db, 'my_settings', 'load your settings'),
        enrolment(req),
      ]);
      return { id: req.auth.userId, ...link, ...settings(saved) };
    },

    async getOnboarding(req) {
      return onboarding(await call(req.db, 'my_settings', 'load your onboarding answers'));
    },

    async replaceOnboarding(req) {
      const patch = validateSettings(req.body, true);
      return onboarding(await call(req.db, 'save_my_settings', 'save your onboarding answers', { p_settings: patch }));
    },

    async updateSettings(req) {
      const patch = validateSettings(req.body);
      return settings(await call(req.db, 'save_my_settings', 'save your settings', { p_settings: patch }));
    },

    async exportData(req) {
      const data = await call(req.db, 'export_my_data', 'export your data');
      return { id: req.auth.userId, exportedAt: now().toISOString(), data };
    },
  };
}

module.exports = { createProfileService };
