'use strict';

const { ApiError, databaseError } = require('../lib/errors');
const { requireObjectBody } = require('../lib/validate');

// The caller's own account. Today that is only deleting it.
//
// DELETE /me deletes the user's rows first (delete_my_account(), migration
// 008) and then their Clerk user. In that order because both halves can be
// retried: if Clerk fails, the app shows the error, the person taps again,
// the database step deletes nothing the second time, and Clerk is retried.
// The other order could leave rows behind with no login left to retry from.
//
// Password changes need no route: the app calls Clerk's
// user.updatePassword() directly.

function createAccountService({ logger, clerkAdmin }) {
  return {
    async deleteMe(req) {
      requireObjectBody(req.body, [], { optional: true });

      // Checked before anything is deleted, so a server without the key
      // never deletes data it can't finish deleting.
      if (!clerkAdmin) {
        logger.warn('account_delete_unavailable', { reason: 'clerk-secret-key-missing' });
        throw new ApiError(503, 'ACCOUNT_DELETE_UNAVAILABLE', "Accounts can't be deleted right now. Try again later.");
      }

      const { data: rows, error } = await req.db.rpc('delete_my_account');
      if (error) throw databaseError('delete your data', error, logger);

      try {
        await clerkAdmin.deleteUser(req.auth.userId);
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : null;
        // Already gone (an earlier attempt got this far): nothing left to do.
        if (status !== 404) {
          logger.error('account_delete_clerk_failed', { status });
          throw new ApiError(
            502,
            'ACCOUNT_DELETE_INCOMPLETE',
            "Your data was deleted, but your login couldn't be removed. Try again.",
          );
        }
      }

      logger.info('account_deleted', { rows: typeof rows === 'number' ? rows : null });
      return { deleted: true };
    },
  };
}

module.exports = { createAccountService };
