import { Router, type Request } from 'express';

import {
  createLocation,
  createSubsection,
  deleteLocation,
  deleteSubsection,
  listLocations,
  renameLocation,
  renameSubsection,
  type Reassignment,
  type StorageServiceDependencies,
} from './index.js';
import { asyncRoute, badRequest, unauthorized } from '../shared/errors.js';
import { parseUuid, requiredString } from '../shared/validation.js';

const AUTHENTICATED_USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const getAuthenticatedUserId = (request: Request): string => {
  if (!request.userId || !AUTHENTICATED_USER_ID_PATTERN.test(request.userId)) {
    throw unauthorized();
  }
  return request.userId;
};

export const parseReassignments = (value: unknown): Reassignment[] => {
  if (!Array.isArray(value)) {
    throw badRequest('reassignments must be an array.');
  }

  return value.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw badRequest(`reassignments[${index}] must be an object.`);
    }
    const entry = item as Partial<Reassignment>;
    return {
      assignmentId: parseUuid(
        entry.assignmentId,
        `reassignments[${index}].assignmentId`,
      ),
      replacementLocationId: parseUuid(
        entry.replacementLocationId,
        `reassignments[${index}].replacementLocationId`,
      ),
      replacementSubsectionId: parseUuid(
        entry.replacementSubsectionId,
        `reassignments[${index}].replacementSubsectionId`,
      ),
    };
  });
};

export const createStorageRouter = (
  dependencies: StorageServiceDependencies = {},
): Router => {
  const router = Router();

  router.get(
    '/locations',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const locations = await listLocations(userId, dependencies);
      response.json(locations);
    }),
  );

  router.post(
    '/locations',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const name = requiredString(request.body?.name, 'name');
      const location = await createLocation(userId, name, dependencies);
      response.status(201).json(location);
    }),
  );

  router.patch(
    '/locations/:locationId',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const locationId = parseUuid(request.params.locationId, 'locationId');
      const name = requiredString(request.body?.name, 'name');
      const location = await renameLocation(
        userId,
        locationId,
        name,
        dependencies,
      );
      response.json(location);
    }),
  );

  router.post(
    '/locations/:locationId/delete',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const locationId = parseUuid(request.params.locationId, 'locationId');
      const reassignments = parseReassignments(request.body?.reassignments);
      await deleteLocation(userId, locationId, reassignments, dependencies);
      response.status(204).send();
    }),
  );

  router.post(
    '/locations/:locationId/subsections',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const locationId = parseUuid(request.params.locationId, 'locationId');
      const name = requiredString(request.body?.name, 'name');
      const subsection = await createSubsection(
        userId,
        locationId,
        name,
        dependencies,
      );
      response.status(201).json(subsection);
    }),
  );

  router.patch(
    '/subsections/:subsectionId',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const subsectionId = parseUuid(
        request.params.subsectionId,
        'subsectionId',
      );
      const name = requiredString(request.body?.name, 'name');
      const subsection = await renameSubsection(
        userId,
        subsectionId,
        name,
        dependencies,
      );
      response.json(subsection);
    }),
  );

  router.post(
    '/subsections/:subsectionId/delete',
    asyncRoute(async (request, response) => {
      const userId = getAuthenticatedUserId(request);
      const subsectionId = parseUuid(
        request.params.subsectionId,
        'subsectionId',
      );
      const reassignments = parseReassignments(request.body?.reassignments);
      await deleteSubsection(userId, subsectionId, reassignments, dependencies);
      response.status(204).send();
    }),
  );

  return router;
};

export const storageRouter = createStorageRouter();
