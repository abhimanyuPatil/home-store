import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { validateProductionConfig } from '../../src/shared/config.js';

const ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'JWT_SECRET',
  'FIREBASE_PROJECT_ID',
  'ALLOWED_ORIGINS',
  'HOUSEHOLD_PIN',
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const originalEnv: Record<EnvKey, string | undefined> = {
  NODE_ENV: process.env.NODE_ENV,
  DATABASE_URL: process.env.DATABASE_URL,
  JWT_SECRET: process.env.JWT_SECRET,
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
  HOUSEHOLD_PIN: process.env.HOUSEHOLD_PIN,
};

const restoreEnv = (): void => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
};

const setValidProductionEnv = (): void => {
  process.env.NODE_ENV = 'production';
  process.env.DATABASE_URL =
    'postgresql://user:pass@ep-pooler.ap-south-1.aws.neon.tech/home_store';
  process.env.JWT_SECRET = 'production-jwt-secret-at-least-32-chars';
  process.env.FIREBASE_PROJECT_ID = 'home-store-prod';
  process.env.ALLOWED_ORIGINS = 'https://homestore.example.com';
  delete process.env.HOUSEHOLD_PIN;
};

describe('validateProductionConfig', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('skips validation outside production even when production variables are unset', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.DATABASE_URL;
    delete process.env.JWT_SECRET;
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.ALLOWED_ORIGINS;
    delete process.env.HOUSEHOLD_PIN;

    expect(() => validateProductionConfig()).not.toThrow();
  });

  it('accepts valid Phase 1 production configuration without HOUSEHOLD_PIN', () => {
    setValidProductionEnv();

    expect(() => validateProductionConfig()).not.toThrow();
  });

  it.each([
    'DATABASE_URL',
    'JWT_SECRET',
    'FIREBASE_PROJECT_ID',
    'ALLOWED_ORIGINS',
  ] as const)(
    'throws when %s is missing or blank in production',
    (missingKey) => {
      setValidProductionEnv();
      delete process.env[missingKey];

      expect(() => validateProductionConfig()).toThrow(
        new RegExp(`Missing required production configuration:.*${missingKey}`),
      );

      process.env[missingKey] = '   ';
      expect(() => validateProductionConfig()).toThrow(
        new RegExp(`Missing required production configuration:.*${missingKey}`),
      );
    },
  );

  it('throws when JWT_SECRET is shorter than 32 characters in production', () => {
    setValidProductionEnv();
    process.env.JWT_SECRET = 'too-short-jwt-secret';

    expect(() => validateProductionConfig()).toThrow(
      'JWT_SECRET must be at least 32 characters.',
    );
  });

  it('throws when ALLOWED_ORIGINS contains no non-empty origins in production', () => {
    setValidProductionEnv();
    process.env.ALLOWED_ORIGINS = ' , , ';

    expect(() => validateProductionConfig()).toThrow(
      'ALLOWED_ORIGINS must include at least one origin.',
    );
  });

  it('removes HOUSEHOLD_PIN and declares FIREBASE_PROJECT_ID in serverless.yml and .env.example', async () => {
    const [serverlessYml, envExample] = await Promise.all([
      readFile(path.resolve(process.cwd(), 'serverless.yml'), 'utf8'),
      readFile(path.resolve(process.cwd(), '.env.example'), 'utf8'),
    ]);

    expect(serverlessYml).not.toContain('HOUSEHOLD_PIN');
    expect(serverlessYml).toContain('DATABASE_URL');
    expect(serverlessYml).toContain('JWT_SECRET');
    expect(serverlessYml).toContain('FIREBASE_PROJECT_ID');
    expect(serverlessYml).toContain('ALLOWED_ORIGINS');

    expect(envExample).not.toContain('HOUSEHOLD_PIN');
    expect(envExample).toContain('DATABASE_URL=');
    expect(envExample).toContain('JWT_SECRET=');
    expect(envExample).toContain('FIREBASE_PROJECT_ID=');
    expect(envExample).toContain('ALLOWED_ORIGINS=');
  });
});
