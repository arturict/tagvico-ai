'use strict';

// Watches the real requests of a process, whatever code or library makes them,
// and reports every one that sends something to the AI provider without going
// through modelFetch() or modelPost() (services/modelGate.ts). Loaded by
// app.js into both processes and by runtime.js into the test itself.

const diagnostics = require('node:diagnostics_channel');

const REPORT = '[UNCHECKED MODEL REQUEST]';

function watchModelRequests(aiUrl, report) {
  const origin = new URL(aiUrl).origin;
  const check = (method, url) => {
    if (method === 'GET' || new URL(url).origin !== origin) return;
    if (globalThis.tagvicoCheckedRequest?.getStore() !== true) report(`${REPORT} ${method} ${url}\n${new Error().stack}`);
  };
  const listeners = {
    'undici:request:create': ({ request }) => check(request.method, new URL(request.path, request.origin).href),
    'http.client.request.start': ({ request }) => check(request.method, `${request.protocol}//${request.getHeader('host')}${request.path}`)
  };
  for (const [name, listener] of Object.entries(listeners)) diagnostics.subscribe(name, listener);
  return () => { for (const [name, listener] of Object.entries(listeners)) diagnostics.unsubscribe(name, listener); };
}

if (process.env.TAGVICO_TEST_AI_URL) watchModelRequests(process.env.TAGVICO_TEST_AI_URL, (message) => console.error(message));

module.exports = { watchModelRequests, REPORT };
