import { assertSameOrigin, apiError, ApiError, readJsonBody, requireApiUser } from '@/lib/server/auth';
import { workspaceFor } from '@/lib/server/workspace';
import { CONNECTION_HEADER } from '@root/contracts/connection';
import { connectionState } from '@root/services/paperlessConnection';
import { answerConnectionQuestion, type ConnectionQuestion } from '@root/services/connectionQuestion';

export const dynamic = 'force-dynamic';

const noStore = { headers: { 'Cache-Control': 'no-store' } };

/** Whether Tagvico's records belong to the configured Paperless. */
export async function GET() {
  try {
    await requireApiUser();
    return Response.json(connectionState(), noStore);
  } catch (error) { return apiError(error); }
}

/**
 * Answers the question after a change with `{ answer, stored, address, connection }`:
 * "same" or "different", and exactly what GET said as `stored` (null when the
 * old address is unknown), `configured` and `connection`. If any of the three is
 * not true any more, or the header names another connection, the answer was meant
 * for another question and gets a 409. After "different" the result may hold a new
 * API key, because the one the old Paperless knows is refused from then on.
 */
export async function POST(request: Request) {
  try {
    await assertSameOrigin(request);
    if (workspaceFor(await requireApiUser()).role !== 'owner') throw new ApiError(403, 'Only the Tagvico owner can answer this.');
    const { answer, ...seen } = await readJsonBody<{ answer?: unknown } & ConnectionQuestion>(request, 8 * 1024);
    const inHeader = request.headers.get(CONNECTION_HEADER);
    if (inHeader && seen.connection !== undefined && inHeader !== seen.connection) throw new ApiError(409, 'This page is about another Paperless connection than the answer. Reload the page.');
    return Response.json(await answerConnectionQuestion(answer, seen), noStore);
  } catch (error) { return apiError(error); }
}
