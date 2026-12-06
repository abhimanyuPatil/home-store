import { createHmac, timingSafeEqual } from 'node:crypto';

import { unauthorized } from '../shared/errors.js';

export const SESSION_LIFETIME_SECONDS = 2_592_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type JwtPayload = {
  sub: string;
  iat: number;
  exp: number;
};

export type IssuedSessionToken = {
  token: string;
  expiresAt: string;
};

const base64Url = (value: string | Buffer): string =>
  Buffer.from(value).toString('base64url');

const secret = (): string => {
  const value = process.env.JWT_SECRET;
  if (!value || value.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters.');
  }
  return value;
};

const signatureFor = (value: string): string =>
  base64Url(createHmac('sha256', secret()).update(value).digest());

export const issueSessionToken = (
  userId: string,
  lifetimeSeconds = SESSION_LIFETIME_SECONDS,
  nowMs = Date.now(),
): IssuedSessionToken => {
  const issuedAtSeconds = Math.floor(nowMs / 1_000);
  const expiresAtSeconds = issuedAtSeconds + lifetimeSeconds;
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      sub: userId,
      iat: issuedAtSeconds,
      exp: expiresAtSeconds,
    }),
  );
  const signingInput = `${header}.${payload}`;

  return {
    token: `${signingInput}.${signatureFor(signingInput)}`,
    expiresAt: new Date(expiresAtSeconds * 1_000).toISOString(),
  };
};

export const createToken = (
  userId: string,
  lifetimeSeconds = SESSION_LIFETIME_SECONDS,
  nowMs = Date.now(),
): string => issueSessionToken(userId, lifetimeSeconds, nowMs).token;

export const verifyToken = (token: string, nowMs = Date.now()): JwtPayload => {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw unauthorized('The session token is invalid.');
  }

  const [header, payload, signature] = parts;
  if (!header || !payload || !signature) {
    throw unauthorized('The session token is invalid.');
  }

  const expected = signatureFor(`${header}.${payload}`);
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  ) {
    throw unauthorized('The session token is invalid.');
  }

  try {
    const parsedHeader = JSON.parse(
      Buffer.from(header, 'base64url').toString('utf8'),
    ) as { alg?: unknown; typ?: unknown };
    const parsedPayload = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as { sub?: unknown; iat?: unknown; exp?: unknown };

    const nowSeconds = Math.floor(nowMs / 1_000);
    if (
      parsedHeader.alg !== 'HS256' ||
      parsedHeader.typ !== 'JWT' ||
      typeof parsedPayload.sub !== 'string' ||
      !UUID_PATTERN.test(parsedPayload.sub) ||
      typeof parsedPayload.iat !== 'number' ||
      !Number.isFinite(parsedPayload.iat) ||
      typeof parsedPayload.exp !== 'number' ||
      !Number.isFinite(parsedPayload.exp) ||
      parsedPayload.exp <= nowSeconds
    ) {
      throw new Error('Invalid claims');
    }

    return {
      sub: parsedPayload.sub,
      iat: parsedPayload.iat,
      exp: parsedPayload.exp,
    };
  } catch {
    throw unauthorized('The session token is invalid or expired.');
  }
};
