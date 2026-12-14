'use strict';

const express = require('express');

function meRoutes({ authenticate, requireRecruit, profile, account }) {
  const router = express.Router();

  // Liveness only. This must work before Clerk or Supabase is configured.
  router.get('/health', (req, res) => res.json({ ok: true }));

  router.use('/me', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/me', authenticate, async (req, res) => {
    res.json(await profile.getMe(req));
  });

  router.get('/me/onboarding', authenticate, requireRecruit, async (req, res) => {
    res.json(await profile.getOnboarding(req));
  });

  router.put('/me/onboarding', authenticate, requireRecruit, async (req, res) => {
    res.json(await profile.replaceOnboarding(req));
  });

  router.patch('/me/settings', authenticate, async (req, res) => {
    res.json(await profile.updateSettings(req));
  });

  router.get('/me/export', authenticate, async (req, res) => {
    const data = await profile.exportData(req);
    res.attachment('steady-data.json').json(data);
  });

  router.delete('/me', authenticate, async (req, res) => {
    res.json(await account.deleteMe(req));
  });

  return router;
}

module.exports = { meRoutes };
