import { describe, expect, it } from 'vitest';

import {
  INDIAN_MOBILE_VALIDATION_MESSAGE,
  OTP_VALIDATION_MESSAGE,
  indianMobileNumberSchema,
  normalizeIndianMobile,
  otpCodeSchema,
  toE164IndianMobile,
} from '../src/auth/validation';

describe('indian mobile normalization', () => {
  it('normalizes valid numbers with or without spaces to E.164', () => {
    expect(normalizeIndianMobile('98765 43210')).toEqual({
      success: true,
      digits: '9876543210',
      e164: '+919876543210',
    });
    expect(normalizeIndianMobile(' 6123456789 ')).toEqual({
      success: true,
      digits: '6123456789',
      e164: '+916123456789',
    });
    expect(normalizeIndianMobile('7987654321')).toEqual({
      success: true,
      digits: '7987654321',
      e164: '+917987654321',
    });
  });

  it('formats validated digits as +91 E.164', () => {
    expect(toE164IndianMobile('9876543210')).toBe('+919876543210');
  });

  it('rejects empty, alphabetic, wrong-length, and leading 0–5 numbers', () => {
    const invalidInputs = [
      '',
      '   ',
      'abcdefghij',
      '98765',
      '98765432101',
      '0123456789',
      '5123456789',
      '98765abcd0',
    ];

    for (const input of invalidInputs) {
      const result = normalizeIndianMobile(input);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe(INDIAN_MOBILE_VALIDATION_MESSAGE);
      }
    }
  });

  it('exposes a Zod schema that strips whitespace before validating', () => {
    expect(indianMobileNumberSchema.safeParse('98765 43210').success).toBe(
      true,
    );
    expect(indianMobileNumberSchema.safeParse('5123456789').success).toBe(
      false,
    );
  });
});

describe('OTP schema validation', () => {
  it('accepts exactly 6 numeric digits', () => {
    expect(otpCodeSchema.safeParse('123456').success).toBe(true);
    expect(otpCodeSchema.safeParse('000000').success).toBe(true);
  });

  it('rejects OTP inputs that are not 6 numeric digits', () => {
    const invalidOtps = [
      '',
      '12345',
      '1234567',
      '12 456',
      'abcdef',
      '12345a',
      ' 123456 ',
    ];

    for (const otp of invalidOtps) {
      const result = otpCodeSchema.safeParse(otp);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message).toBe(OTP_VALIDATION_MESSAGE);
      }
    }
  });
});
