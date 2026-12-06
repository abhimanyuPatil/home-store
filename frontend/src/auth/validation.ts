import { z } from 'zod';

const INDIAN_MOBILE_DIGITS_PATTERN = /^[6-9][0-9]{9}$/;
const OTP_CODE_PATTERN = /^[0-9]{6}$/;

export const INDIAN_MOBILE_VALIDATION_MESSAGE =
  'Enter a valid 10-digit Indian mobile number starting with 6–9.';

export const OTP_VALIDATION_MESSAGE = 'Enter the 6-digit verification code.';

/** Removes all whitespace from a mobile input string. */
export function stripMobileWhitespace(value: string): string {
  return value.replace(/\s+/g, '');
}

/**
 * Zod schema for the 10-digit Indian mobile number field.
 * Strips incidental whitespace, then validates `^[6-9][0-9]{9}$`.
 */
export const indianMobileNumberSchema = z
  .string()
  .transform(stripMobileWhitespace)
  .refine((digits) => INDIAN_MOBILE_DIGITS_PATTERN.test(digits), {
    message: INDIAN_MOBILE_VALIDATION_MESSAGE,
  });

/**
 * Zod schema for the 6-digit numeric OTP input (`^[0-9]{6}$`).
 */
export const otpCodeSchema = z
  .string()
  .regex(OTP_CODE_PATTERN, { message: OTP_VALIDATION_MESSAGE });

/** Formats validated 10-digit Indian mobile digits as E.164 (`+91XXXXXXXXXX`). */
export function toE164IndianMobile(digits: string): string {
  return `+91${digits}`;
}

export type NormalizeIndianMobileResult =
  | { success: true; digits: string; e164: string }
  | { success: false; error: string };

/**
 * Strips whitespace, validates as a 10-digit Indian mobile number, and
 * returns the E.164 form when valid.
 */
export function normalizeIndianMobile(
  mobileInput: string,
): NormalizeIndianMobileResult {
  const parsed = indianMobileNumberSchema.safeParse(mobileInput);

  if (!parsed.success) {
    return {
      success: false,
      error:
        parsed.error.issues[0]?.message ?? INDIAN_MOBILE_VALIDATION_MESSAGE,
    };
  }

  return {
    success: true,
    digits: parsed.data,
    e164: toE164IndianMobile(parsed.data),
  };
}
