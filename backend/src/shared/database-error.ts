import {
  AppError,
  badRequest,
  conflict,
  supplyNameConflict,
} from './errors.js';

type DatabaseError = { code?: string; constraint?: string };

const supplyNameUniqueConstraints = new Set([
  'supplies_user_id_name_lower_key',
  'supplies_name_key',
]);

export const mapDatabaseError = (error: unknown): AppError | undefined => {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const databaseError = error as DatabaseError;
  if (databaseError.code === '23505') {
    if (
      databaseError.constraint &&
      supplyNameUniqueConstraints.has(databaseError.constraint)
    ) {
      return supplyNameConflict('A supply with this name already exists.');
    }
    return conflict('The requested resource conflicts with existing data.');
  }
  if (databaseError.code === '23503') {
    return badRequest(
      'A referenced location or subsection does not exist or does not belong together.',
    );
  }
  if (databaseError.code === '23514') {
    return badRequest('A supplied value violates a product rule.');
  }
  return undefined;
};
