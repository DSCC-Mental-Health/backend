'use strict';

const express = require('express');

// Moods, daily check-ins and the journal (migrations 001 and 008).
// Recruits only, own rows only: every query runs as the signed-in user, so
// row-level security applies as well as the user_id filters.
//
//   GET    /moods                        any signed-in user
//   POST   /checkins                     409 ALREADY_CHECKED_IN on a second one the same day
//   GET    /checkins/today
//   GET    /checkins?from=&to=           default: the last 30 days
//   GET    /journal/prompt?type=daily|event&highkeyId=
//   POST   /journal
//   GET    /journal?from=&to=&limit=&offset=
//   GET    /journal/:id
//   PATCH  /journal/:id
//   DELETE /journal/:id                  204
//   POST   /journal/:id/follow-up
//
// Fixed paths (/checkins/today, /journal/prompt) are registered before /:id.
function checkinsJournalRoutes({ authenticate, requireRecruit, checkins, journal }) {
  const router = express.Router();
  const recruit = [authenticate, requireRecruit];

  router.get('/moods', authenticate, async (req, res) => {
    res.set('Cache-Control', 'private, max-age=3600').json(await checkins.moods(req.db));
  });

  router.post('/checkins', ...recruit, async (req, res) => {
    res.status(201).json(await checkins.create(req.db, req.auth.userId, req.body));
  });

  router.get('/checkins/today', ...recruit, async (req, res) => {
    res.json(await checkins.today(req.db, req.auth.userId));
  });

  router.get('/checkins', ...recruit, async (req, res) => {
    res.json(await checkins.list(req.db, req.auth.userId, req.query));
  });

  router.get('/journal/prompt', ...recruit, async (req, res) => {
    res.json(await journal.prompt(req));
  });

  router.post('/journal', ...recruit, async (req, res) => {
    res.status(201).json(await journal.create(req));
  });

  router.get('/journal', ...recruit, async (req, res) => {
    res.json(await journal.list(req));
  });

  router.get('/journal/:id', ...recruit, async (req, res) => {
    res.json(await journal.get(req));
  });

  router.patch('/journal/:id', ...recruit, async (req, res) => {
    res.json(await journal.update(req));
  });

  router.delete('/journal/:id', ...recruit, async (req, res) => {
    await journal.remove(req);
    res.status(204).end();
  });

  router.post('/journal/:id/follow-up', ...recruit, async (req, res) => {
    res.json(await journal.followUp(req));
  });

  return router;
}

module.exports = { checkinsJournalRoutes };
