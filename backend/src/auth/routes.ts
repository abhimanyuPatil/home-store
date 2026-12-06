import { Router } from 'express';

import {
  exchangeFirebaseSession,
  type SessionExchangeDependencies,
} from './index.js';
import { asyncRoute, badRequest } from '../shared/errors.js';
import {
  createPostgresRateLimiter,
  type PostgresRateLimiterOptions,
} from '../shared/rate-limit.js';
import { requiredString } from '../shared/validation.js';

export type AuthRouterOptions = SessionExchangeDependencies & {
  rateLimit?: PostgresRateLimiterOptions;
};

const parseIdToken = (value: unknown): string => {
  const idToken = requiredString(value, 'idToken');
  if (idToken.trim().length === 0) {
    throw badRequest('idToken must be a non-empty string.');
  }
  return idToken;
};

export const createAuthRouter = (options: AuthRouterOptions = {}): Router => {
  const router = Router();
  const rateLimitOptions: PostgresRateLimiterOptions = {
    now: options.now,
    ...options.rateLimit,
  };

  router.post(
    '/auth/session',
    createPostgresRateLimiter(rateLimitOptions),
    asyncRoute(async (request, response) => {
      const idToken = parseIdToken(request.body?.idToken);
      const session = await exchangeFirebaseSession(idToken, options);
      request.userId = session.user.id;
      response.status(200).json(session);
    }),
  );

  return router;
};

export const authRouter = createAuthRouter();
