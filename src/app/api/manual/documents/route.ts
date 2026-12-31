import { apiError, requireApiUser, readsRecords } from '@/lib/server/auth';
import { manualBackendRequest } from '@/lib/server/manual-backend';

export const dynamic = 'force-dynamic';

export const GET = readsRecords(async (request: Request) => {
  try {
    await requireApiUser();
    return await manualBackendRequest(request, '/manual/documents', {}, 30_000);
  } catch (error) {
    return apiError(error);
  }
});
