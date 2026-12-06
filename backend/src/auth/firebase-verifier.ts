import { webcrypto } from 'node:crypto';

import { serviceUnavailable, unauthorized } from '../shared/errors.js';

const { subtle } = webcrypto;

export const GOOGLE_SECURETOKEN_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export const DEFAULT_JWKS_TIMEOUT_MS = 3_000;
const DEFAULT_CLOCK_SKEW_SECONDS = 5;
const MAX_ID_TOKEN_LENGTH = 16_384;
const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const INDIAN_MOBILE_E164_PATTERN = /^\+91[6-9][0-9]{9}$/;

const INVALID_FIREBASE_TOKEN_MESSAGE =
  'Invalid or expired authentication token.';
const JWKS_UNAVAILABLE_MESSAGE =
  'Authentication verification keys are temporarily unavailable. Try again later.';

export type VerifiedFirebaseIdentity = {
  firebaseUid: string;
  mobileNumber: string;
};

export type FirebaseTokenVerifierOptions = {
  firebaseProjectId?: string;
  jwksUrl?: string;
  timeoutMs?: number;
  clockSkewSeconds?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

type JwtHeader = {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
};

type FirebaseJwtPayload = {
  iss?: unknown;
  aud?: unknown;
  sub?: unknown;
  iat?: unknown;
  exp?: unknown;
  phone_number?: unknown;
};

type RawJwk = {
  kty?: unknown;
  alg?: unknown;
  use?: unknown;
  kid?: unknown;
  n?: unknown;
  e?: unknown;
};

type CachedJwks = {
  keys: ReadonlyMap<string, webcrypto.CryptoKey>;
  expiresAtMs: number;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const decodeBase64UrlJson = <T>(segment: string): T => {
  if (!segment || !BASE64URL_SEGMENT_PATTERN.test(segment)) {
    throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
  }

  try {
    const decoded = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (!isPlainObject(parsed)) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'AppError') {
      throw error;
    }
    throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
  }
};

export const parseCacheControlMaxAgeMs = (
  cacheControlHeader: string | null,
): number => {
  if (!cacheControlHeader) return 0;

  let maxAgeSeconds: number | null = null;
  const directives = cacheControlHeader
    .split(',')
    .map((directive) => directive.trim().toLowerCase());

  for (const directive of directives) {
    if (directive === 'no-store' || directive === 'no-cache') {
      return 0;
    }
    if (directive.startsWith('max-age=')) {
      const rawValue = directive.slice('max-age='.length).replace(/^"|"$/g, '');
      if (/^\d+$/.test(rawValue)) {
        maxAgeSeconds = Number.parseInt(rawValue, 10);
      }
    }
  }

  return maxAgeSeconds !== null && maxAgeSeconds > 0
    ? maxAgeSeconds * 1_000
    : 0;
};

const importJwksPublicKeys = async (
  payload: unknown,
): Promise<ReadonlyMap<string, webcrypto.CryptoKey>> => {
  if (!isPlainObject(payload) || !Array.isArray(payload.keys)) {
    throw serviceUnavailable(JWKS_UNAVAILABLE_MESSAGE);
  }

  const importedKeys = new Map<string, webcrypto.CryptoKey>();

  for (const rawEntry of payload.keys as RawJwk[]) {
    if (!isPlainObject(rawEntry)) continue;

    const { kty, alg, use, kid, n, e } = rawEntry;
    if (
      kty !== 'RSA' ||
      (alg !== undefined && alg !== 'RS256') ||
      (use !== undefined && use !== 'sig') ||
      typeof kid !== 'string' ||
      kid.trim().length === 0 ||
      typeof n !== 'string' ||
      n.length === 0 ||
      typeof e !== 'string' ||
      e.length === 0
    ) {
      continue;
    }

    try {
      const cryptoKey = await subtle.importKey(
        'jwk',
        { kty: 'RSA', n, e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      importedKeys.set(kid, cryptoKey);
    } catch {
      continue;
    }
  }

  if (importedKeys.size === 0) {
    throw serviceUnavailable(JWKS_UNAVAILABLE_MESSAGE);
  }

  return importedKeys;
};

const fetchWithTimeout = async (
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ cacheControl: string | null; body: unknown }> => {
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  const requestPromise = (async () => {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw serviceUnavailable(JWKS_UNAVAILABLE_MESSAGE);
    }

    const body: unknown = await response.json();
    return {
      cacheControl: response.headers.get('cache-control'),
      body,
    };
  })();

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      controller.abort();
      reject(serviceUnavailable(JWKS_UNAVAILABLE_MESSAGE));
    }, timeoutMs);
  });

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } catch {
    requestPromise.catch(() => {});
    throw serviceUnavailable(JWKS_UNAVAILABLE_MESSAGE);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
};

export type FirebaseTokenVerifier = {
  verifyFirebaseIdToken: (idToken: string) => Promise<VerifiedFirebaseIdentity>;
  clearCache: () => void;
};

export const createFirebaseTokenVerifier = (
  options: FirebaseTokenVerifierOptions = {},
): FirebaseTokenVerifier => {
  const jwksUrl = options.jwksUrl ?? GOOGLE_SECURETOKEN_JWKS_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS;
  const clockSkewSeconds =
    options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const getNowMs = options.now ?? Date.now;

  let cachedJwks: CachedJwks | null = null;
  let inFlightJwksPromise: Promise<
    ReadonlyMap<string, webcrypto.CryptoKey>
  > | null = null;

  const resolveProjectId = (): string => {
    const projectId = (
      options.firebaseProjectId ??
      process.env.FIREBASE_PROJECT_ID ??
      ''
    ).trim();
    if (!projectId) {
      throw new Error('FIREBASE_PROJECT_ID is not configured.');
    }
    return projectId;
  };

  const getVerificationKeys = async (): Promise<
    ReadonlyMap<string, webcrypto.CryptoKey>
  > => {
    const nowMs = getNowMs();
    if (cachedJwks && nowMs < cachedJwks.expiresAtMs) {
      return cachedJwks.keys;
    }

    if (inFlightJwksPromise) {
      return inFlightJwksPromise;
    }

    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    inFlightJwksPromise = (async () => {
      const { cacheControl, body } = await fetchWithTimeout(
        fetchFn,
        jwksUrl,
        timeoutMs,
      );
      const keys = await importJwksPublicKeys(body);
      const maxAgeMs = parseCacheControlMaxAgeMs(cacheControl);
      const fetchedAtMs = getNowMs();

      cachedJwks =
        maxAgeMs > 0
          ? {
              keys,
              expiresAtMs: fetchedAtMs + maxAgeMs,
            }
          : null;

      return keys;
    })();

    try {
      return await inFlightJwksPromise;
    } finally {
      inFlightJwksPromise = null;
    }
  };

  const verifyFirebaseIdToken = async (
    idToken: string,
  ): Promise<VerifiedFirebaseIdentity> => {
    const firebaseProjectId = resolveProjectId();

    if (
      typeof idToken !== 'string' ||
      idToken.length === 0 ||
      idToken.length > MAX_ID_TOKEN_LENGTH
    ) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    const segments = idToken.split('.');
    if (segments.length !== 3) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    const [encodedHeader, encodedPayload, encodedSignature] = segments;
    if (
      !encodedHeader ||
      !encodedPayload ||
      !encodedSignature ||
      !BASE64URL_SEGMENT_PATTERN.test(encodedSignature)
    ) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    const header = decodeBase64UrlJson<JwtHeader>(encodedHeader);
    if (
      header.alg !== 'RS256' ||
      (header.typ !== undefined && header.typ !== 'JWT') ||
      typeof header.kid !== 'string' ||
      header.kid.trim().length === 0
    ) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    const payload = decodeBase64UrlJson<FirebaseJwtPayload>(encodedPayload);

    const verificationKeys = await getVerificationKeys();
    const publicKey = verificationKeys.get(header.kid);
    if (!publicKey) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    const signingInput = new TextEncoder().encode(
      `${encodedHeader}.${encodedPayload}`,
    );
    const signatureBytes = Buffer.from(encodedSignature, 'base64url');

    const signatureValid = await subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      signatureBytes,
      signingInput,
    );
    if (!signatureValid) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    const nowSeconds = Math.floor(getNowMs() / 1_000);
    const expectedIssuer = `https://securetoken.google.com/${firebaseProjectId}`;

    if (
      payload.iss !== expectedIssuer ||
      payload.aud !== firebaseProjectId ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= nowSeconds ||
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      payload.iat <= 0 ||
      payload.iat > nowSeconds + clockSkewSeconds ||
      payload.iat > payload.exp ||
      typeof payload.sub !== 'string' ||
      payload.sub.trim().length === 0 ||
      payload.sub.length > 128 ||
      typeof payload.phone_number !== 'string' ||
      !INDIAN_MOBILE_E164_PATTERN.test(payload.phone_number)
    ) {
      throw unauthorized(INVALID_FIREBASE_TOKEN_MESSAGE);
    }

    return {
      firebaseUid: payload.sub,
      mobileNumber: payload.phone_number,
    };
  };

  const clearCache = (): void => {
    cachedJwks = null;
    inFlightJwksPromise = null;
  };

  return {
    verifyFirebaseIdToken,
    clearCache,
  };
};

const defaultVerifier = createFirebaseTokenVerifier();

export const verifyFirebaseIdToken = (
  idToken: string,
): Promise<VerifiedFirebaseIdentity> =>
  defaultVerifier.verifyFirebaseIdToken(idToken);

export const resetFirebaseJwksCache = (): void => {
  defaultVerifier.clearCache();
};
