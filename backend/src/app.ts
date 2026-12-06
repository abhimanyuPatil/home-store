import { randomUUID } from 'node:crypto';
import express from 'express';

import {
  authRouter,
  createAuthRouter,
  type AuthRouterOptions,
} from './auth/routes.js';
import { requireAuth } from './auth/middleware.js';
import { errorHandler, notFoundHandler } from './shared/errors.js';
import { inventoryRouter } from './inventory/routes.js';
import { storageRouter } from './storage/routes.js';
import { suppliesRouter } from './supplies/routes.js';
import { getRuntimeStatus } from './shared/runtime-status.js';

const PROTECTED_API_PREFIXES = [
  '/api/v1/locations',
  '/api/v1/subsections',
  '/api/v1/supplies',
  '/api/v1/inventory',
];

export type CreateAppOptions = {
  auth?: AuthRouterOptions;
};

export const createApp = (options: CreateAppOptions = {}) => {
  const app = express();
  const resolvedAuthRouter = options.auth
    ? createAuthRouter(options.auth)
    : authRouter;

  app.disable('x-powered-by');
  app.use(express.json());
  app.use((request, response, next) => {
    const requestId = randomUUID();
    const requestPath = request.path;
    const startedAt = Date.now();
    response.setHeader('X-Request-Id', requestId);
    response.on('finish', () => {
      console.info(
        JSON.stringify({
          event: 'http_request',
          requestId,
          method: request.method,
          path: requestPath,
          statusCode: response.statusCode,
          durationMs: Date.now() - startedAt,
          userId: request.userId ?? null,
        }),
      );
    });
    next();
  });
  app.use((request, response, next) => {
    const origin = request.header('origin');
    const allowedOrigins = (
      process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173'
    )
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (origin && allowedOrigins.includes(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization',
      );
      response.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PATCH, DELETE, OPTIONS',
      );
    }
    if (request.method === 'OPTIONS') {
      response.status(204).send();
      return;
    }
    next();
  });

  app.use('/api/v1', resolvedAuthRouter);
  app.use(PROTECTED_API_PREFIXES, requireAuth);
  app.use('/api/v1', storageRouter);
  app.use('/api/v1', suppliesRouter);
  app.use('/api/v1', inventoryRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};

export const runtimeStatus = getRuntimeStatus();
