// Every request a page makes goes through apiFetch(). It says for which
// Paperless connection the page was loaded, so a page from before a change
// cannot act on the records of another Paperless (see
// services/paperlessConnection.ts).

import { CONNECTION_HEADER } from '@root/contracts/connection';

let connection: string | undefined;

/**
 * Called with the connection the page came with. Only the first call counts
 * until the browser loads a new page: everything else on screen, or kept for
 * the back button, may be as old as that.
 */
export function pinConnection(loaded: string): void {
  if (typeof window !== 'undefined') connection ??= loaded;
}

/** The connection this page was loaded with, or undefined outside the app shell. */
export const pinnedConnection = (): string | undefined => connection;

export const apiFetch: typeof fetch = (url, init = {}) => {
  const headers = new Headers(init.headers);
  if (connection) headers.set(CONNECTION_HEADER, connection);
  return fetch(url, { ...init, headers });
};
