// services/modelGate.ts
//
// "May this text go to an AI provider?" Every path that sends document text to
// a model runs inside forModel():
//
// - The Paperless client then leaves documents with an ignore tag out of lists
//   and refuses to read one (see paperlessHttp.ts). It looks the tags up at that
//   moment, so a tag that was renamed a second ago counts.
// - Every provider calls assertMaySendToModel() right before its request. That
//   fails outside forModel(), so a new path cannot forget the rule, and it stops
//   work that began before the Paperless address changed.

import { AsyncLocalStorage } from 'node:async_hooks';
import { assertStillConnected, bindPaperless, readableDocuments } from './paperlessConnection';

/** Runs work that reads documents for an AI provider and sends what it read. */
export function forModel<T>(work: () => T): T {
  return bindPaperless({ readable: new Set() }, () => {
    assertStillConnected();
    return work();
  });
}

/** Called by every AI provider right before a request. */
export function assertMaySendToModel(): void {
  if (!readableDocuments()) throw new Error('Text may only go to an AI provider from inside forModel().');
  assertStillConnected();
}

/** The same check inside a fetch, for the AI SDK. A streamed answer sends its later requests outside this scope, so it is kept here. */
export function checkedFetch(send: typeof fetch = fetch): typeof fetch {
  return AsyncLocalStorage.bind(async (...request: Parameters<typeof fetch>) => {
    assertMaySendToModel();
    return send(...request);
  });
}
