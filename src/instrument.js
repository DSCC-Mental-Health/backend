// Import with `import * as Sentry from "@sentry/node"` if you are using ESM
const Sentry = require("@sentry/node");

// Never send bearer tokens, cookies or request bodies (which can contain
// handoff reasons or journal text) to Sentry.
function scrubRequest(event) {
  if (event && event.request) {
    delete event.request.data;
    delete event.request.query_string;
    if (typeof event.request.url === 'string') event.request.url = event.request.url.split(/[?#]/)[0];
    delete event.request.cookies;
    if (event.request.headers) {
      for (const name of Object.keys(event.request.headers)) {
        if (/^(authorization|cookie|x-api-key|apikey)$/i.test(name)) delete event.request.headers[name];
      }
    }
  }
  if (event) {
    delete event.user;
    delete event.breadcrumbs;
    delete event.extra;
  }
  return event;
}

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  // Tests must not report to the real Sentry project.
  enabled: Boolean(process.env.SENTRY_DSN) && process.env.NODE_ENV !== "test",
  sendDefaultPii: false,
  beforeSend: scrubRequest,
  beforeSendTransaction: scrubRequest,
  dataCollection: {
    // To disable sending user data and HTTP bodies, uncomment the lines below. For more info visit:
    // https://docs.sentry.io/platforms/javascript/guides/node/configuration/options/#dataCollection
    // userInfo: false,
    // httpBodies: [],
  },
});

module.exports = { scrubRequest };
