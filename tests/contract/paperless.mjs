// The throwaway Paperless of docker-compose.e2e.yml, seen from the tests.
const URL_ = process.env.CONTRACT_PAPERLESS_URL || 'http://localhost:4311';
const USER = 'tagvico-e2e';
const PASSWORD = 'tagvico-e2e-password';

let token;
export async function paperlessToken() {
  if (token) return token;
  const response = await fetch(`${URL_}/api/token/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASSWORD }) });
  if (!response.ok) throw new Error(`The throwaway Paperless at ${URL_} refused its test account (${response.status}). Is it the one from docker-compose.e2e.yml?`);
  token = (await response.json()).token;
  return token;
}

export async function paperless(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${URL_}/api${path}`, {
    method,
    headers: { authorization: `Token ${await paperlessToken()}`, accept: 'application/json; version=9', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok && response.status !== 404) throw new Error(`Paperless ${method} ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response.status === 204 || response.status === 404 ? null : response.json();
}

/**
 * Empties the throwaway Paperless. Signing in with the e2e test account first proves it is one:
 * a real installation does not have that account.
 */
export async function reset() {
  for (const kind of ['documents', 'tags', 'custom_fields', 'correspondents', 'document_types']) {
    const { results } = await paperless(`/${kind}/?page_size=200`);
    for (const row of results) await paperless(`/${kind}/${row.id}/`, { method: 'DELETE' });
  }
  // Deleted documents wait in the trash and would block an identical upload.
  await paperless('/trash/', { method: 'POST', body: { action: 'empty' } }).catch(() => null);
}

export async function upload(title, text) {
  const form = new FormData();
  form.set('document', new Blob([text], { type: 'text/plain' }), `${title}.txt`);
  form.set('title', title);
  const response = await fetch(`${URL_}/api/documents/post_document/`, { method: 'POST', headers: { authorization: `Token ${await paperlessToken()}` }, body: form });
  const task = await response.json();
  for (let i = 0; i < 120; i += 1) {
    const [state] = await paperless(`/tasks/?task_id=${task}`);
    if (state?.status === 'SUCCESS') return Number(state.related_document);
    if (state?.status === 'FAILURE') throw new Error(`Paperless could not take the test document: ${state.result}`);
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error('Paperless did not take the test document in time');
}

/** Another Paperless user, whose tags may have the same names as those of others. */
export async function person(username) {
  const { results } = await paperless(`/users/?username__iexact=${username}`);
  return (results[0] || await paperless('/users/', { method: 'POST', body: { username, password: 'Not used by anybody 1', is_active: true } })).id;
}
/** Another Paperless user with all rights, and their own token. */
export async function access(username) {
  const id = await person(username);
  await paperless(`/users/${id}/`, { method: 'PATCH', body: { is_superuser: true } });
  const response = await fetch(`${URL_}/api/token/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'Not used by anybody 1' }) });
  return (await response.json()).token;
}
export const newTag = (name, owner = null) => paperless('/tags/', { method: 'POST', body: { name, owner, matching_algorithm: 0 } });

export async function tagNames() {
  return (await paperless('/tags/?page_size=200')).results.map((tag) => tag.name);
}
