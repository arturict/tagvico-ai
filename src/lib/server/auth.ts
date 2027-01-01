import 'server-only';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import jwt from '../../../services/jwtCompat';
import authSecret from '../../../services/authSecret';
import { errorText } from '../../../services/safeError';
import { assertSameConnection, assertStillConnected, bindPaperless, connectionId, connectionState } from '../../../services/paperlessConnection';
import { CONNECTION_HEADER } from '../../../contracts/connection';
import { getBackendConfigurationState } from './system';

export interface SessionUser { id: number; username: string }

function validUser(value: unknown): SessionUser | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { id?: unknown; username?: unknown };
  const id = Number(candidate.id);
  const username = String(candidate.username || '').trim();
  return Number.isSafeInteger(id) && id > 0 && username ? { id, username } : null;
}

export async function getSessionUser(): Promise<SessionUser | null> {
  const token = (await cookies()).get('jwt')?.value;
  if (!token) return null;
  try { return validUser(jwt.verify(token, authSecret.getJwtSecret())); }
  catch { return null; }
}

/**
 * The Paperless connection a page is rendered for, read once per request. It
 * goes to the browser with the page, so it must not be newer than what the page
 * shows: requireUser() reads it before a page or layout loads anything.
 */
export const pageConnection = cache(connectionState);

export async function requireUser(): Promise<SessionUser> {
  if (await getBackendConfigurationState() === false) redirect('/setup');
  const user = await getSessionUser();
  if (!user) redirect('/login');
  pageConnection();
  return user;
}

export async function requireApiUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, 'Authentication required');
  return user;
}

export async function assertSameOrigin(request: Request) {
  const origin = request.headers.get('origin');
  if (!origin) return;
  const host = (await headers()).get('host');
  if (!host || new URL(origin).host !== host) throw new ApiError(403, 'Tagvico was opened under a different address than the one it received. If you use a reverse proxy, let it pass on the original Host header.');
}

type Handler<Context> = (request: Request, context: Context) => Promise<Response>;

/** Runs a handler for one connection and says in the answer which one that was. */
async function forConnection(work: () => Promise<Response>): Promise<Response> {
  return bindPaperless({}, async () => {
    const connection = connectionId();
    const response = await work();
    if (connection) response.headers.set(CONNECTION_HEADER, connection);
    return response;
  });
}

/** For every GET route with records a person or a program can act on later. */
export function readsRecords<Context = unknown>(handler: Handler<Context>): Handler<Context> {
  return (request, context) => forConnection(() => handler(request, context));
}

/**
 * For every route that acts on such records, writes to Paperless or sends text
 * to a model. The request has to say for which connection it was made, in the
 * header or as `connection` in its JSON body. While a person has to say which
 * Paperless this is, nothing of this happens.
 */
export function changesRecords<Context = unknown>(handler: Handler<Context>): Handler<Context> {
  return async (request, context) => {
    try {
      await requireApiUser();
      const inHeader = request.headers.get(CONNECTION_HEADER);
      // The handler reads the body itself, and says what is wrong with it.
      const body = await readJsonBody<{ connection?: unknown } | null>(request.clone(), 2 * 1024 * 1024).catch(() => null);
      return await forConnection(async () => {
        assertStillConnected();
        assertSameConnection(inHeader, body?.connection);
        return handler(request, context);
      });
    } catch (error) { return apiError(error); }
  };
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function assertCanMutateWorkspace(role: string) {
  if (role === 'viewer') throw new ApiError(403, 'This household role has read-only access');
}

export async function readJsonBody<T = Record<string, unknown>>(request: Request, maxBytes = 128 * 1024): Promise<T> {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new ApiError(413, 'Request body is too large');
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ApiError(413, 'Request body is too large');
  if (!text) throw new ApiError(400, 'A JSON request body is required');
  try { return JSON.parse(text) as T; }
  catch { throw new ApiError(400, 'Request body must contain valid JSON'); }
}

export function apiError(error: unknown) {
  const own = error as { isPublic?: boolean; status?: number } | null;
  const status = error instanceof ApiError || own?.isPublic ? own?.status || 400 : 400;
  const message = error instanceof Error ? errorText(error) : 'Unexpected error';
  return Response.json({ error: message }, { status });
}
