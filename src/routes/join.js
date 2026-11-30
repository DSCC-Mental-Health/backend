'use strict';

const express = require('express');

// Any signed-in user: someone who hasn't joined yet has no company, so
// requireRecruit can't guard these.
function joinRoutes({ authenticate, join }) {
  const router = express.Router();

  // Registered before /join so "preview" is never read as anything else.
  router.post('/join/preview', authenticate, async (req, res) => {
    res.json(await join.preview(req));
  });

  router.get('/join', authenticate, async (req, res) => {
    res.json(await join.current(req));
  });

  router.post('/join', authenticate, async (req, res) => {
    res.json(await join.join(req));
  });

  router.delete('/join', authenticate, async (req, res) => {
    res.json(await join.leave(req));
  });

  return router;
}

module.exports = { joinRoutes };
