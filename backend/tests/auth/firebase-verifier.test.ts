import { webcrypto } from 'node:crypto';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_JWKS_TIMEOUT_MS,
  GOOGLE_SECURETOKEN_JWKS_URL,
  createFirebaseTokenVerifier,
  parseCacheControlMaxAgeMs,
  resetFirebaseJwksCache,
  verifyFirebaseIdToken,
} from '../../src/auth/index.js';
import { AppError } from '../../src/shared/errors.js';

const { subtle } = webcrypto;

const TEST_PROJECT_ID = 'home-store-test-proj';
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
  const encodedSignature = Buffer.from(signatureBuffer).toString('base64url');
  return `${encodedHeader}.${encodedPayload}.${encodedSignature}`;
};

const createJwksResponse = (
  keys: unknown[],
  cacheControl: string | null = 'public, max-age=3600, must-revalidate',
  status = 200,
): Response => {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (cacheControl !== null) {
    headers.set('Cache-Control', cacheControl);
  }
  return new Response(JSON.stringify({ keys }), { status, headers });
};

describe('Firebase ID Token RS256 JWKS Verifier', () => {
  let primaryKey: TestSigningKey;
  let rotatedKey: TestSigningKey;
  let untrustedKey: TestSigningKey;

  const originalFirebaseProjectId = process.env.FIREBASE_PROJECT_ID;

  beforeAll(async () => {
    [primaryKey, rotatedKey, untrustedKey] = await Promise.all([
      generateTestSigningKey('google-key-1'),
      generateTestSigningKey('google-key-2'),
      generateTestSigningKey('attacker-key'),
    ]);
  });

  afterEach(() => {
    resetFirebaseJwksCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();

    if (originalFirebaseProjectId === undefined) {
      delete process.env.FIREBASE_PROJECT_ID;
    } else {
      process.env.FIREBASE_PROJECT_ID = originalFirebaseProjectId;
    }
  });

  const validClaims = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    iss: TEST_ISSUER,
    aud: TEST_PROJECT_ID,
    sub: 'firebase-uid-12345',
    iat: BASE_TIME_SECONDS - 30,
    exp: BASE_TIME_SECONDS + 3_600,
    phone_number: '+919876543210',
    ...overrides,
  });

  it.each(['+916000000000', '+917123456789', '+918123456789', '+919876543210'])(
    'verifies a valid RS256 Firebase ID token for Indian number %s and returns firebaseUid and mobileNumber',
    async (mobileNumber) => {
      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        expect(input).toBe(GOOGLE_SECURETOKEN_JWKS_URL);
        return createJwksResponse([primaryKey.publicJwk]);
      });

      const verifier = createFirebaseTokenVerifier({
        firebaseProjectId: TEST_PROJECT_ID,
        fetchImpl: fetchMock,
        now: () => BASE_TIME_MS,
      });

      const token = await signRs256Jwt(
        primaryKey.privateKey,
        { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
        validClaims({
          sub: `uid-for-${mobileNumber.slice(-4)}`,
          phone_number: mobileNumber,
        }),
      );

      const identity = await verifier.verifyFirebaseIdToken(token);

      expect(identity).toEqual({
        firebaseUid: `uid-for-${mobileNumber.slice(-4)}`,
        mobileNumber,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('supports default singleton verifier reading FIREBASE_PROJECT_ID from process.env', async () => {
    process.env.FIREBASE_PROJECT_ID = TEST_PROJECT_ID;
    const nowSeconds = Math.floor(Date.now() / 1_000);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(createJwksResponse([primaryKey.publicJwk]));

    const token = await signRs256Jwt(
      primaryKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
      validClaims({
        iat: nowSeconds - 10,
        exp: nowSeconds + 600,
      }),
    );

    const identity = await verifyFirebaseIdToken(token);
    expect(identity).toEqual({
      firebaseUid: 'firebase-uid-12345',
      mobileNumber: '+919876543210',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('throws a configuration error when FIREBASE_PROJECT_ID is missing', async () => {
    delete process.env.FIREBASE_PROJECT_ID;
    const fetchMock = vi.fn<typeof fetch>();
    const verifier = createFirebaseTokenVerifier({ fetchImpl: fetchMock });

    await expect(verifier.verifyFirebaseIdToken('a.b.c')).rejects.toThrow(
      'FIREBASE_PROJECT_ID is not configured.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches verified JWKS keys in warm memory for Cache-Control max-age and refetches after expiry on key rotation', async () => {
    let currentNowMs = BASE_TIME_MS;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        createJwksResponse([primaryKey.publicJwk], 'public, max-age=120'),
      )
      .mockResolvedValueOnce(
        createJwksResponse([rotatedKey.publicJwk], 'public, max-age=120'),
      );

    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: fetchMock,
      now: () => currentNowMs,
    });

    const token1 = await signRs256Jwt(
      primaryKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
      validClaims({ sub: 'uid-1' }),
    );
    const token2 = await signRs256Jwt(
      primaryKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
      validClaims({ sub: 'uid-2', phone_number: '+919876543211' }),
    );

    await expect(verifier.verifyFirebaseIdToken(token1)).resolves.toEqual({
      firebaseUid: 'uid-1',
      mobileNumber: '+919876543210',
    });

    // Advance 119 seconds (still within 120s max-age) -> zero extra HTTP calls
    currentNowMs = BASE_TIME_MS + 119_000;
    await expect(verifier.verifyFirebaseIdToken(token2)).resolves.toEqual({
      firebaseUid: 'uid-2',
      mobileNumber: '+919876543211',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unknown kid during active cache fails with 401 without triggering extra HTTP fetch
    const unknownKidToken = await signRs256Jwt(
      rotatedKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: rotatedKey.kid },
      validClaims({
        iat: Math.floor(currentNowMs / 1_000) - 5,
        exp: Math.floor(currentNowMs / 1_000) + 600,
      }),
    );
    await expect(
      verifier.verifyFirebaseIdToken(unknownKidToken),
    ).rejects.toMatchObject({
      statusCode: 401,
      code: 'UNAUTHORIZED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past 120s max-age -> refetches rotated JWKS and accepts rotated kid
    currentNowMs = BASE_TIME_MS + 120_000;
    const rotatedValidToken = await signRs256Jwt(
      rotatedKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: rotatedKey.kid },
      validClaims({
        sub: 'uid-rotated',
        iat: Math.floor(currentNowMs / 1_000) - 5,
        exp: Math.floor(currentNowMs / 1_000) + 600,
      }),
    );

    await expect(
      verifier.verifyFirebaseIdToken(rotatedValidToken),
    ).resolves.toEqual({
      firebaseUid: 'uid-rotated',
      mobileNumber: '+919876543210',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent cold-cache JWKS fetches into a single HTTP request', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      await Promise.resolve();
      return createJwksResponse([primaryKey.publicJwk], 'public, max-age=300');
    });

    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: fetchMock,
      now: () => BASE_TIME_MS,
    });

    const tokenA = await signRs256Jwt(
      primaryKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
      validClaims({ sub: 'uid-a', phone_number: '+919876543210' }),
    );
    const tokenB = await signRs256Jwt(
      primaryKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
      validClaims({ sub: 'uid-b', phone_number: '+919876543211' }),
    );

    const [resA, resB] = await Promise.all([
      verifier.verifyFirebaseIdToken(tokenA),
      verifier.verifyFirebaseIdToken(tokenB),
    ]);

    expect(resA.firebaseUid).toBe('uid-a');
    expect(resB.firebaseUid).toBe('uid-b');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('parses Cache-Control headers accurately including no-store, no-cache, and max-age=0', () => {
    expect(
      parseCacheControlMaxAgeMs('public, max-age=21455, must-revalidate'),
    ).toBe(21_455_000);
    expect(parseCacheControlMaxAgeMs('max-age="60"')).toBe(60_000);
    expect(parseCacheControlMaxAgeMs('public, max-age=300, no-store')).toBe(0);
    expect(parseCacheControlMaxAgeMs('no-cache, max-age=300')).toBe(0);
    expect(parseCacheControlMaxAgeMs('public, max-age=0')).toBe(0);
    expect(parseCacheControlMaxAgeMs('public, s-maxage=300')).toBe(0);
    expect(parseCacheControlMaxAgeMs(null)).toBe(0);
  });

  it.each([
    {
      scenario: 'tampered payload after signing',
      buildToken: async () => {
        const valid = await signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ phone_number: '+14155552671' }),
        );
        const [h, , s] = valid.split('.');
        const tamperedPayload = base64UrlEncodeJson(
          validClaims({ phone_number: '+919876543210' }),
        );
        return `${h}.${tamperedPayload}.${s}`;
      },
    },
    {
      scenario: 'signed by untrusted RSA key claiming valid kid',
      buildToken: () =>
        signRs256Jwt(
          untrustedKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims(),
        ),
    },
    {
      scenario: 'wrong algorithm (HS256)',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'HS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims(),
        ),
    },
    {
      scenario: 'none algorithm',
      buildToken: async () =>
        `${base64UrlEncodeJson({ alg: 'none', kid: primaryKey.kid })}.${base64UrlEncodeJson(validClaims())}.sig`,
    },
    {
      scenario: 'missing kid header',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT' },
          validClaims(),
        ),
    },
    {
      scenario: 'expired token (exp === now)',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ exp: BASE_TIME_SECONDS }),
        ),
    },
    {
      scenario: 'expired token (exp in past)',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ exp: BASE_TIME_SECONDS - 60 }),
        ),
    },
    {
      scenario: 'future iat beyond clock skew',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ iat: BASE_TIME_SECONDS + 120 }),
        ),
    },
    {
      scenario: 'non-positive iat',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ iat: 0 }),
        ),
    },
    {
      scenario: 'wrong issuer',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ iss: 'https://securetoken.google.com/other-project' }),
        ),
    },
    {
      scenario: 'wrong audience',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ aud: 'other-project' }),
        ),
    },
    {
      scenario: 'missing sub claim',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ sub: undefined }),
        ),
    },
    {
      scenario: 'empty/whitespace sub claim',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ sub: '   ' }),
        ),
    },
    {
      scenario: 'missing phone_number claim',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ phone_number: undefined }),
        ),
    },
    {
      scenario: 'US +1 phone_number claim',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ phone_number: '+14155552671' }),
        ),
    },
    {
      scenario: 'invalid Indian starting digit (+915...)',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ phone_number: '+915876543210' }),
        ),
    },
    {
      scenario: 'local Indian mobile without +91 prefix',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ phone_number: '9876543210' }),
        ),
    },
    {
      scenario: 'wrong Indian mobile digit length (9 digits)',
      buildToken: () =>
        signRs256Jwt(
          primaryKey.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
          validClaims({ phone_number: '+91987654321' }),
        ),
    },
    {
      scenario: 'malformed non-JWT string',
      buildToken: async () => 'not-a-valid-jwt',
    },
  ])(
    'rejects $scenario with 401 UNAUTHORIZED and a generic non-leaking message',
    async ({ buildToken }) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(createJwksResponse([primaryKey.publicJwk]));

      const verifier = createFirebaseTokenVerifier({
        firebaseProjectId: TEST_PROJECT_ID,
        fetchImpl: fetchMock,
        now: () => BASE_TIME_MS,
      });

      const token = await buildToken();

      let caughtError: unknown;
      try {
        await verifier.verifyFirebaseIdToken(token);
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(AppError);
      const appError = caughtError as AppError;
      expect(appError.statusCode).toBe(401);
      expect(appError.code).toBe('UNAUTHORIZED');
      expect(appError.message).toBe('Invalid or expired authentication token.');
      expect(appError.details).toEqual({});
      expect(appError.message).not.toContain('+91');
      expect(appError.message).not.toContain('+1415');
      expect(appError.message).not.toContain(TEST_PROJECT_ID);
    },
  );

  it.each([
    {
      scenario: 'network connection failure',
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new TypeError('fetch failed');
      }),
    },
    {
      scenario: 'upstream HTTP 503 status',
      fetchImpl: vi.fn<typeof fetch>(async () =>
        createJwksResponse([], null, 503),
      ),
    },
    {
      scenario: 'empty or malformed JWKS payload',
      fetchImpl: vi.fn<typeof fetch>(async () => createJwksResponse([])),
    },
  ])(
    'throws 503 SERVICE_UNAVAILABLE on cold-cache JWKS $scenario',
    async ({ fetchImpl }) => {
      const verifier = createFirebaseTokenVerifier({
        firebaseProjectId: TEST_PROJECT_ID,
        fetchImpl,
        now: () => BASE_TIME_MS,
      });

      const token = await signRs256Jwt(
        primaryKey.privateKey,
        { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
        validClaims(),
      );

      await expect(verifier.verifyFirebaseIdToken(token)).rejects.toEqual(
        expect.objectContaining({
          statusCode: 503,
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Authentication verification keys are temporarily unavailable. Try again later.',
          details: {},
        }),
      );
    },
  );

  it('enforces a strict 3-second HTTP timeout on cold-cache JWKS stalls and aborts the upstream request', async () => {
    vi.useFakeTimers();

    const token = await signRs256Jwt(
      primaryKey.privateKey,
      { alg: 'RS256', typ: 'JWT', kid: primaryKey.kid },
      validClaims(),
    );

    let capturedSignal: AbortSignal | null | undefined;
    const stalledFetch = vi.fn<typeof fetch>((_input, init) => {
      capturedSignal = init?.signal;
      return new Promise<Response>(() => {
        // Simulates upstream stall exceeding 3 seconds
      });
    });

    const verifier = createFirebaseTokenVerifier({
      firebaseProjectId: TEST_PROJECT_ID,
      fetchImpl: stalledFetch,
      now: () => BASE_TIME_MS,
    });

    expect(DEFAULT_JWKS_TIMEOUT_MS).toBe(3_000);

    const verificationAssertion = expect(
      verifier.verifyFirebaseIdToken(token),
    ).rejects.toEqual(
      expect.objectContaining({
        statusCode: 503,
        code: 'SERVICE_UNAVAILABLE',
        message:
          'Authentication verification keys are temporarily unavailable. Try again later.',
      }),
    );

    await vi.advanceTimersByTimeAsync(2_999);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(capturedSignal?.aborted).toBe(true);

    await verificationAssertion;
  });
});
