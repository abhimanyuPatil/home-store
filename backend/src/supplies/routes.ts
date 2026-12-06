import { Router, type Request } from 'express';

import {
  createSupply,
  deleteBackupAssignment,
  deleteSupply,
  getSupply,
  supplyAssignmentQuery,
  updateBackupQuantity,
  updatePrimaryQuantity,
  updateSupply,
  type SuppliesServiceDependencies,
  type SupplyAssignmentInput,
} from './index.js';
import { asyncRoute, badRequest, unauthorized } from '../shared/errors.js';
import {
  optionalString,
  parseQuantity,
  parseUnit,
  parseUuid,
  requiredString,
} from '../shared/validation.js';

const AUTHENTICATED_USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const getAuthenticatedUserId = (request: Request): string => {
  if (!request.userId || !AUTHENTICATED_USER_ID_PATTERN.test(request.userId)) {
    throw unauthorized();
  }
  return request.userId;
};

export const parseAssignment = (
  value: unknown,
  field: string,
): SupplyAssignmentInput => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest(`${field} is required.`);
  }
  const assignment = value as Partial<
    Record<keyof SupplyAssignmentInput, unknown>
  >;
  return {
    locationId: parseUuid(assignment.locationId, `${field}.locationId`),
    subsectionId: parseUuid(assignment.subsectionId, `${field}.subsectionId`),
    quantity: parseQuantity(assignment.quantity),
  };
};

export const createSuppliesRouter = (
  dependencies: SuppliesServiceDependencies = {},
): Router => {
  const router = Router();

  router.get(
    '/supplies/:supplyId',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const supplyId = parseUuid(request.params.supplyId, 'supplyId');
      const supply = await getSupply(userId, supplyId, dependencies);
      response.json(supply);
    }),
  );

  router.post(
    '/supplies',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const name = requiredString(request.body?.name, 'name');
      const unit = parseUnit(request.body?.unit);
      const primary = parseAssignment(request.body?.primary, 'primary');
      const backup =
        request.body?.backup === undefined
          ? undefined
          : parseAssignment(request.body.backup, 'backup');

      const supply = await createSupply(
        userId,
        { name, unit, primary, backup },
        dependencies,
      );
      response.status(201).json(supply);
    }),
  );

  router.patch(
    '/supplies/:supplyId',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const supplyId = parseUuid(request.params.supplyId, 'supplyId');
      const name = optionalString(request.body?.name, 'name');
      const unit =
        request.body?.unit === undefined
          ? undefined
          : parseUnit(request.body.unit);
      const primary =
        request.body?.primary === undefined
          ? undefined
          : parseAssignment(request.body.primary, 'primary');
      const backup =
        request.body?.backup === undefined
          ? undefined
          : parseAssignment(request.body.backup, 'backup');

      const supply = await updateSupply(
        userId,
        supplyId,
        { name, unit, primary, backup },
        dependencies,
      );
      response.json(supply);
    }),
  );

  router.delete(
    '/supplies/:supplyId',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const supplyId = parseUuid(request.params.supplyId, 'supplyId');
      await deleteSupply(userId, supplyId, dependencies);
      response.status(204).send();
    }),
  );

  router.patch(
    '/supplies/:supplyId/primary-quantity',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const supplyId = parseUuid(request.params.supplyId, 'supplyId');
      const quantity = parseQuantity(request.body?.quantity);
      const supply = await updatePrimaryQuantity(
        userId,
        supplyId,
        quantity,
        dependencies,
      );
      response.json(supply);
    }),
  );

  router.patch(
    '/supplies/:supplyId/backup-quantity',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const supplyId = parseUuid(request.params.supplyId, 'supplyId');
      const quantity = parseQuantity(request.body?.quantity);
      const supply = await updateBackupQuantity(
        userId,
        supplyId,
        quantity,
        dependencies,
      );
      response.json(supply);
    }),
  );

  router.delete(
    '/supplies/:supplyId/backup',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const supplyId = parseUuid(request.params.supplyId, 'supplyId');
      const supply = await deleteBackupAssignment(
        userId,
        supplyId,
        dependencies,
      );
      response.json(supply);
    }),
  );

  return router;
};

export const suppliesRouter = createSuppliesRouter();

export { supplyAssignmentQuery };
