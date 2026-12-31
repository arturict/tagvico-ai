import { assertSameOrigin, apiError, ApiError, readJsonBody, requireApiUser } from '@/lib/server/auth';
import { workspaceFor } from '@/lib/server/workspace';
import { connectionState } from '@root/services/paperlessConnection';
import { answerConnectionQuestion } from '@root/services/connectionQuestion';

export const dynamic = 'force-dynamic';

const noStore = { headers: { 'Cache-Control': 'no-store' } };

/** Whether Tagvico's records belong to the configured Paperless. */
export async function GET() {
  try {
    await requireApiUser();
    // The generation is for running work only.
    return Response.json({ ...connectionState(), generation: undefined }, noStore);
  } catch (error) { return apiError(error); }
}

/** `{"answer": "same" | "different", "address": "<the configured address>"}` answers the question after a change. */
export async function POST(request: Request) {
  try {
    await assertSameOrigin(request);
    if (workspaceFor(await requireApiUser()).role !== 'owner') throw new ApiError(403, 'Only the Tagvico owner can answer this.');
    const { answer, address } = await readJsonBody(request, 8 * 1024);
    return Response.json(answerConnectionQuestion(answer, address), noStore);
  } catch (error) { return apiError(error); }
}
