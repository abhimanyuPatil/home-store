import type { RequestHandler } from 'express';

import { verifyToken } from './jwt.js';
import { unauthorized } from '../shared/errors.js';

declare module 'express-serve-static-core' {
  interface Request {
    userId?: string;
  }
}

export const requireAuth: RequestHandler = (request, _response, next) => {
  const authorization = request.header('authorization');
  if (!authorization?.startsWith('Bearer ')) {
    next(unauthorized());
    return;
  }

  const token = authorization.slice('Bearer '.length);
  if (!token || /\s/.test(token)) {
    next(unauthorized());
    return;
  }

  try {
    const payload = verifyToken(token);
    request.userId = payload.sub;
    next();
  } catch (error) {
    next(error);
  }
};
