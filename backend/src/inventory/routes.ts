import { Router, type Request } from 'express';

import {
  listBackupInventory,
  listSupplies,
  type InventoryServiceDependencies,
} from './index.js';
import { asyncRoute, badRequest, unauthorized } from '../shared/errors.js';
import { parseUuid } from '../shared/validation.js';

const AUTHENTICATED_USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const getAuthenticatedUserId = (request: Request): string => {
  if (!request.userId || !AUTHENTICATED_USER_ID_PATTERN.test(request.userId)) {
    throw unauthorized();
  }
  return request.userId;
};

const parseSearchQuery = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw badRequest('search must be a string.');
  }
  return value.length > 0 ? value : undefined;
};

const parseOptionalUuidQuery = (
  value: unknown,
  field: string,
): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  return parseUuid(value, field);
};

const parseOutOfStockQuery = (value: unknown): boolean => {
  if (value === undefined) {
    return false;
  }
  if (value === 'true') {
    return true;
  }
  throw badRequest('outOfStock must be true when provided.');
};

export const createInventoryRouter = (
  dependencies: InventoryServiceDependencies = {},
): Router => {
  const router = Router();

  router.get(
    '/supplies',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const search = parseSearchQuery(request.query.search);
      const primaryLocationId = parseOptionalUuidQuery(
        request.query.primaryLocationId,
        'primaryLocationId',
      );
      const primarySubsectionId = parseOptionalUuidQuery(
        request.query.primarySubsectionId,
        'primarySubsectionId',
      );
      const outOfStock = parseOutOfStockQuery(request.query.outOfStock);

      const items = await listSupplies(
        userId,
        {
          search,
          primaryLocationId,
          primarySubsectionId,
          outOfStock,
        },
        dependencies,
      );
      response.json(items);
    }),
  );

  router.get(
    '/inventory/backup',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const backupLocationId = parseOptionalUuidQuery(
        request.query.backupLocationId,
        'backupLocationId',
      );
      const search = parseSearchQuery(request.query.search);

      const items = await listBackupInventory(
        userId,
        {
          backupLocationId,
          search,
        },
        dependencies,
      );
      response.json(items);
    }),
  );

  return router;
};

export const inventoryRouter = createInventoryRouter();
