'use strict';

const { ApiError, badRequest, databaseError } = require('../lib/errors');
const { requireObjectBody } = require('../lib/validate');
const { sgDateString, addDays, daysBetween } = require('../lib/sgDate');

// Moods and daily check-ins (migrations 001 and 008).
//
// One check-in per recruit per Singapore calendar day. The database enforces
// it (unique index on user_id + checkin_date), so two requests at once can't
// both succeed: the second gets 409 ALREADY_CHECKED_IN.

const NOTE_MAX = 2000;            // daily_checkins.note CHECK (001)
const DEFAULT_RANGE_DAYS = 30;
const MAX_RANGE_DAYS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COLUMNS = 'id, mood_id, note, checkin_date, created_at';

const checkinOut = (r) => ({
  id: r.id,
  moodId: r.mood_id,
  note: r.note,
  date: r.checkin_date,           // 'YYYY-MM-DD', Singapore date
  createdAt: new Date(r.created_at).toISOString(),
});

// 'YYYY-MM-DD' that is a real calendar date, or null.
function readDay(value, name) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !DAY.test(value)
      || value.startsWith('0000-') || !Number.isFinite(Date.parse(`${value}T00:00:00Z`))
      || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw badRequest('INVALID_DATE', `${name} must be a date like 2026-12-07.`);
  }
  return value;
}

// ?from=&to= (both inclusive, Singapore dates) → { from, to }.
function readRange(query, today, { defaultDays = null } = {}) {
  let from = readDay(query.from, 'from');
  let to = readDay(query.to, 'to');
  if (defaultDays) {
    if (!to) to = from ? addDays(from, defaultDays - 1) : today;
    if (!from) from = addDays(to, -(defaultDays - 1));
  }
  if (from && to) {
    if (from > to) throw badRequest('INVALID_RANGE', 'from must be on or before to.');
    if (daysBetween(from, to) >= MAX_RANGE_DAYS) {
      throw badRequest('INVALID_RANGE', `Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
    }
  }
  return { from, to };
}

function readMoodId(value) {
  if (!Number.isInteger(value) || value < 1 || value > 32767) {
    throw badRequest('INVALID_MOOD', 'moodId must be the id of a mood from GET /moods.');
  }
  return value;
}

function createCheckinsService({ logger, now }) {
  return {
    async moods(db) {
      const { data, error } = await db.from('moods').select('id, name, score, color').order('score', { ascending: true });
      if (error) throw databaseError('load moods', error, logger);
      return { moods: (data || []).map((m) => ({ id: m.id, name: m.name, score: m.score, color: m.color })) };
    },

    // body: { "moodId": 3, "note": "Tired but okay" }  (note optional)
    async create(db, userId, body) {
      const input = requireObjectBody(body, ['moodId', 'note']);
      const moodId = readMoodId(input.moodId);
      const note = input.note === undefined || input.note === null ? null : input.note;
      if (note !== null && (typeof note !== 'string' || note.length > NOTE_MAX)) {
        throw badRequest('INVALID_NOTE', `note must be text of at most ${NOTE_MAX} characters.`);
      }

      const { data, error } = await db
        .from('daily_checkins')
        .insert({ user_id: userId, mood_id: moodId, note: note && note.trim() ? note : null })
        .select(COLUMNS)
        .single();
      if (error && error.code === '23505') {
        throw new ApiError(409, 'ALREADY_CHECKED_IN', "You've already checked in today.");
      }
      if (error && error.code === '23503') throw badRequest('INVALID_MOOD', 'moodId must be the id of a mood from GET /moods.');
      if (error) throw databaseError('save your check-in', error, logger);
      return { checkin: checkinOut(data) };
    },

    // Today's check-in (Singapore date), or null.
    async today(db, userId) {
      const { data, error } = await db
        .from('daily_checkins')
        .select(COLUMNS)
        .eq('user_id', userId)
        .eq('checkin_date', sgDateString(now()))
        .maybeSingle();
      if (error) throw databaseError("load today's check-in", error, logger);
      return { checkin: data ? checkinOut(data) : null };
    },

    // ?from=YYYY-MM-DD&to=YYYY-MM-DD, newest first. Default: the last 30 days.
    async list(db, userId, query) {
      const { from, to } = readRange(query, sgDateString(now()), { defaultDays: DEFAULT_RANGE_DAYS });
      const { data, error } = await db
        .from('daily_checkins')
        .select(COLUMNS)
        .eq('user_id', userId)
        .gte('checkin_date', from)
        .lte('checkin_date', to)
        .order('checkin_date', { ascending: false });
      if (error) throw databaseError('load your check-ins', error, logger);
      return { from, to, checkins: (data || []).map(checkinOut) };
    },
  };
}

module.exports = { createCheckinsService, readRange, readDay, NOTE_MAX };
