import { database, type Database } from '../persistence/database.js';
import {
  verifyFirebaseIdToken,
  type VerifiedFirebaseIdentity,
} from './firebase-verifier.js';
import { issueSessionToken, SESSION_LIFETIME_SECONDS } from './jwt.js';

export {
  DEFAULT_JWKS_TIMEOUT_MS,
  GOOGLE_SECURETOKEN_JWKS_URL,
  createFirebaseTokenVerifier,
  parseCacheControlMaxAgeMs,
  resetFirebaseJwksCache,
  verifyFirebaseIdToken,
  type FirebaseTokenVerifier,
  type FirebaseTokenVerifierOptions,
  type VerifiedFirebaseIdentity,
} from './firebase-verifier.js';

export {
  SESSION_LIFETIME_SECONDS,
  createToken,
  issueSessionToken,
  verifyToken,
  type IssuedSessionToken,
  type JwtPayload,
} from './jwt.js';

export { requireAuth } from './middleware.js';

export type AuthenticatedUser = {
  id: string;
  mobileNumber: string;
};

export type SessionExchangeResult = {
  token: string;
  expiresAt: string;
  user: AuthenticatedUser;
};

export type SessionExchangeDependencies = {
  db?: Pick<Database, 'transaction'>;
  verifyIdToken?: (idToken: string) => Promise<VerifiedFirebaseIdentity>;
  now?: () => number;
};

type UserRow = {
  id: string;
  mobile_number: string;
};

export const exchangeFirebaseSession = async (
  idToken: string,
  dependencies: SessionExchangeDependencies = {},
): Promise<SessionExchangeResult> => {
  const verifyIdToken = dependencies.verifyIdToken ?? verifyFirebaseIdToken;
  const db = dependencies.db ?? database;
  const getNowMs = dependencies.now ?? Date.now;

  const identity = await verifyIdToken(idToken);

  const userRow = await db.transaction(async (client) => {
    const result = await client.query<UserRow>(
      `INSERT INTO users (mobile_number, firebase_uid)
       VALUES ($1, $2)
       ON CONFLICT (mobile_number)
       DO UPDATE SET firebase_uid = EXCLUDED.firebase_uid, updated_at = NOW()
       RETURNING id, mobile_number`,
      [identity.mobileNumber, identity.firebaseUid],
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error('User upsert did not return an account identifier.');
    }
    return row;
  });

  const { token, expiresAt } = issueSessionToken(
    userRow.id,
    SESSION_LIFETIME_SECONDS,
    getNowMs(),
  );

  return {
    token,
    expiresAt,
    user: {
      id: userRow.id,
      mobileNumber: userRow.mobile_number,
    },
  };
};
