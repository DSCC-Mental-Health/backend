'use strict';

const { ApiError } = require('../lib/errors');

// Rolling one-minute window per verified Clerk user, local to this process.
// Store timestamps only and prune dormant users even on a quiet server.
function createRequestLimit({ now = Date.now } = {}) {
  const windowMs = 60_000;
  const requests = new Map();
  const prune = () => {
    const cutoff = Number(now()) - windowMs;
    for (const [id, times] of requests) {
      if (times[times.length - 1] <= cutoff) requests.delete(id);
    }
    if (requests.size) setTimeout(prune, windowMs).unref();
  };

  return function checkLimit(userId, res) {
    const at = Number(now());
    const times = requests.get(userId) || [];
    while (times.length && times[0] <= at - windowMs) times.shift();
    if (times.length >= 60) {
      res.set('Retry-After', String(Math.ceil((times[0] + windowMs - at) / 1000)));
      throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Please try again in a minute.');
    }
    if (!requests.size) setTimeout(prune, windowMs).unref();
    times.push(at);
    requests.set(userId, times);
  };
}

module.exports = { createRequestLimit };
