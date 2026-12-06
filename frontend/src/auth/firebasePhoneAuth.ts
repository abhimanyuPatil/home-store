import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  RecaptchaVerifier,
  signInWithPhoneNumber,
  signOut,
  type ApplicationVerifier,
  type Auth,
  type ConfirmationResult,
} from 'firebase/auth';

type InvisibleRecaptchaVerifier = ApplicationVerifier & {
  clear: () => void;
};

export type PhoneOtpErrorCategory =
  'invalid_or_expired_otp' | 'rate_limited' | 'delivery_failed';

const PHONE_OTP_ERROR_MESSAGES: Record<PhoneOtpErrorCategory, string> = {
  invalid_or_expired_otp:
    'That code is invalid or has expired. Please try again or request a new code.',
  rate_limited: 'Too many attempts. Please wait a moment and try again.',
  delivery_failed:
    'We could not send a verification code right now. Please try again shortly.',
};

export class PhoneOtpError extends Error {
  readonly category: PhoneOtpErrorCategory;

  constructor(category: PhoneOtpErrorCategory, message?: string) {
    super(message ?? PHONE_OTP_ERROR_MESSAGES[category]);
    this.name = 'PhoneOtpError';
    this.category = category;
  }
}

/** Opaque handle for a pending Firebase phone confirmation challenge. */
export type PhoneOtpConfirmationHandle = {
  readonly id: string;
};

type PendingChallenge = {
  handle: PhoneOtpConfirmationHandle;
  confirmation: ConfirmationResult;
};

type FirebasePhoneAuthConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
};

/** Injectable Firebase Auth operations for unit tests. */
export type FirebasePhoneAuthGateway = {
  getAuth: () => Auth;
  createRecaptchaVerifier: (
    auth: Auth,
    container: string | HTMLElement,
  ) => InvisibleRecaptchaVerifier;
  signInWithPhoneNumber: (
    auth: Auth,
    phoneNumber: string,
    verifier: InvisibleRecaptchaVerifier,
  ) => Promise<ConfirmationResult>;
  signOut: (auth: Auth) => Promise<void>;
};

const INVALID_OR_EXPIRED_CODES = new Set([
  'auth/invalid-verification-code',
  'auth/code-expired',
  'auth/session-expired',
  'auth/invalid-verification-id',
  'auth/missing-verification-code',
  'auth/missing-verification-id',
]);

const RATE_LIMITED_CODES = new Set([
  'auth/too-many-requests',
  'auth/quota-exceeded',
]);

let firebaseApp: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let recaptchaVerifier: InvisibleRecaptchaVerifier | null = null;
let pendingChallenge: PendingChallenge | null = null;
let handleCounter = 0;
let gatewayOverride: FirebasePhoneAuthGateway | null = null;

function readFirebaseConfig(): FirebasePhoneAuthConfig {
  const apiKey = import.meta.env.VITE_FIREBASE_API_KEY;
  const authDomain = import.meta.env.VITE_FIREBASE_AUTH_DOMAIN;
  const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID;

  if (!apiKey || !authDomain || !projectId) {
    throw new PhoneOtpError(
      'delivery_failed',
      'Firebase authentication is not configured.',
    );
  }

  return { apiKey, authDomain, projectId };
}

function createDefaultGateway(): FirebasePhoneAuthGateway {
  return {
    getAuth: () => {
      if (authInstance) {
        return authInstance;
      }

      const config = readFirebaseConfig();
      firebaseApp =
        getApps().length > 0
          ? getApps()[0]!
          : initializeApp({
              apiKey: config.apiKey,
              authDomain: config.authDomain,
              projectId: config.projectId,
            });
      authInstance = getAuth(firebaseApp);
      return authInstance;
    },
    createRecaptchaVerifier: (auth, container) =>
      new RecaptchaVerifier(auth, container, { size: 'invisible' }),
    signInWithPhoneNumber: (auth, phoneNumber, verifier) =>
      signInWithPhoneNumber(auth, phoneNumber, verifier),
    signOut: (auth) => signOut(auth),
  };
}

function getGateway(): FirebasePhoneAuthGateway {
  return gatewayOverride ?? createDefaultGateway();
}

function extractFirebaseErrorCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }

  return undefined;
}

/**
 * Maps Firebase Auth errors to safe, non-enumerating user-facing categories.
 * Never exposes provider internals or whether a number is registered.
 */
export function mapFirebaseAuthError(error: unknown): PhoneOtpError {
  if (error instanceof PhoneOtpError) {
    return error;
  }

  const code = extractFirebaseErrorCode(error);

  if (code && INVALID_OR_EXPIRED_CODES.has(code)) {
    return new PhoneOtpError('invalid_or_expired_otp');
  }

  if (code && RATE_LIMITED_CODES.has(code)) {
    return new PhoneOtpError('rate_limited');
  }

  return new PhoneOtpError('delivery_failed');
}

async function clearRecaptchaVerifier(): Promise<void> {
  if (recaptchaVerifier) {
    recaptchaVerifier.clear();
    recaptchaVerifier = null;
  }
}

function nextHandle(): PhoneOtpConfirmationHandle {
  handleCounter += 1;
  return { id: `phone-otp-${handleCounter}` };
}

/** Discards any pending confirmation challenge (e.g. on change-mobile). */
export function discardPendingPhoneOtpChallenge(): void {
  pendingChallenge = null;
}

/**
 * Clears the invisible reCAPTCHA verifier and any pending confirmation
 * challenge. Call when leaving the auth flow or changing mobile numbers.
 */
export async function resetPhoneAuthClient(): Promise<void> {
  discardPendingPhoneOtpChallenge();
  await clearRecaptchaVerifier();
}

/**
 * Sends a phone OTP via Firebase Phone Authentication using an invisible
 * reCAPTCHA verifier. Any prior pending confirmation handle is superseded.
 */
export async function sendPhoneOtp(
  e164MobileNumber: string,
  recaptchaContainer: string | HTMLElement = 'recaptcha-container',
): Promise<PhoneOtpConfirmationHandle> {
  const gateway = getGateway();
  const auth = gateway.getAuth();

  try {
    await clearRecaptchaVerifier();
    const verifier = gateway.createRecaptchaVerifier(auth, recaptchaContainer);
    recaptchaVerifier = verifier;
    const confirmation = await gateway.signInWithPhoneNumber(
      auth,
      e164MobileNumber,
      verifier,
    );
    const handle = nextHandle();
    // Supersede any prior pending confirmation by replacing it.
    pendingChallenge = { handle, confirmation };
    return handle;
  } catch (error) {
    await clearRecaptchaVerifier();
    throw mapFirebaseAuthError(error);
  }
}

/**
 * Verifies a 6-digit OTP against the given confirmation handle, returns the
 * Firebase ID token, then immediately signs out the ephemeral Firebase session.
 */
export async function verifyPhoneOtp(
  handle: PhoneOtpConfirmationHandle,
  otpCode: string,
): Promise<string> {
  if (!pendingChallenge || pendingChallenge.handle.id !== handle.id) {
    throw new PhoneOtpError('invalid_or_expired_otp');
  }

  const { confirmation } = pendingChallenge;
  const gateway = getGateway();
  const auth = gateway.getAuth();

  try {
    const credential = await confirmation.confirm(otpCode);
    const idToken = await credential.user.getIdToken();
    await gateway.signOut(auth);
    pendingChallenge = null;
    await clearRecaptchaVerifier();
    return idToken;
  } catch (error) {
    if (error instanceof PhoneOtpError) {
      throw error;
    }

    throw mapFirebaseAuthError(error);
  }
}

/**
 * Installs an injectable Firebase Auth gateway for unit tests.
 * Pass `null` to restore the production gateway.
 */
export function __setFirebasePhoneAuthGateway(
  gateway: FirebasePhoneAuthGateway | null,
): void {
  gatewayOverride = gateway;
  firebaseApp = null;
  authInstance = null;
  recaptchaVerifier = null;
  pendingChallenge = null;
  handleCounter = 0;
}
