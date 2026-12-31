// services/modelGate.ts
//
// "May this text go to an AI provider?" Every path that sends document text to
// a model runs inside forModel():
//
// - The Paperless client then leaves documents with an ignore tag out of lists
//   and refuses to read one (see paperlessHttp.ts). It looks the tags up at that
//   moment, so a tag that was renamed a second ago counts.
// - Every request to a provider goes through modelFetch() or modelPost(), which
//   ask assertMaySendToModel() each time, also when a client repeats a request by
//   itself. That fails outside forModel(), so a new path cannot forget the rule,
//   and it stops work that began before the Paperless address changed. Codex and
//   Copilot are programs of their own: they are asked before each turn.

import { AsyncLocalStorage } from 'node:async_hooks';
import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { assertStillConnected, bindPaperless, readableDocuments } from './paperlessConnection';

/** Runs work that reads documents for an AI provider and sends what it read. */
export function forModel<T>(work: () => T): T {
  return bindPaperless({ readable: new Set() }, () => {
    assertStillConnected();
    return work();
  });
}

/** Called right before text leaves for an AI provider in another way than by modelFetch() or modelPost(). */
export function assertMaySendToModel(): void {
  if (!readableDocuments()) throw new Error('Text may only go to an AI provider from inside forModel().');
  assertStillConnected();
}

// Marks what these two functions send, so the tests can watch the real requests
// and find one that went around them. Next.js may load this module once per route.
const shared = globalThis as typeof globalThis & { tagvicoCheckedRequest?: AsyncLocalStorage<true> };
const checkedRequest = shared.tagvicoCheckedRequest ||= new AsyncLocalStorage<true>();

/**
 * The fetch every AI client gets. The clients repeat a failed request on their
 * own, maybe a minute later, so the check belongs into each request. Asking for
 * a list of models or the state of a batch carries no text and is always fine.
 */
export const modelFetch: typeof fetch = async (input, init) => {
  const method = init?.method || (input instanceof Request ? input.method : 'GET');
  if (method.toUpperCase() !== 'GET') assertMaySendToModel();
  return checkedRequest.run(true, () => fetch(input, init));
};

/** The same for providers that are asked with axios. */
export async function modelPost(url: string, body: unknown, options: AxiosRequestConfig, client: Pick<AxiosInstance, 'post'> = axios) {
  assertMaySendToModel();
  return checkedRequest.run(true, () => client.post(url, body, options));
}

/** For the chat: a streamed answer sends its later requests outside of forModel(), so its scope is kept here. */
export function chatFetch(send: typeof fetch = modelFetch): typeof fetch {
  return AsyncLocalStorage.bind(async (...request: Parameters<typeof fetch>) => {
    assertMaySendToModel();
    return send(...request);
  });
}
