// Stands between Tagvico and the throwaway Paperless. It writes down what Tagvico changes and can
// lose an answer or shorten a list, as a slow network or a busy server would.
import http from 'node:http';

const UPSTREAM = new URL(process.env.CONTRACT_PAPERLESS_URL || 'http://localhost:4311');

const CLAIM = /^tagvico-blood-lease [0-9a-f]{32} \d{10}$/;
/** The numbers of the tags Blood made as its claim, through whichever of these. */
const claimTags = new Set();

/** Blood looks at its claim every 10 seconds and may renew it or give it back at any moment. */
function isClaimWork(method, url, body) {
  if (method === 'GET' && url.includes('name__istartswith=tagvico-blood-lease')) return true;
  if (method === 'POST') return /^\/api\/tags\/$/.test(url) && CLAIM.test(nameIn(body));
  return claimTags.has(Number(/^\/api\/tags\/(\d+)\/$/.exec(url)?.[1]));
}

function nameIn(body) {
  try { return JSON.parse(body.toString('utf8')).name; } catch { return ''; }
}

/**
 * `writes` holds every request that changes something, as `{ what: "PATCH /documents/3/", body }`,
 * and `seen` every request; Blood's work on its own claim is in `claims` instead. `during` runs
 * after Paperless did a request and before Tagvico hears of it; `change(what, data, url)` may return another answer than the one Paperless gave.
 */
export function startArchive(port) {
  const archive = { port, writes: [], seen: [], claims: [], loseAnswer: null, change: null, during: null };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const what = `${request.method} ${request.url.replace(/^\/api/, '').split('?')[0]}`;
    const sent = Buffer.concat(chunks);
    const claim = isClaimWork(request.method, request.url, sent);
    (claim ? archive.claims : archive.seen).push(what);
    if (!claim && request.method !== 'GET' && request.method !== 'HEAD') archive.writes.push({ what, body: sent.toString('utf8') });
    const { connection: _own, 'accept-encoding': _packed, ...headers } = request.headers;
    const passed = http.request(new URL(request.url, UPSTREAM), { method: request.method, headers: { ...headers, host: UPSTREAM.host } }, async (answer) => {
      const parts = [];
      for await (const part of answer) parts.push(part);
      let body = Buffer.concat(parts);
      if (claim && request.method === 'POST' && answer.statusCode === 201) claimTags.add(JSON.parse(body.toString('utf8')).id);
      await archive.during?.(what);
      if (archive.loseAnswer?.test(what)) return request.socket.destroy();
      if (archive.change && /json/.test(answer.headers['content-type'] || '')) {
        const changed = archive.change(what, JSON.parse(body.toString('utf8') || 'null'), request.url);
        if (changed !== undefined) body = Buffer.from(JSON.stringify(changed));
      }
      const { 'transfer-encoding': _chunked, connection: _connection, ...rest } = answer.headers;
      response.writeHead(answer.statusCode, { ...rest, 'content-length': body.length });
      response.end(body);
    });
    passed.on('error', () => request.socket.destroy());
    passed.end(sent);
  });
  archive.close = () => new Promise((done) => { server.closeAllConnections(); server.close(done); });
  return new Promise((resolve) => server.listen(port, '0.0.0.0', () => { archive.port = server.address().port; resolve(archive); }));
}
