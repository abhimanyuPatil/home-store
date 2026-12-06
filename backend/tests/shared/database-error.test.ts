import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { mapDatabaseError } from '../../src/shared/database-error.js';
import {
  AppError,
  errorHandler,
  serviceUnavailable,
  supplyNameConflict,
} from '../../src/shared/errors.js';

describe('Phase 1 error helpers', () => {
  it('creates a 409 SUPPLY_NAME_CONFLICT error with the default message', () => {
    const error = supplyNameConflict();

    expect(error).toBeInstanceOf(AppError);
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('SUPPLY_NAME_CONFLICT');
    expect(error.message).toBe('A supply with this name already exists.');
    expect(error.details).toEqual({});
  });

  it('creates a 503 SERVICE_UNAVAILABLE error and serializes via errorHandler', async () => {
    const app = express();
    app.get('/jwks-outage', (_req, _res, next) => {
      next(
        serviceUnavailable(
          'Authentication verification keys are temporarily unavailable.',
        ),
      );
    });
    app.use(errorHandler);

    const response = await request(app).get('/jwks-outage');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message:
          'Authentication verification keys are temporarily unavailable.',
        details: {},
      },
    });
  });
});

describe('mapDatabaseError', () => {
  it('maps per-user case-insensitive supply name unique violations to 409 SUPPLY_NAME_CONFLICT', () => {
    const mapped = mapDatabaseError({
      code: '23505',
      constraint: 'supplies_user_id_name_lower_key',
    });

    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped?.statusCode).toBe(409);
    expect(mapped?.code).toBe('SUPPLY_NAME_CONFLICT');
    expect(mapped?.message).toBe('A supply with this name already exists.');
  });

  it('maps non-supply unique constraint violations to 409 CONFLICT', () => {
    const mapped = mapDatabaseError({
      code: '23505',
      constraint: 'supply_assignments_supply_id_role_key',
    });

    expect(mapped?.statusCode).toBe(409);
    expect(mapped?.code).toBe('CONFLICT');
    expect(mapped?.message).toBe(
      'The requested resource conflicts with existing data.',
    );
  });

  it('maps composite tenant foreign key violations (23503) to 400 BAD_REQUEST', () => {
    const mapped = mapDatabaseError({
      code: '23503',
      constraint: 'supply_assignments_subsection_id_location_id_user_id_fkey',
    });

    expect(mapped?.statusCode).toBe(400);
    expect(mapped?.code).toBe('BAD_REQUEST');
  });

  it('maps check constraint violations (23514) to 400 BAD_REQUEST', () => {
    const mapped = mapDatabaseError({
      code: '23514',
      constraint: 'users_mobile_number_check',
    });

    expect(mapped?.statusCode).toBe(400);
    expect(mapped?.code).toBe('BAD_REQUEST');
  });

  it('returns undefined for unrelated or non-object errors', () => {
    expect(mapDatabaseError(new Error('network timeout'))).toBeUndefined();
    expect(mapDatabaseError(null)).toBeUndefined();
    expect(mapDatabaseError(undefined)).toBeUndefined();
  });
});
