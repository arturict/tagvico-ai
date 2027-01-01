import {
  assertCanMutateWorkspace,
  assertSameOrigin,
  apiError,
  ApiError,
  readJsonBody,
  requireApiUser,
  changesRecords
} from '@/lib/server/auth';
import { manualBackendRequest } from '@/lib/server/manual-backend';
import { workspaceFor } from '@/lib/server/workspace';

type UpdateBody = {
  documentId?: unknown;
  tags?: unknown;
  correspondent?: unknown;
  documentType?: unknown;
  title?: unknown;
  ownerId?: unknown;
  connection?: unknown;
};

const text = (value: unknown, maxLength: number) =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : undefined;

export const POST = changesRecords(async (request: Request) => {
  try {
    await assertSameOrigin(request);
    const user = await requireApiUser();
    assertCanMutateWorkspace(workspaceFor(user).role);
    const body = await readJsonBody<UpdateBody>(request);
    const documentId = Number(body.documentId);
    if (!Number.isSafeInteger(documentId) || documentId <= 0) {
      throw new ApiError(400, 'A valid document id is required.');
    }
    const ownerId = body.ownerId === null || body.ownerId === '' || body.ownerId === undefined
      ? null
      : Number(body.ownerId);
    if (ownerId !== null && (!Number.isSafeInteger(ownerId) || ownerId <= 0)) {
      throw new ApiError(400, 'Owner must be a valid Paperless user id.');
    }
    if (body.tags !== undefined && !Array.isArray(body.tags)) throw new ApiError(400, 'Tags must be a list of names.');
    const tags = body.tags?.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 500);

    // JSON leaves out what is undefined: a field the page did not send stays
    // as it is in Paperless, and only an empty text clears one.
    return await manualBackendRequest(request, '/manual/updateDocument', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentId,
        tags,
        correspondent: text(body.correspondent, 500),
        documentType: text(body.documentType, 500),
        title: text(body.title, 1000),
        ownerId: ownerId ?? undefined,
        connection: text(body.connection, 64)
      })
    }, 60_000);
  } catch (error) {
    return apiError(error);
  }
});
