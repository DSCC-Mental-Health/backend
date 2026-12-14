'use strict';

function allowedOrigin(origin, extra = []) {
  return !origin || extra.includes(origin)
    || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(origin)
    || /^https:\/\/steady-dscc(?:--[a-z0-9-]+)?\.expo\.app$/.test(origin);
}

module.exports = { allowedOrigin };
