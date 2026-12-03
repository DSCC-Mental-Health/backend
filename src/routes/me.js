'use strict';

const express = require('express');

// The signed-in user's own account. Any signed-in user, recruit, commander
// or not yet joined, can delete their account.
function meRoutes({ authenticate, account }) {
  const router = express.Router();

  router.delete('/me', authenticate, async (req, res) => {
    res.json(await account.deleteMe(req));
  });

  return router;
}

module.exports = { meRoutes };
