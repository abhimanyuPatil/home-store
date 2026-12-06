import { zodResolver } from '@hookform/resolvers/zod';
import { PackageOpen, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { ApiError } from '../api';
import { useAuth } from '../auth';
import {
  PhoneOtpError,
  discardPendingPhoneOtpChallenge,
  sendPhoneOtp,
  verifyPhoneOtp,
  type PhoneOtpConfirmationHandle,
} from '../auth/firebasePhoneAuth';
import {
  INDIAN_MOBILE_VALIDATION_MESSAGE,
  normalizeIndianMobile,
  otpCodeSchema,
  toE164IndianMobile,
} from '../auth/validation';
import { FieldError } from '../components/FieldError';

const RESEND_COOLDOWN_MS = 60_000;
const OTP_EXPIRY_MS = 5 * 60_000;

const RATE_LIMITED_MESSAGE =
  'Too many attempts. Please wait a moment and try again.';
const SERVICE_UNAVAILABLE_MESSAGE =
  'Authentication is temporarily unavailable. Please try again shortly.';
const DELIVERY_FAILED_MESSAGE =
  'We could not send a verification code right now. Please try again shortly.';
const INVALID_OR_EXPIRED_OTP_MESSAGE =
  'That code is invalid or has expired. Please try again or request a new code.';

const mobileStepSchema = z.object({
  mobileNumber: z.string().superRefine((value, context) => {
    const result = normalizeIndianMobile(value);
    if (!result.success) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.error || INDIAN_MOBILE_VALIDATION_MESSAGE,
      });
    }
  }),
});

const otpStepSchema = z.object({
  otpCode: otpCodeSchema,
});

type MobileStepValues = z.infer<typeof mobileStepSchema>;
type OtpStepValues = z.infer<typeof otpStepSchema>;

const mapAuthError = (error: unknown): string => {
  if (error instanceof PhoneOtpError) {
    return error.message;
  }

  if (error instanceof ApiError) {
    if (error.status === 429) return RATE_LIMITED_MESSAGE;
    if (error.status === 503) return SERVICE_UNAVAILABLE_MESSAGE;
    if (error.status === 401) return INVALID_OR_EXPIRED_OTP_MESSAGE;
  }

  if (error instanceof TypeError) {
    return SERVICE_UNAVAILABLE_MESSAGE;
  }

  return DELIVERY_FAILED_MESSAGE;
};

export const AuthPage = () => {
  const { completeSignIn, sessionExpiredNotice, clearSessionExpiredNotice } =
    useAuth();
  const [step, setStep] = useState<'mobile' | 'otp'>('mobile');
  const [mobileDigits, setMobileDigits] = useState('');
  const [confirmationHandle, setConfirmationHandle] =
    useState<PhoneOtpConfirmationHandle | null>(null);
  const [otpSentAt, setOtpSentAt] = useState<number | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState<number | null>(
    null,
  );
  const [resendSecondsLeft, setResendSecondsLeft] = useState(0);
  const [bannerError, setBannerError] = useState('');
  const [sendingOtp, setSendingOtp] = useState(false);
  const [verifyingOtp, setVerifyingOtp] = useState(false);

  const mobileForm = useForm<MobileStepValues>({
    resolver: zodResolver(mobileStepSchema),
    defaultValues: { mobileNumber: '' },
  });

  const otpForm = useForm<OtpStepValues>({
    resolver: zodResolver(otpStepSchema),
    defaultValues: { otpCode: '' },
  });

  useEffect(() => {
    if (step !== 'otp' || !resendAvailableAt) {
      setResendSecondsLeft(0);
      return;
    }

    const tick = () => {
      const remainingMs = Math.max(0, resendAvailableAt - Date.now());
      setResendSecondsLeft(Math.ceil(remainingMs / 1000));
    };

    tick();
    const intervalId = window.setInterval(tick, 250);
    return () => window.clearInterval(intervalId);
  }, [resendAvailableAt, step]);

  const startOtpChallenge = async (digits: string) => {
    const handle = await sendPhoneOtp(toE164IndianMobile(digits));
    const sentAt = Date.now();
    setConfirmationHandle(handle);
    setMobileDigits(digits);
    setOtpSentAt(sentAt);
    setResendAvailableAt(sentAt + RESEND_COOLDOWN_MS);
    setBannerError('');
    otpForm.reset({ otpCode: '' });
    setStep('otp');
  };

  const onMobileSubmit = mobileForm.handleSubmit(async ({ mobileNumber }) => {
    const normalized = normalizeIndianMobile(mobileNumber);
    if (!normalized.success) {
      mobileForm.setError('mobileNumber', { message: normalized.error });
      return;
    }

    setSendingOtp(true);
    setBannerError('');
    try {
      await startOtpChallenge(normalized.digits);
    } catch (error) {
      setBannerError(mapAuthError(error));
    } finally {
      setSendingOtp(false);
    }
  });

  const onOtpSubmit = otpForm.handleSubmit(async ({ otpCode }) => {
    setBannerError('');

    if (
      !confirmationHandle ||
      !otpSentAt ||
      Date.now() - otpSentAt > OTP_EXPIRY_MS
    ) {
      setBannerError(INVALID_OR_EXPIRED_OTP_MESSAGE);
      return;
    }

    setVerifyingOtp(true);
    try {
      const idToken = await verifyPhoneOtp(confirmationHandle, otpCode);
      await completeSignIn(idToken);
      otpForm.reset({ otpCode: '' });
      setConfirmationHandle(null);
      setOtpSentAt(null);
      setResendAvailableAt(null);
      discardPendingPhoneOtpChallenge();
    } catch (error) {
      setBannerError(mapAuthError(error));
    } finally {
      setVerifyingOtp(false);
    }
  });

  const onResendCode = async () => {
    if (
      sendingOtp ||
      !mobileDigits ||
      (resendAvailableAt !== null && Date.now() < resendAvailableAt)
    ) {
      return;
    }

    setSendingOtp(true);
    setBannerError('');
    try {
      await startOtpChallenge(mobileDigits);
    } catch (error) {
      setBannerError(mapAuthError(error));
    } finally {
      setSendingOtp(false);
    }
  };

  const onChangeMobileNumber = () => {
    discardPendingPhoneOtpChallenge();
    setConfirmationHandle(null);
    setOtpSentAt(null);
    setResendAvailableAt(null);
    setBannerError('');
    otpForm.reset({ otpCode: '' });
    mobileForm.reset({ mobileNumber: mobileDigits });
    setStep('mobile');
  };

  const e164Display = mobileDigits ? toE164IndianMobile(mobileDigits) : '';
  const resendDisabled =
    sendingOtp || verifyingOtp || resendSecondsLeft > 0 || !mobileDigits;

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas p-5">
      <section className="card w-full max-w-md p-8 sm:p-10">
        <div className="flex items-center gap-3">
          <div className="rounded-xl bg-accent p-3 text-ink">
            <PackageOpen size={26} />
          </div>
          <div>
            <p className="text-xl font-semibold text-ink">Home Store</p>
            <p className="text-sm text-slate">Your household inventory</p>
          </div>
        </div>

        {sessionExpiredNotice && (
          <p
            className="mt-6 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
            role="status"
          >
            {sessionExpiredNotice}
          </p>
        )}

        {step === 'mobile' ? (
          <>
            <div className="mt-10">
              <h1 className="text-3xl font-semibold tracking-tight text-ink">
                Sign in
              </h1>
              <p className="mt-2 text-sm leading-6 text-slate">
                Enter your Indian mobile number to receive a one-time
                verification code.
              </p>
            </div>
            <form
              className="mt-7 space-y-5"
              onSubmit={(event) => {
                clearSessionExpiredNotice();
                void onMobileSubmit(event);
              }}
              noValidate
            >
              <div>
                <label className="label" htmlFor="mobileNumber">
                  Mobile number
                </label>
                <div className="mt-1 flex overflow-hidden rounded-lg border border-line bg-white focus-within:border-ink focus-within:ring-2 focus-within:ring-accent/60">
                  <span
                    className="flex items-center border-r border-line bg-canvas px-3 text-sm font-semibold text-slate"
                    aria-hidden="true"
                  >
                    +91
                  </span>
                  <input
                    id="mobileNumber"
                    className="w-full border-0 bg-transparent px-3 py-2.5 text-ink outline-none placeholder:text-slate/60"
                    type="tel"
                    inputMode="numeric"
                    autoComplete="tel-national"
                    placeholder="9876543210"
                    maxLength={12}
                    autoFocus
                    {...mobileForm.register('mobileNumber')}
                  />
                </div>
                <FieldError
                  message={mobileForm.formState.errors.mobileNumber?.message}
                />
              </div>
              {bannerError && (
                <p
                  className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700"
                  role="alert"
                >
                  {bannerError}
                </p>
              )}
              <button
                className="button-primary w-full"
                type="submit"
                disabled={sendingOtp}
              >
                {sendingOtp ? (
                  'Sending code…'
                ) : (
                  <>
                    <Smartphone size={17} /> Send verification code
                  </>
                )}
              </button>
            </form>
          </>
        ) : (
          <>
            <div className="mt-10">
              <h1 className="text-3xl font-semibold tracking-tight text-ink">
                Enter verification code
              </h1>
              <p className="mt-2 text-sm leading-6 text-slate">
                We sent a 6-digit code to{' '}
                <span className="font-semibold text-ink">{e164Display}</span>.
              </p>
            </div>
            <form className="mt-7 space-y-5" onSubmit={onOtpSubmit} noValidate>
              <div>
                <label className="label" htmlFor="otpCode">
                  Verification code
                </label>
                <input
                  id="otpCode"
                  className="field"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  maxLength={6}
                  autoFocus
                  {...otpForm.register('otpCode')}
                />
                <FieldError
                  message={otpForm.formState.errors.otpCode?.message}
                />
              </div>
              {bannerError && (
                <p
                  className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700"
                  role="alert"
                >
                  {bannerError}
                </p>
              )}
              <button
                className="button-primary w-full"
                type="submit"
                disabled={verifyingOtp || sendingOtp}
              >
                {verifyingOtp ? 'Verifying…' : 'Verify and continue'}
              </button>
            </form>
            <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <button
                type="button"
                className="button-ghost justify-start px-0"
                onClick={onResendCode}
                disabled={resendDisabled}
              >
                {resendSecondsLeft > 0
                  ? `Resend code (${resendSecondsLeft}s)`
                  : 'Resend code'}
              </button>
              <button
                type="button"
                className="button-ghost justify-start px-0 sm:justify-end"
                onClick={onChangeMobileNumber}
                disabled={verifyingOtp || sendingOtp}
              >
                Change mobile number
              </button>
            </div>
          </>
        )}
        <div id="recaptcha-container" />
      </section>
    </main>
  );
};
