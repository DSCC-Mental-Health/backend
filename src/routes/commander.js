'use strict';

const express = require('express');
const { forbidden } = require('../lib/errors');

function requireCommander(req, res, next) {
  if (req.auth.role !== 'commander') throw forbidden('COMMANDERS_ONLY', 'This page is for commanders.');
  // The RPC additionally checks the signed staff role and exact assignment.
  res.set('Cache-Control', 'private, no-store');
  next();
}

function commanderRoutes({ authenticate, commander }) {
  const router = express.Router();
  const guard = [authenticate, requireCommander];
  const company = '/commander/companies/:id';
  router.get('/commander/scope', ...guard, async (req, res) => {
    res.json(await commander.scope(req));
  });
  for (const report of ['overview', 'patterns', 'insights']) {
    router.get('/commander/' + report, ...guard, async (req, res) => {
      res.json(await commander.report(req, report));
    });
  }
  router.post(company + '/highkeys', ...guard, async (req, res) => {
    res.status(201).json(await commander.schedule(req, 'add'));
  });
  router.patch(company + '/highkeys/:highkeyId', ...guard, async (req, res) => {
    res.json(await commander.schedule(req, 'edit'));
  });
  router.delete(company + '/highkeys/:highkeyId', ...guard, async (req, res) => {
    await commander.schedule(req, 'remove');
    res.status(204).end();
  });
  router.get(company + '/codes', ...guard, async (req, res) => {
    res.json(await commander.codes(req, 'list_codes'));
  });
  router.post(company + '/codes', ...guard, async (req, res) => {
    res.status(201).json(await commander.codes(req, 'create_code'));
  });
  router.patch(company + '/codes/:codeId', ...guard, async (req, res) => {
    res.json(await commander.codes(req, 'disable_code'));
  });
  return router;
}

module.exports = { commanderRoutes };
