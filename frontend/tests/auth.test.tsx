import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from '../src/auth';
import {
  PhoneOtpError,
  __setFirebasePhoneAuthGateway,
  type FirebasePhoneAuthGateway,
} from '../src/auth/firebasePhoneAuth';
import { AuthPage } from '../src/pages/AuthPage';

const AuthStateProbe = () => {
  const auth = useAuth();
  return (
    <p data-testid="auth-state">
      {auth.isAuthenticated ? 'authenticated' : 'anonymous'}
    </p>
  );
};

const token = (expiry: number) => {
  const payload = btoa(JSON.stringify({ exp: expiry })).replace(/=/g, '');
  return `header.${payload}.signature`;
};

const validSessionToken = () => token(Date.now() / 1000 + 30 * 24 * 60 * 60);

type FakeConfirmation = {
  confirm: ReturnType<typeof vi.fn>;
};

function createGateway(overrides?: {
  confirm?: ReturnType<typeof vi.fn>;
  signInWithPhoneNumber?: ReturnType<typeof vi.fn>;
}): {
  gateway: FirebasePhoneAuthGateway;
  signInWithPhoneNumber: ReturnType<typeof vi.fn>;
  confirm: ReturnType<typeof vi.fn>;
} {
  const confirm =
    overrides?.confirm ??
    vi.fn().mockResolvedValue({
      user: {
        getIdToken: vi.fn().mockResolvedValue('firebase-id-token'),
      },
    });

  const signInWithPhoneNumber =
    overrides?.signInWithPhoneNumber ??
    vi.fn().mockResolvedValue({ confirm } satisfies FakeConfirmation);

  const gateway: FirebasePhoneAuthGateway = {
    getAuth: () => ({}) as never,
    createRecaptchaVerifier: vi.fn().mockReturnValue({ clear: vi.fn() }),
    signInWithPhoneNumber: signInWithPhoneNumber as never,
    signOut: vi.fn().mockResolvedValue(undefined),
  };

  return { gateway, signInWithPhoneNumber, confirm };
}

const renderAuthPage = () =>
  render(
    <AuthProvider>
      <AuthPage />
    </AuthProvider>,
  );

describe('mobile OTP auth flow', () => {
  beforeEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  afterEach(() => {
    __setFirebasePhoneAuthGateway(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows inline validation for invalid mobile numbers without sending OTP', async () => {
    const { gateway, signInWithPhoneNumber } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '12345');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /valid 10-digit Indian mobile number/i,
    );
    expect(screen.getByLabelText('Mobile number')).toHaveValue('12345');
    expect(signInWithPhoneNumber).not.toHaveBeenCalled();
  });

  it('transitions to OTP verification for a valid +91 number and starts resend cooldown', async () => {
    const { gateway, signInWithPhoneNumber } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );

    expect(
      await screen.findByRole('heading', { name: /enter verification code/i }),
    ).toBeInTheDocument();
    expect(screen.getByText('+919876543210')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /resend code \(\d+s\)/i }),
    ).toBeDisabled();
    expect(signInWithPhoneNumber).toHaveBeenCalledWith(
      expect.anything(),
      '+919876543210',
      expect.anything(),
    );
  });

  it('does not call session exchange when changing the mobile number', async () => {
    const { gateway } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );
    expect(
      await screen.findByRole('heading', { name: /enter verification code/i }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /change mobile number/i }),
    );

    expect(
      await screen.findByRole('heading', { name: /sign in/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Mobile number')).toHaveValue('9876543210');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('home-store-session-token')).toBeNull();
  });

  it('resends OTP only after the 60-second cooldown elapses', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { gateway, signInWithPhoneNumber } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    const user = userEvent.setup({
      advanceTimers: vi.advanceTimersByTime,
    });

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );
    expect(
      await screen.findByRole('heading', { name: /enter verification code/i }),
    ).toBeInTheDocument();
    expect(signInWithPhoneNumber).toHaveBeenCalledTimes(1);

    expect(
      screen.getByRole('button', { name: /resend code \(\d+s\)/i }),
    ).toBeDisabled();

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    const resendButton = await screen.findByRole('button', {
      name: /^resend code$/i,
    });
    expect(resendButton).toBeEnabled();

    await user.click(resendButton);

    await waitFor(() => {
      expect(signInWithPhoneNumber).toHaveBeenCalledTimes(2);
    });
  });

  it('exchanges a Firebase idToken for a Home Store JWT and never stores OTP or Firebase tokens', async () => {
    const { gateway } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    const sessionToken = validSessionToken();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          token: sessionToken,
          expiresAt: new Date(
            Date.now() + 30 * 24 * 60 * 60 * 1000,
          ).toISOString(),
          user: { id: 'user-1', mobileNumber: '+919876543210' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );
    await screen.findByLabelText('Verification code');
    await user.type(screen.getByLabelText('Verification code'), '123456');
    await user.click(
      screen.getByRole('button', { name: /verify and continue/i }),
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/auth/session'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ idToken: 'firebase-id-token' }),
        }),
      );
    });
    expect(localStorage.getItem('home-store-session-token')).toBe(sessionToken);
    expect(localStorage.getItem('home-store-session-user')).toBe(
      JSON.stringify({ id: 'user-1', mobileNumber: '+919876543210' }),
    );
    expect(localStorage.getItem('123456')).toBeNull();
    expect(localStorage.getItem('firebase-id-token')).toBeNull();
  });

  it('keeps OTP digits and shows a safe message for invalid codes', async () => {
    const confirm = vi.fn().mockRejectedValue({
      code: 'auth/invalid-verification-code',
    });
    const { gateway } = createGateway({ confirm });
    __setFirebasePhoneAuthGateway(gateway);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );
    await screen.findByLabelText('Verification code');
    await user.type(screen.getByLabelText('Verification code'), '000000');
    await user.click(
      screen.getByRole('button', { name: /verify and continue/i }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /invalid or has expired/i,
    );
    expect(screen.getByLabelText('Verification code')).toHaveValue('000000');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('home-store-session-token')).toBeNull();
  });

  it('shows a safe rate-limit message for 429 session exchange responses', async () => {
    const { gateway } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'RATE_LIMITED', message: 'internal detail' },
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );
    await screen.findByLabelText('Verification code');
    await user.type(screen.getByLabelText('Verification code'), '123456');
    await user.click(
      screen.getByRole('button', { name: /verify and continue/i }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /too many attempts/i,
    );
    expect(screen.getByLabelText('Verification code')).toHaveValue('123456');
    expect(localStorage.getItem('home-store-session-token')).toBeNull();
  });

  it('shows a safe unavailable message for 503 session exchange responses', async () => {
    const { gateway } = createGateway();
    __setFirebasePhoneAuthGateway(gateway);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'SERVICE_UNAVAILABLE', message: 'jwks down' },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );
    await screen.findByLabelText('Verification code');
    await user.type(screen.getByLabelText('Verification code'), '123456');
    await user.click(
      screen.getByRole('button', { name: /verify and continue/i }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /temporarily unavailable/i,
    );
    expect(screen.getByLabelText('Verification code')).toHaveValue('123456');
  });

  it('shows a safe delivery failure without clearing the mobile number', async () => {
    const signInWithPhoneNumber = vi
      .fn()
      .mockRejectedValue(new PhoneOtpError('delivery_failed'));
    const { gateway } = createGateway({ signInWithPhoneNumber });
    __setFirebasePhoneAuthGateway(gateway);
    const user = userEvent.setup();

    renderAuthPage();

    await user.type(screen.getByLabelText('Mobile number'), '9876543210');
    await user.click(
      screen.getByRole('button', { name: /send verification code/i }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /could not send a verification code/i,
    );
    expect(screen.getByLabelText('Mobile number')).toHaveValue('9876543210');
    expect(
      screen.getByRole('heading', { name: /sign in/i }),
    ).toBeInTheDocument();
  });

  it('does not restore an expired local session', () => {
    localStorage.setItem(
      'home-store-session-token',
      token(Date.now() / 1000 - 60),
    );

    renderAuthPage();

    expect(
      screen.getByRole('heading', { name: /sign in/i }),
    ).toBeInTheDocument();
    expect(localStorage.getItem('home-store-session-token')).toBeNull();
  });

  it('restores an unexpired 30-day JWT from localStorage', () => {
    const sessionToken = validSessionToken();
    localStorage.setItem('home-store-session-token', sessionToken);

    render(
      <AuthProvider>
        <AuthStateProbe />
      </AuthProvider>,
    );

    expect(screen.getByTestId('auth-state')).toHaveTextContent('authenticated');
    expect(localStorage.getItem('home-store-session-token')).toBe(sessionToken);
  });
});
