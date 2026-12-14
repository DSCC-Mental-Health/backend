require("./instrument.js");

const Sentry = require("@sentry/node");
const express = require('express');
const cors = require('cors')
require('dotenv').config()
const { mountApi } = require('./routes')
const app = express()
const port = process.env.PORT || 3000

const { allowedOrigin } = require('./lib/origins');
const extraOrigins = (process.env.CLERK_AUTHORIZED_PARTIES || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: (origin, done) => done(null, allowedOrigin(origin, extraOrigins)) }))
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
})
app.use(express.json())

app.get('/', (req, res) => {
  res.send('Hello')
});

// -----------------------------------------------------
// Insights, tools, support hub and BMT events API
// -----------------------------------------------------
// GET  /api/insights            GET  /api/support/resources
// GET  /api/insights/patterns   POST /api/support/handoff
// GET  /api/tools               GET  /api/events
// GET  /api/tools/:slug         GET  /api/events/upcoming
// POST /api/tools/:slug/sessions
// GET  /api/join               POST /api/join/preview
// POST /api/join               DELETE /api/join
// GET /api/commander/scope, /overview, /patterns, /insights (reports disabled)
// POST /api/commander/companies/:id/highkeys
// PATCH, DELETE /api/commander/companies/:id/highkeys/:highkeyId
// GET, POST /api/commander/companies/:id/codes
// PATCH /api/commander/companies/:id/codes/:codeId
// GET /api/health              GET /api/me
// GET /api/me/onboarding       PUT /api/me/onboarding
// PATCH /api/me/settings       GET /api/me/export
// DELETE /api/me               (deletes the account: data, then Clerk user)
// GET  /api/moods
// POST /api/checkins            GET  /api/checkins/today   GET /api/checkins
// GET  /api/journal/prompt      POST /api/journal          GET /api/journal
// GET  /api/journal/:id         PATCH /api/journal/:id     DELETE /api/journal/:id
// POST /api/journal/:id/follow-up
//
// Sign-in is Clerk's: the app sends its Clerk session token as
// "Authorization: Bearer <token>" and src/middleware/authenticate.js
// verifies it. There are no sign-up, log-in or log-out routes here.
// Mounted before Sentry's handler.
mountApi(app, { reportError: (err) => Sentry.captureException(err) })

Sentry.setupExpressErrorHandler(app);

// Do not touch this route
app.use(function onError(err, req, res, next) {
  // The error id is attached to `res.sentry` to be returned
  // and optionally displayed to the user for support.
  res.statusCode = 500;
  res.end(res.sentry + "\n");
});



// Start listening only when run directly (`node src/app.js` / `npm start`),
// so tests can import the app without opening a port.
if (require.main === module) {
  app.listen(port, () => {
    console.log(`Example app listening on port ${port}`)
  });
}

module.exports = app;
