import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PhoneOtpError,
  __setFirebasePhoneAuthGateway,
  discardPendingPhoneOtpChallenge,
  mapFirebaseAuthError,
  sendPhoneOtp,
  verifyPhoneOtp,
  type FirebasePhoneAuthGateway,
  type PhoneOtpConfirmationHandle,
} from '../src/auth/firebasePhoneAuth';

type FakeConfirmation = {
  confirm: ReturnType<typeof vi.fn>;
};

function createGateway(overrides?: {
  confirm?: ReturnType<typeof vi.fn>;
  signInWithPhoneNumber?: ReturnType<typeof vi.fn>;
  signOut?: ReturnType<typeof vi.fn>;
  createRecaptchaVerifier?: ReturnType<typeof vi.fn>;
}): {
  gateway: FirebasePhoneAuthGateway;
  signOut: ReturnType<typeof vi.fn>;
  signInWithPhoneNumber: ReturnType<typeof vi.fn>;
  createConfirmation: () => FakeConfirmation;
} {
  const confirm =
    overrides?.confirm ??
    vi.fn().mockResolvedValue({
      user: {
        getIdToken: vi.fn().mockResolvedValue('firebase-id-token'),
      },
    });

  const createConfirmation = (): FakeConfirmation => ({ confirm });

  const signInWithPhoneNumber =
    overrides?.signInWithPhoneNumber ??
    vi.fn().mockImplementation(async () => createConfirmation());

  const signOut = overrides?.signOut ?? vi.fn().mockResolvedValue(undefined);

  const createRecaptchaVerifier =
    overrides?.createRecaptchaVerifier ??
    vi.fn().mockReturnValue({
      clear: vi.fn(),
    });

  const gateway: FirebasePhoneAuthGateway = {
    getAuth: () => ({}) as never,
    createRecaptchaVerifier: createRecaptchaVerifier as never,
    signInWithPhoneNumber: signInWithPhoneNumber as never,
    signOut: signOut as never,
  };

  return { gateway, signOut, signInWithPhoneNumber, createConfirmation };
}

describe('mapFirebaseAuthError', () => {
  it('maps invalid/expired verification codes without exposing provider details', () => {
    const mapped = mapFirebaseAuthError({
      code: 'auth/invalid-verification-code',
      message: 'Firebase internal detail',
    });

    expect(mapped).toBeInstanceOf(PhoneOtpError);
    expect(mapped.category).toBe('invalid_or_expired_otp');
    expect(mapped.message).not.toMatch(/Firebase|registered|account/i);
  });

  it('maps rate-limit and quota errors', () => {
    expect(
      mapFirebaseAuthError({ code: 'auth/too-many-requests' }).category,
    ).toBe('rate_limited');
    expect(mapFirebaseAuthError({ code: 'auth/quota-exceeded' }).category).toBe(
      'rate_limited',
    );
  });

  it('maps all other failures to delivery_failed', () => {
    expect(
      mapFirebaseAuthError({ code: 'auth/network-request-failed' }).category,
    ).toBe('delivery_failed');
    expect(mapFirebaseAuthError(new Error('boom')).category).toBe(
      'delivery_failed',
    );
  });
});

describe('firebase phone auth adapter', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    __setFirebasePhoneAuthGateway(null);
    localStorage.clear();
    sessionStorage.clear();
  });

  it('returns an idToken and immediately signs out Firebase after verify', async () => {
    const getIdToken = vi.fn().mockResolvedValue('firebase-id-token');
    const confirm = vi.fn().mockResolvedValue({
      user: { getIdToken },
    });
    const { gateway, signOut } = createGateway({ confirm });
    __setFirebasePhoneAuthGateway(gateway);

    const handle = await sendPhoneOtp('+919876543210');
    const idToken = await verifyPhoneOtp(handle, '123456');

    expect(idToken).toBe('firebase-id-token');
    expect(confirm).toHaveBeenCalledWith('123456');
    expect(getIdToken).toHaveBeenCalledOnce();
    expect(signOut).toHaveBeenCalledOnce();
    expect(localStorage.getItem('123456')).toBeNull();
    expect(sessionStorage.getItem('123456')).toBeNull();
    expect(Object.keys(localStorage).some((key) => key.includes('otp'))).toBe(
      false,
    );
    expect(Object.keys(sessionStorage).some((key) => key.includes('otp'))).toBe(
      false,
    );
  });

  it('supersedes prior confirmation handles on resend', async () => {
    const firstConfirm = vi.fn().mockResolvedValue({
      user: { getIdToken: vi.fn().mockResolvedValue('stale-token') },
    });
    const secondConfirm = vi.fn().mockResolvedValue({
      user: { getIdToken: vi.fn().mockResolvedValue('fresh-token') },
    });

    let callCount = 0;
    const signInWithPhoneNumber = vi.fn().mockImplementation(async () => {
      callCount += 1;
      return {
        confirm: callCount === 1 ? firstConfirm : secondConfirm,
      };
    });

    const { gateway, signOut } = createGateway({ signInWithPhoneNumber });
    __setFirebasePhoneAuthGateway(gateway);

    const firstHandle = await sendPhoneOtp('+919876543210');
    const secondHandle = await sendPhoneOtp('+919876543210');

    expect(secondHandle.id).not.toBe(firstHandle.id);

    await expect(verifyPhoneOtp(firstHandle, '111111')).rejects.toMatchObject({
      category: 'invalid_or_expired_otp',
    });
    expect(firstConfirm).not.toHaveBeenCalled();

    const idToken = await verifyPhoneOtp(secondHandle, '222222');
    expect(idToken).toBe('fresh-token');
    expect(secondConfirm).toHaveBeenCalledWith('222222');
    expect(signOut).toHaveBeenCalledOnce();
  });

  it('rejects verification after the pending challenge is discarded', async () => {
    const { gateway } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);

    const handle: PhoneOtpConfirmationHandle =
      await sendPhoneOtp('+916123456789');
    discardPendingPhoneOtpChallenge();

    await expect(verifyPhoneOtp(handle, '654321')).rejects.toBeInstanceOf(
      PhoneOtpError,
    );
    await expect(verifyPhoneOtp(handle, '654321')).rejects.toMatchObject({
      category: 'invalid_or_expired_otp',
    });
  });

  it('maps send failures to non-enumerating delivery_failed errors', async () => {
    const signInWithPhoneNumber = vi.fn().mockRejectedValue({
      code: 'auth/invalid-phone-number',
      message: 'The format of the phone number provided is incorrect.',
    });
    const { gateway } = createGateway({ signInWithPhoneNumber });
    __setFirebasePhoneAuthGateway(gateway);

    await expect(sendPhoneOtp('+919876543210')).rejects.toMatchObject({
      category: 'delivery_failed',
    });
  });

  it('maps verify failures to invalid_or_expired_otp', async () => {
    const confirm = vi.fn().mockRejectedValue({
      code: 'auth/code-expired',
      message: 'The SMS code has expired.',
    });
    const { gateway, signOut } = createGateway({ confirm });
    __setFirebasePhoneAuthGateway(gateway);

    const handle = await sendPhoneOtp('+919876543210');

    await expect(verifyPhoneOtp(handle, '999999')).rejects.toMatchObject({
      category: 'invalid_or_expired_otp',
    });
    expect(signOut).not.toHaveBeenCalled();
  });
});
