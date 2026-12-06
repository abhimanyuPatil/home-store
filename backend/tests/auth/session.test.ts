import { randomUUID, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import express from 'express';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createApp } from '../../src/app.js';
import {
  SESSION_LIFETIME_SECONDS,
  createFirebaseTokenVerifier,
  createToken,
  issueSessionToken,
  requireAuth,
  resetFirebaseJwksCache,
  verifyToken,
} from '../../src/auth/index.js';
import * as databaseModule from '../../src/persistence/database.js';
import { migrate } from '../../src/persistence/migrations.js';
import { errorHandler } from '../../src/shared/errors.js';
import type { RateLimitQueryExecutor } from '../../src/shared/rate-limit.js';

const { subtle } = webcrypto;

const TEST_JWT_SECRET = 'test-secret-that-is-at-least-32-characters';
const TEST_PROJECT_ID = 'home-store-auth-test';
const TEST_ISSUER = `https://securetoken.google.com/${TEST_PROJECT_ID}`;
const BASE_TIME_MS = Date.UTC(2026, 11, 1, 10, 0, 0);
const BASE_TIME_SECONDS = Math.floor(BASE_TIME_MS / 1_000);

type TestSigningKey = {
  kid: string;
  privateKey: webcrypto.CryptoKey;
  publicJwk: webcrypto.JsonWebKey & {
    kid: string;
    alg: string;
    use: string;
    kty: string;
  };
};

const generateTestSigningKey = async (kid: string): Promise<TestSigningKey> => {
  const keyPair = await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );

  const exportedPublic = await subtle.exportKey('jwk', keyPair.publicKey);
  return {
    kid,
    privateKey: keyPair.privateKey,
    publicJwk: {
      ...exportedPublic,
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      kid,
    },
  };
};

const base64UrlEncodeJson = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

const signRs256Jwt = async (
  privateKey: webcrypto.CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> => {
  const encodedHeader = base64UrlEncodeJson(header);
  const encodedPayload = base64UrlEncodeJson(payload);
  const signingInput = new TextEncoder().encode(
    `${encodedHeader}.${encodedPayload}`,
  );
  const signatureBuffer = await subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    signingInput,
  );
  return `${encodedHeader}.${encodedPayload}.${Buffer.from(signatureBuffer).toString('base64url')}`;
};

const createJwksResponse = (
  keys: unknown[],
  cacheControl = 'public, max-age=3600',
  status = 200,
): Response =>
  new Response(JSON.stringify({ keys }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': cacheControl,
    },
  });

type FakeUserRecord = {
  id: string;
  mobileNumber: string;
  firebaseUid: string | null;
  updatedAtMs: number;
};

const createFakeAuthEnvironment = (nowMs = BASE_TIME_MS) => {
  let currentNowMs = nowMs;
  const usersByMobile = new Map<string, FakeUserRecord>();
  const rateLimitWindows = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  let transactionCount = 0;

  const rateLimitDb: RateLimitQueryExecutor = {
    query: async <T extends QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> => {
      if (text.includes('DELETE FROM auth_rate_limits')) {
        const cutoffMs = Date.parse(String(values?.[0]));
        for (const [key, entry] of rateLimitWindows.entries()) {
          if (entry.expiresAtMs <= cutoffMs) {
            rateLimitWindows.delete(key);
          }
        }
        return { rows: [] } as unknown as QueryResult<T>;
      }

      if (text.includes('INSERT INTO auth_rate_limits')) {
        const bucketKey = String(values?.[0]);
        const windowStartMs = Date.parse(String(values?.[1]));
        const expiresAtMs = Date.parse(String(values?.[2]));
        const key = `${bucketKey}|${windowStartMs}`;
        const existing = rateLimitWindows.get(key);
        const count = existing ? existing.count + 1 : 1;
        rateLimitWindows.set(key, { count, expiresAtMs });
        return {
          rows: [{ count } as unknown as T],
        } as unknown as QueryResult<T>;
      }

      throw new Error(`Unexpected rate-limit SQL: ${text}`);
    },
  };

  const userDb = {
    transaction: async <T>(work: (client: PoolClient) => Promise<T>) => {
      transactionCount += 1;
      const fakeClient = {
        query: async (sql: string, values?: unknown[]) => {
          if (!sql.includes('INSERT INTO users')) {
            throw new Error(`Unexpected user transaction SQL: ${sql}`);
          }
          const mobileNumber = String(values?.[0]);
          const firebaseUid = String(values?.[1]);
          const existing = usersByMobile.get(mobileNumber);

          if (existing) {
            existing.firebaseUid = firebaseUid;
            existing.updatedAtMs = currentNowMs;
            return {
              rows: [
                {
                  id: existing.id,
                  mobile_number: existing.mobileNumber,
                },
              ],
            };
          }

          const created: FakeUserRecord = {
            id: randomUUID(),
            mobileNumber,
            firebaseUid,
            updatedAtMs: currentNowMs,
          };
          usersByMobile.set(mobileNumber, created);
          return {
            rows: [
              {
                id: created.id,
                mobile_number: created.mobileNumber,
              },
            ],
          };
        },
      } as unknown as PoolClient;

      return work(fakeClient);
    },
  };

  return {
    usersByMobile,
    rateLimitWindows,
    rateLimitDb,
    userDb,
    getTransactionCount: () => transactionCount,
    getNowMs: () => currentNowMs,
    setNowMs: (nextMs: number) => {
      currentNowMs = nextMs;
    },
  };
};

const originalEnv = {
  jwtSecret: process.env.JWT_SECRET,
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID,
  databaseUrl: process.env.DATABASE_URL,
  legacyOwnerMobile: process.env.LEGACY_OWNER_MOBILE,
  rateLimitMaxAttempts: process.env.RATE_LIMIT_MAX_ATTEMPTS,
  rateLimitWindowMs: process.env.RATE_LIMIT_WINDOW_MS,
};

const restoreEnv = (): void => {
  if (originalEnv.jwtSecret === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = originalEnv.jwtSecret;
  }

  if (originalEnv.firebaseProjectId === undefined) {
    delete process.env.FIREBASE_PROJECT_ID;
  } else {
    process.env.FIREBASE_PROJECT_ID = originalEnv.firebaseProjectId;
  }

  if (originalEnv.databaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalEnv.databaseUrl;
  }

  if (originalEnv.legacyOwnerMobile === undefined) {
    delete process.env.LEGACY_OWNER_MOBILE;
  } else {
    process.env.LEGACY_OWNER_MOBILE = originalEnv.legacyOwnerMobile;
  }

  if (originalEnv.rateLimitMaxAttempts === undefined) {
    delete process.env.RATE_LIMIT_MAX_ATTEMPTS;
  } else {
    process.env.RATE_LIMIT_MAX_ATTEMPTS = originalEnv.rateLimitMaxAttempts;
  }

  if (originalEnv.rateLimitWindowMs === undefined) {
    delete process.env.RATE_LIMIT_WINDOW_MS;
  } else {
    process.env.RATE_LIMIT_WINDOW_MS = originalEnv.rateLimitWindowMs;
  }
};

describe('30-day HS256 JWT & requireAuth context', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  it('issues a 30-day (2,592,000s) HS256 JWT with sub = userId UUID and verifies it until expiry', () => {
    expect(SESSION_LIFETIME_SECONDS).toBe(2_592_000);

    const userId = 'b6d9c7a4-5c4b-4b2e-9a4a-3e8a7f12b901';
    const issued = issueSessionToken(
      userId,
      SESSION_LIFETIME_SECONDS,
      BASE_TIME_MS,
    );

    expect(issued.expiresAt).toBe(
      new Date((BASE_TIME_SECONDS + 2_592_000) * 1_000).toISOString(),
    );

    const payloadAtIssuance = verifyToken(issued.token, BASE_TIME_MS);
    expect(payloadAtIssuance).toEqual({
      sub: userId,
      iat: BASE_TIME_SECONDS,
      exp: BASE_TIME_SECONDS + 2_592_000,
    });

    // Valid 1 second before 30-day expiry
    const payloadBeforeExpiry = verifyToken(
      issued.token,
      BASE_TIME_MS + 2_591_999 * 1_000,
    );
    expect(payloadBeforeExpiry.sub).toBe(userId);

    // Rejected at exact 30-day expiry boundary
    expect(() =>
      verifyToken(issued.token, BASE_TIME_MS + 2_592_000 * 1_000),
    ).toThrow(
      expect.objectContaining({
        statusCode: 401,
        code: 'UNAUTHORIZED',
      }),
    );
  });

  it.each([
    {
      scenario: 'legacy non-UUID subject ("household")',
      buildToken: () =>
        createToken('household', SESSION_LIFETIME_SECONDS, BASE_TIME_MS),
    },
    {
      scenario: 'arbitrary non-UUID subject',
      buildToken: () =>
        createToken('user-12345', SESSION_LIFETIME_SECONDS, BASE_TIME_MS),
    },
    {
      scenario: 'expired token',
      buildToken: () => createToken(randomUUID(), -10, BASE_TIME_MS),
    },
    {
      scenario: 'tampered signature',
      buildToken: () => {
        const valid = createToken(
          randomUUID(),
          SESSION_LIFETIME_SECONDS,
          BASE_TIME_MS,
        );
        const [h, p] = valid.split('.');
        return `${h}.${p}.tampered-signature-value-123456789012345`;
      },
    },
    {
      scenario: 'malformed token string',
      buildToken: () => 'not-a-jwt',
    },
  ])('rejects $scenario with 401 UNAUTHORIZED', ({ buildToken }) => {
    const token = buildToken();
    expect(() => verifyToken(token, BASE_TIME_MS)).toThrow(
      expect.objectContaining({
        statusCode: 401,
        code: 'UNAUTHORIZED',
      }),
    );
  });

  it('populates request.userId on valid bearer tokens and rejects missing, malformed, non-UUID-sub, or expired tokens on protected routes', async () => {
    const probeApp = express();
    probeApp.get('/protected', requireAuth, (req, res) => {
      res.status(200).json({ userId: req.userId });
    });
    probeApp.use(errorHandler);

    const validUserId = randomUUID();
    const validToken = createToken(validUserId);
    const legacyHouseholdToken = createToken('household');
    const expiredToken = createToken(validUserId, -5);

    const okResponse = await request(probeApp)
      .get('/protected')
      .set('Authorization', `Bearer ${validToken}`);
    expect(okResponse.status).toBe(200);
    expect(okResponse.body).toEqual({ userId: validUserId });

    for (const authHeader of [
      undefined,
      'Basic dXNlcjpwYXNz',
      'Bearer ',
      `Bearer ${validToken} extra`,
      'Bearer invalid.token.value',
      `Bearer ${legacyHouseholdToken}`,
      `Bearer ${expiredToken}`,
    ]) {
      const req = request(probeApp).get('/protected');
      if (authHeader !== undefined) {
        req.set('Authorization', authHeader);
      }
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }

    // Also verify createApp() gates domain routes with requireAuth
    const appInstance = createApp();
    const unauthLocations = await request(appInstance).get('/api/v1/locations');
    expect(unauthLocations.status).toBe(401);
    expect(unauthLocations.body.error.code).toBe('UNAUTHORIZED');

    const nonUuidLocations = await request(appInstance)
      .get('/api/v1/locations')
      .set('Authorization', `Bearer ${legacyHouseholdToken}`);
    expect(nonUuidLocations.status).toBe(401);
    expect(nonUuidLocations.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('POST /api/v1/auth/session, PIN retirement & log redaction', () => {
  let signingKey: TestSigningKey;
  let untrustedKey: TestSigningKey;

  beforeAll(async () => {
    [signingKey, untrustedKey] = await Promise.all([
      generateTestSigningKey('firebase-kid-1'),
      generateTestSigningKey('untrusted-kid'),
    ]);
  });

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.FIREBASE_PROJECT_ID = TEST_PROJECT_ID;
    delete process.env.RATE_LIMIT_MAX_ATTEMPTS;
    delete process.env.RATE_LIMIT_WINDOW_MS;
  });

  afterEach(() => {
    resetFirebaseJwksCache();
    vi.restoreAllMocks();
    restoreEnv();
  });

  const buildFirebaseIdToken = (
    overrides: Record<string, unknown> = {},
    key: TestSigningKey = signingKey,
  ): Promise<string> =>
    signRs256Jwt(
      key.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: key.kid },
      {
        iss: TEST_ISSUER,
        aud: TEST_PROJECT_ID,
        sub: 'firebase-uid-primary',
        iat: BASE_TIME_SECONDS - 15,
        exp: BASE_TIME_SECONDS + 3_600,
        phone_number: '+919876543210',
        ...overrides,
      },
    );

  it('provisions a first-time +91 user and signs in a returning +91 user with identical 200 shape, 30-day JWT, and no duplicate user rows', async () => {
    const env = createFakeAuthEnvironment(BASE_TIME_MS);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(createJwksResponse([signingKey.publicJwk]));
    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: fetchMock,
      now: env.getNowMs,
    });

    const app = createApp({
      auth: {
        db: env.userDb,
        verifyIdToken: verifier.verifyFirebaseIdToken,
        now: env.getNowMs,
        rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
      },
    });

    // 1. First-time user sign-in
    const firstIdToken = await buildFirebaseIdToken({
      sub: 'firebase-uid-device-1',
      phone_number: '+919876543210',
    });

    const firstResponse = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken: firstIdToken });

    expect(firstResponse.status).toBe(200);
    expect(Object.keys(firstResponse.body).sort()).toEqual([
      'expiresAt',
      'token',
      'user',
    ]);
    expect(firstResponse.body.user).toEqual({
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
      mobileNumber: '+919876543210',
    });

    const firstDecoded = verifyToken(firstResponse.body.token, BASE_TIME_MS);
    expect(firstDecoded.sub).toBe(firstResponse.body.user.id);
    expect(firstDecoded.exp - firstDecoded.iat).toBe(2_592_000);
    expect(firstResponse.body.expiresAt).toBe(
      new Date(firstDecoded.exp * 1_000).toISOString(),
    );
    expect(env.usersByMobile.size).toBe(1);

    // 2. Returning user sign-in 10 minutes later on a second device
    env.setNowMs(BASE_TIME_MS + 600_000);
    const secondIdToken = await buildFirebaseIdToken({
      sub: 'firebase-uid-device-1',
      iat: Math.floor(env.getNowMs() / 1_000) - 5,
      exp: Math.floor(env.getNowMs() / 1_000) + 3_600,
      phone_number: '+919876543210',
    });

    const secondResponse = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken: secondIdToken });

    expect(secondResponse.status).toBe(200);
    expect(Object.keys(secondResponse.body).sort()).toEqual([
      'expiresAt',
      'token',
      'user',
    ]);
    expect(secondResponse.body.user).toEqual(firstResponse.body.user);
    expect(env.usersByMobile.size).toBe(1);

    // Both devices' 30-day tokens are concurrently valid
    expect(verifyToken(firstResponse.body.token, env.getNowMs()).sub).toBe(
      firstResponse.body.user.id,
    );
    expect(verifyToken(secondResponse.body.token, env.getNowMs()).sub).toBe(
      firstResponse.body.user.id,
    );
  });

  it('seamlessly binds firebase_uid and preserves existing user.id for a pre-migrated LEGACY_OWNER_MOBILE account (firebase_uid = NULL)', async () => {
    const env = createFakeAuthEnvironment(BASE_TIME_MS);
    const legacyUserId = 'a3f1e2d4-8b7c-4d5a-9c1b-2e3f4a5b6c7d';
    env.usersByMobile.set('+919876543210', {
      id: legacyUserId,
      mobileNumber: '+919876543210',
      firebaseUid: null,
      updatedAtMs: BASE_TIME_MS - 86_400_000,
    });

    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(createJwksResponse([signingKey.publicJwk])),
      now: env.getNowMs,
    });

    const app = createApp({
      auth: {
        db: env.userDb,
        verifyIdToken: verifier.verifyFirebaseIdToken,
        now: env.getNowMs,
        rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
      },
    });

    const idToken = await buildFirebaseIdToken({
      sub: 'firebase-uid-legacy-owner',
      phone_number: '+919876543210',
    });

    const response = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken });

    expect(response.status).toBe(200);
    expect(response.body.user).toEqual({
      id: legacyUserId,
      mobileNumber: '+919876543210',
    });
    expect(verifyToken(response.body.token, BASE_TIME_MS).sub).toBe(
      legacyUserId,
    );
    expect(env.usersByMobile.get('+919876543210')?.firebaseUid).toBe(
      'firebase-uid-legacy-owner',
    );
    expect(env.usersByMobile.size).toBe(1);
  });

  it.each([
    { label: 'missing idToken', payload: {} },
    { label: 'empty idToken', payload: { idToken: '' } },
    { label: 'whitespace-only idToken', payload: { idToken: '   ' } },
    { label: 'non-string idToken', payload: { idToken: 12345 } },
  ])(
    'returns 400 BAD_REQUEST for $label without calling JWKS or creating a user',
    async ({ payload }) => {
      const env = createFakeAuthEnvironment(BASE_TIME_MS);
      const verifySpy = vi.fn();

      const app = createApp({
        auth: {
          db: env.userDb,
          verifyIdToken: verifySpy,
          now: env.getNowMs,
          rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
        },
      });

      const response = await request(app)
        .post('/api/v1/auth/session')
        .send(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: {
          code: 'BAD_REQUEST',
          message: 'idToken must be a non-empty string.',
          details: {},
        },
      });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(env.getTransactionCount()).toBe(0);
    },
  );

  it('returns 400 BAD_REQUEST for malformed JSON payloads', async () => {
    const env = createFakeAuthEnvironment(BASE_TIME_MS);
    const app = createApp({
      auth: {
        db: env.userDb,
        rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
      },
    });

    const response = await request(app)
      .post('/api/v1/auth/session')
      .set('Content-Type', 'application/json')
      .send('{"idToken":');

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('BAD_REQUEST');
  });

  it.each([
    {
      scenario: 'untrusted signature',
      createTokenFn: () => buildFirebaseIdToken({}, untrustedKey),
    },
    {
      scenario: 'expired Firebase ID token',
      createTokenFn: () =>
        buildFirebaseIdToken({ exp: BASE_TIME_SECONDS - 10 }),
    },
    {
      scenario: 'non-+91 US phone number',
      createTokenFn: () =>
        buildFirebaseIdToken({ phone_number: '+14155552671' }),
    },
    {
      scenario: 'invalid +91 starting digit',
      createTokenFn: () =>
        buildFirebaseIdToken({ phone_number: '+915876543210' }),
    },
  ])(
    'returns 401 UNAUTHORIZED on $scenario without touching users table',
    async ({ createTokenFn }) => {
      const env = createFakeAuthEnvironment(BASE_TIME_MS);
      const verifier = createFirebaseTokenVerifier({
        firebaseProjectId: TEST_PROJECT_ID,
        fetchImpl: vi
          .fn<typeof fetch>()
          .mockResolvedValue(createJwksResponse([signingKey.publicJwk])),
        now: env.getNowMs,
      });

      const app = createApp({
        auth: {
          db: env.userDb,
          verifyIdToken: verifier.verifyFirebaseIdToken,
          now: env.getNowMs,
          rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
        },
      });

      const badToken = await createTokenFn();
      const response = await request(app)
        .post('/api/v1/auth/session')
        .send({ idToken: badToken });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or expired authentication token.',
          details: {},
        },
      });
      expect(env.getTransactionCount()).toBe(0);
      expect(env.usersByMobile.size).toBe(0);
    },
  );

  it('returns 429 RATE_LIMITED when per-IP session exchange quota is exhausted', async () => {
    const env = createFakeAuthEnvironment(BASE_TIME_MS);
    const verifySpy = vi.fn(async () => ({
      firebaseUid: 'uid-rate-limit',
      mobileNumber: '+919876543210',
    }));

    const app = createApp({
      auth: {
        db: env.userDb,
        verifyIdToken: verifySpy,
        now: env.getNowMs,
        rateLimit: {
          db: env.rateLimitDb,
          maxAttempts: 2,
          windowMs: 900_000,
          now: env.getNowMs,
        },
      },
    });

    const res1 = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken: 'valid-token-1' });
    const res2 = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken: 'valid-token-2' });
    const res3 = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken: 'valid-token-3' });

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res3.status).toBe(429);
    expect(res3.body).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many attempts. Try again later.',
        details: {},
      },
    });
    // 3rd request was rejected before calling JWKS verification or DB upsert
    expect(verifySpy).toHaveBeenCalledTimes(2);
    expect(env.getTransactionCount()).toBe(2);
  });

  it('returns 503 SERVICE_UNAVAILABLE when cold-cache Google JWKS fetch fails', async () => {
    const env = createFakeAuthEnvironment(BASE_TIME_MS);
    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        createJwksResponse([], 'no-store', 503),
      ),
      now: env.getNowMs,
    });

    const app = createApp({
      auth: {
        db: env.userDb,
        verifyIdToken: verifier.verifyFirebaseIdToken,
        now: env.getNowMs,
        rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
      },
    });

    const idToken = await buildFirebaseIdToken();
    const response = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message:
          'Authentication verification keys are temporarily unavailable. Try again later.',
        details: {},
      },
    });
    expect(env.getTransactionCount()).toBe(0);
  });

  it('retires legacy POST /api/v1/session and returns 404 NOT_FOUND', async () => {
    const app = createApp();

    const unauthenticatedLegacy = await request(app)
      .post('/api/v1/session')
      .send({ pin: '1234' });
    expect(unauthenticatedLegacy.status).toBe(404);
    expect(unauthenticatedLegacy.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'The requested resource was not found.',
        details: {},
      },
    });

    const bearerToken = createToken(randomUUID());
    const authenticatedLegacy = await request(app)
      .post('/api/v1/session')
      .set('Authorization', `Bearer ${bearerToken}`)
      .send({ pin: '1234' });
    expect(authenticatedLegacy.status).toBe(404);
    expect(authenticatedLegacy.body.error.code).toBe('NOT_FOUND');
  });

  it('records userId in structured http_request logs and never logs idToken, bearer tokens, Authorization headers, or +91 mobile numbers', async () => {
    const env = createFakeAuthEnvironment(BASE_TIME_MS);
    const secretMobile = '+919876543210';
    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(createJwksResponse([signingKey.publicJwk])),
      now: env.getNowMs,
    });

    vi.spyOn(databaseModule.database, 'query').mockResolvedValue({
      rows: [],
    } as unknown as QueryResult<QueryResultRow>);

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const app = createApp({
      auth: {
        db: env.userDb,
        verifyIdToken: verifier.verifyFirebaseIdToken,
        now: env.getNowMs,
        rateLimit: { db: env.rateLimitDb, now: env.getNowMs },
      },
    });

    const firebaseIdToken = await buildFirebaseIdToken({
      phone_number: secretMobile,
    });

    // 1. Session exchange (200)
    const sessionRes = await request(app)
      .post('/api/v1/auth/session')
      .send({ idToken: firebaseIdToken });
    expect(sessionRes.status).toBe(200);
    const homeStoreJwt: string = sessionRes.body.token;
    const userId: string = sessionRes.body.user.id;

    // 2. Authenticated GET /api/v1/locations (200)
    const authedLocationsRes = await request(app)
      .get('/api/v1/locations')
      .set('Authorization', `Bearer ${homeStoreJwt}`);
    expect(authedLocationsRes.status).toBe(200);

    // 3. Unauthenticated GET /api/v1/locations (401)
    const unauthedLocationsRes = await request(app).get('/api/v1/locations');
    expect(unauthedLocationsRes.status).toBe(401);

    // 4. Lambda handler wrapper invocation check (ensures raw API Gateway event is never dumped)
    const { handler } = await import('../../src/handler.js');
    await handler(
      {
        version: '2.0',
        routeKey: 'GET /api/v1/locations',
        rawPath: '/api/v1/locations',
        rawQueryString: '',
        headers: {
          authorization: `Bearer ${homeStoreJwt}`,
        },
        requestContext: {
          accountId: '123456789012',
          apiId: 'api-id',
          domainName: 'example.com',
          domainPrefix: 'example',
          http: {
            method: 'GET',
            path: '/api/v1/locations',
            protocol: 'HTTP/1.1',
            sourceIp: '203.0.113.10',
            userAgent: 'vitest',
          },
          requestId: 'req-1',
          routeKey: 'GET /api/v1/locations',
          stage: '$default',
          time: '01/Dec/2026:10:00:00 +0000',
          timeEpoch: BASE_TIME_MS,
        },
        isBase64Encoded: false,
      } as APIGatewayProxyEventV2,
      {} as Context,
    );

    const infoMessages = infoSpy.mock.calls.map((args) => String(args[0]));
    const parsedHttpLogs = infoMessages
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'http_request');

    expect(parsedHttpLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'http_request',
          method: 'POST',
          path: '/api/v1/auth/session',
          statusCode: 200,
          userId,
        }),
        expect.objectContaining({
          event: 'http_request',
          method: 'GET',
          path: '/api/v1/locations',
          statusCode: 200,
          userId,
        }),
        expect.objectContaining({
          event: 'http_request',
          method: 'GET',
          path: '/api/v1/locations',
          statusCode: 401,
          userId: null,
        }),
      ]),
    );

    const combinedLogs = [
      ...infoSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
      ...warnSpy.mock.calls.flat(),
    ]
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join('\n');

    expect(combinedLogs).not.toContain(firebaseIdToken);
    expect(combinedLogs).not.toContain(homeStoreJwt);
    expect(combinedLogs).not.toContain(`Bearer ${homeStoreJwt}`);
    expect(combinedLogs).not.toContain(secretMobile);
    expect(combinedLogs).not.toContain('9876543210');
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const INTEGRATION_SCHEMA = 'auth_session_it_test';

const withSearchPath = (connectionString: string, schema: string): string => {
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
};

describe.skipIf(!testDatabaseUrl)(
  'POST /api/v1/auth/session PostgreSQL integration',
  () => {
    let signingKey: TestSigningKey;

    beforeAll(async () => {
      signingKey = await generateTestSigningKey('pg-it-firebase-kid');
    });

    beforeEach(async () => {
      resetFirebaseJwksCache();
      await databaseModule.closePool();
      process.env.JWT_SECRET = TEST_JWT_SECRET;
      process.env.FIREBASE_PROJECT_ID = TEST_PROJECT_ID;
      delete process.env.LEGACY_OWNER_MOBILE;
      delete process.env.RATE_LIMIT_MAX_ATTEMPTS;
      delete process.env.RATE_LIMIT_WINDOW_MS;

      process.env.DATABASE_URL = withSearchPath(
        testDatabaseUrl!,
        INTEGRATION_SCHEMA,
      );
      await databaseModule.query(
        `DROP SCHEMA IF EXISTS ${INTEGRATION_SCHEMA} CASCADE`,
      );
      await databaseModule.query(`CREATE SCHEMA ${INTEGRATION_SCHEMA}`);
    });

    afterEach(() => {
      resetFirebaseJwksCache();
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      if (testDatabaseUrl) {
        await databaseModule.closePool();
        process.env.DATABASE_URL = withSearchPath(
          testDatabaseUrl,
          INTEGRATION_SCHEMA,
        );
        await databaseModule.query(
          `DROP SCHEMA IF EXISTS ${INTEGRATION_SCHEMA} CASCADE`,
        );
      }
      await databaseModule.closePool();
      restoreEnv();
    });

    const signLiveToken = (mobileNumber: string, firebaseUid: string) => {
      const nowSeconds = Math.floor(Date.now() / 1_000);
      return signRs256Jwt(
        signingKey.privateKey,
        { alg: 'RS256', typ: 'JWT', kid: signingKey.kid },
        {
          iss: TEST_ISSUER,
          aud: TEST_PROJECT_ID,
          sub: firebaseUid,
          iat: nowSeconds - 10,
          exp: nowSeconds + 3_600,
          phone_number: mobileNumber,
        },
      );
    };

    it('creates a new PostgreSQL user on first +91 sign-in and reuses the same user row on returning sign-ins', async () => {
      await migrate();

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        createJwksResponse([signingKey.publicJwk]),
      );

      const app = createApp();

      const firstToken = await signLiveToken('+919876543210', 'fb-uid-1');
      const firstRes = await request(app)
        .post('/api/v1/auth/session')
        .send({ idToken: firstToken });

      expect(firstRes.status).toBe(200);
      const createdUserId: string = firstRes.body.user.id;
      expect(firstRes.body.user.mobileNumber).toBe('+919876543210');
      expect(verifyToken(firstRes.body.token).sub).toBe(createdUserId);

      const secondToken = await signLiveToken('+919876543210', 'fb-uid-1');
      const secondRes = await request(app)
        .post('/api/v1/auth/session')
        .send({ idToken: secondToken });

      expect(secondRes.status).toBe(200);
      expect(secondRes.body.user).toEqual({
        id: createdUserId,
        mobileNumber: '+919876543210',
      });

      const usersInDb = await databaseModule.query<{
        id: string;
        mobile_number: string;
        firebase_uid: string | null;
      }>('SELECT id, mobile_number, firebase_uid FROM users');

      expect(usersInDb.rows).toEqual([
        {
          id: createdUserId,
          mobile_number: '+919876543210',
          firebase_uid: 'fb-uid-1',
        },
      ]);
    });

    it('links firebase_uid and preserves user.id for a migrated LEGACY_OWNER_MOBILE account owning PIN-era inventory', async () => {
      const migration001Sql = await readFile(
        path.resolve(process.cwd(), 'migrations/001_initial.sql'),
        'utf8',
      );
      await databaseModule.query(migration001Sql);
      await databaseModule.query(
        "INSERT INTO schema_migrations (version) VALUES ('001_initial')",
      );

      const locResult = await databaseModule.query<{ id: string }>(
        "INSERT INTO storage_locations (name) VALUES ('Pantry') RETURNING id",
      );
      const locationId = locResult.rows[0]!.id;

      process.env.LEGACY_OWNER_MOBILE = '+919876543210';
      await migrate();
      delete process.env.LEGACY_OWNER_MOBILE;

      const preLoginUser = await databaseModule.query<{
        id: string;
        firebase_uid: string | null;
      }>(
        "SELECT id, firebase_uid FROM users WHERE mobile_number = '+919876543210'",
      );
      expect(preLoginUser.rows).toHaveLength(1);
      const migratedOwnerId = preLoginUser.rows[0]!.id;
      expect(preLoginUser.rows[0]!.firebase_uid).toBeNull();

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        createJwksResponse([signingKey.publicJwk]),
      );

      const idToken = await signLiveToken(
        '+919876543210',
        'firebase-uid-migrated-owner',
      );
      const sessionRes = await request(createApp())
        .post('/api/v1/auth/session')
        .send({ idToken });

      expect(sessionRes.status).toBe(200);
      expect(sessionRes.body.user).toEqual({
        id: migratedOwnerId,
        mobileNumber: '+919876543210',
      });
      expect(verifyToken(sessionRes.body.token).sub).toBe(migratedOwnerId);

      const postLoginUser = await databaseModule.query<{
        id: string;
        firebase_uid: string | null;
      }>('SELECT id, firebase_uid FROM users');
      expect(postLoginUser.rows).toEqual([
        {
          id: migratedOwnerId,
          firebase_uid: 'firebase-uid-migrated-owner',
        },
      ]);

      const ownedLocation = await databaseModule.query<{
        id: string;
        user_id: string;
      }>('SELECT id, user_id FROM storage_locations WHERE id = $1', [
        locationId,
      ]);
      expect(ownedLocation.rows).toEqual([
        { id: locationId, user_id: migratedOwnerId },
      ]);
    });

    it('enforces PostgreSQL auth_rate_limits on POST /api/v1/auth/session and returns 429 when exceeded', async () => {
      await migrate();
      process.env.RATE_LIMIT_MAX_ATTEMPTS = '2';
      process.env.RATE_LIMIT_WINDOW_MS = '900000';

      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        createJwksResponse([signingKey.publicJwk]),
      );

      const app = createApp();
      const idToken = await signLiveToken('+919876543210', 'fb-uid-rl');

      const r1 = await request(app)
        .post('/api/v1/auth/session')
        .send({ idToken });
      const r2 = await request(app)
        .post('/api/v1/auth/session')
        .send({ idToken });
      const r3 = await request(app)
        .post('/api/v1/auth/session')
        .send({ idToken });

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(r3.body.error.code).toBe('RATE_LIMITED');
    });
  },
);
