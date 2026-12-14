'use strict';

const express = require('express');
const { loadConfig } = require('../config');
const { createLogger } = require('../lib/logger');
const { ApiError } = require('../lib/errors');
const { createClerkVerifier, createClerkAdmin } = require('../lib/clerk');
const { createSupabaseFactory } = require('../lib/supabase');
const { createAuthenticate } = require('../middleware/authenticate');
const { requireRecruit } = require('../middleware/requireRecruit');
const { apiBodyErrorHandler, createApiErrorHandler } = require('../middleware/errorHandlers');
const { createClaudeClient } = require('../services/claudeClient');
const { createInsightsService } = require('../services/insightsService');
const { createToolsService } = require('../services/toolsService');
const { createSupportService } = require('../services/supportService');
const { createEventsService } = require('../services/eventsService');
const { createJoinService } = require('../services/joinService');
const { commanderRoutes } = require('./commander');
const { createCommanderService } = require('../services/commanderService');
const { createProfileService } = require('../services/profileService');
const { createAccountService } = require('../services/accountService');
const { createEmotionClient } = require('../services/emotionClient');
const { createCheckinsService } = require('../services/checkinsService');
const { createJournalService } = require('../services/journalService');
const { insightsRoutes } = require('./insights');
const { toolsRoutes } = require('./tools');
const { supportRoutes } = require('./support');
const { eventsRoutes } = require('./events');
const { joinRoutes } = require('./join');
const { meRoutes } = require('./me');
const { checkinsJournalRoutes } = require('./checkinsJournal');

// Dependencies can be overridden (tests pass fakes for Clerk, Supabase, Claude
// and the emotion classifier).
function buildDeps(overrides = {}) {
  const config = overrides.config || loadConfig();
  const logger = overrides.logger || createLogger();
  return {
    config,
    logger,
    limitNow: overrides.limitNow || Date.now,
    now: overrides.now || (() => new Date()),
    reportError: overrides.reportError || null,
    clerk: overrides.clerk || createClerkVerifier(config),
    // null when CLERK_SECRET_KEY isn't set; tests pass a fake or null.
    clerkAdmin: 'clerkAdmin' in overrides ? overrides.clerkAdmin : createClerkAdmin(config),
    supabase: overrides.supabase || createSupabaseFactory(config),
    claude: overrides.claude || createClaudeClient({
      apiKey: config.anthropicApiKey,
      model: config.anthropicModel,
      timeoutMs: config.claudeTimeoutMs,
    }),
    emotion: overrides.emotion || createEmotionClient({
      approvedUrl: config.approvedEmotionUrl,
      token: config.emotionApiToken,
      url: config.emotionApiUrl,
      timeoutMs: config.emotionTimeoutMs,
      logger,
    }),
  };
}

function createApiRouter(overrides = {}) {
  const deps = buildDeps(overrides);
  const authenticate = createAuthenticate(deps);
  const ctx = {
    authenticate,
    requireRecruit,
    insights: createInsightsService(deps),
    tools: createToolsService(deps),
    support: createSupportService(deps),
    events: createEventsService(deps),
    join: createJoinService(deps),
    commander: createCommanderService(deps),
    profile: createProfileService(deps),
    account: createAccountService(deps),
    checkins: createCheckinsService(deps),
    journal: createJournalService(deps),
  };

  const router = express.Router();
  router.use(insightsRoutes(ctx));
  router.use(toolsRoutes(ctx));
  router.use(supportRoutes(ctx));
  router.use(eventsRoutes(ctx));
  router.use(joinRoutes(ctx));
  router.use(meRoutes(ctx));
  router.use(commanderRoutes(ctx));
  router.use(checkinsJournalRoutes(ctx));

  // Unknown /api/* path.
  router.use((req, res, next) => next(new ApiError(404, 'NOT_FOUND', 'No such endpoint.')));
  router.use(createApiErrorHandler(deps));
  return router;
}

// Mounts the API under /api. Call BEFORE Sentry.setupExpressErrorHandler(app).
function mountApi(app, overrides = {}) {
  app.use('/api', createApiRouter(overrides));
  app.use('/api', apiBodyErrorHandler);
}

module.exports = { mountApi, createApiRouter, buildDeps };
