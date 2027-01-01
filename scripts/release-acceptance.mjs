import assert from 'node:assert/strict';

const baseUrl = process.env.TAGVICO_ACCEPTANCE_BASE_URL || 'http://127.0.0.1:4310';
const mockUrl = process.env.TAGVICO_ACCEPTANCE_MOCK_URL || 'http://release-mock:4010';
const paperlessUrl = process.env.TAGVICO_ACCEPTANCE_PAPERLESS_URL || 'http://paperless-ngx:8000';
const paperlessUsername = process.env.TAGVICO_ACCEPTANCE_PAPERLESS_USERNAME || 'tagvico-e2e';
const paperlessPassword = process.env.TAGVICO_ACCEPTANCE_PAPERLESS_PASSWORD || 'tagvico-e2e-password';
const origin = new URL(baseUrl).origin;
const headers = { origin, 'content-type': 'application/json' };

const responseJson = async (response) => ({ response, body: await response.json().catch(() => ({})) });
const request = (path, options = {}) => fetch(`${baseUrl}${path}`, options);

function relatedDocumentId(task) {
  const directId = Number(task?.related_document);
  if (Number.isSafeInteger(directId) && directId > 0) return directId;
  if (task?.related_document && typeof task.related_document === 'object') {
    const id = Number(task.related_document.id);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

const health = await responseJson(await request('/health'));
assert.equal(health.response.status, 200);

const tokenResult = await responseJson(await fetch(`${paperlessUrl}/api/token/`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: paperlessUsername, password: paperlessPassword })
}));
assert.equal(tokenResult.response.status, 200, JSON.stringify(tokenResult.body));
assert.match(String(tokenResult.body.token || ''), /^[a-f0-9]{40}$/);
const paperlessToken = String(tokenResult.body.token);
// The API version Tagvico uses; the task format differs in later ones.
const paperlessHeaders = { authorization: `Token ${paperlessToken}`, accept: 'application/json; version=9' };

const paperlessUsers = await responseJson(await fetch(
  `${paperlessUrl}/api/users/?username=${encodeURIComponent(paperlessUsername)}`,
  { headers: paperlessHeaders }
));
assert.equal(paperlessUsers.response.status, 200, JSON.stringify(paperlessUsers.body));
const paperlessUser = paperlessUsers.body.results?.find((user) => user.username === paperlessUsername);
assert.ok(Number.isInteger(paperlessUser?.id));

async function uploadPaperlessDocument({ title, content, filename }) {
  const form = new FormData();
  form.append('document', new Blob([content], { type: 'text/plain' }), filename);
  form.append('title', title);
  const upload = await responseJson(await fetch(`${paperlessUrl}/api/documents/post_document/`, {
    method: 'POST',
    headers: paperlessHeaders,
    body: form
  }));
  assert.equal(upload.response.status, 200, JSON.stringify(upload.body));
  const taskId = String(upload.body || '');
  assert.match(taskId, /^[0-9a-f-]{36}$/);

  for (let attempt = 0; attempt < 60; attempt += 1) {
    const tasks = await responseJson(await fetch(
      `${paperlessUrl}/api/tasks/?task_id=${encodeURIComponent(taskId)}`,
      { headers: paperlessHeaders }
    ));
    assert.equal(tasks.response.status, 200, JSON.stringify(tasks.body));
    const task = Array.isArray(tasks.body?.results)
      ? tasks.body.results[0]
      : Array.isArray(tasks.body)
        ? tasks.body[0]
        : tasks.body;
    const state = String(task?.status || task?.state || '').toUpperCase();
    const documentId = relatedDocumentId(task);
    if (['FAILURE', 'FAILED', 'REVOKED'].includes(state)) {
      throw new Error(`Paperless failed to ingest ${filename}: ${task.result || 'unknown error'}`);
    }
    if (documentId && ['SUCCESS', 'SUCCESSFUL', 'COMPLETED'].includes(state)) {
      return documentId;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Paperless did not finish ingesting ${filename}`);
}

const releaseDocumentId = await uploadPaperlessDocument({
  title: 'Synthetic insurance renewal',
  content: 'Synthetic renewal notice. Reply by 2026-08-15.',
  filename: 'synthetic-insurance-renewal.txt'
});
const releaseActionDocumentId = await uploadPaperlessDocument({
  title: 'Synthetic follow-up letter',
  content: 'Synthetic follow-up letter for the release approval path.',
  filename: 'synthetic-follow-up-letter.txt'
});
const fixtureConfig = await responseJson(await fetch(`${mockUrl}/__release/config`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ releaseDocumentId, releaseActionDocumentId })
}));
assert.equal(fixtureConfig.response.status, 200, JSON.stringify(fixtureConfig.body));

const setupPayload = {
  paperless: {
    baseUrl: paperlessUrl,
    token: paperlessToken,
    username: paperlessUsername
  },
  provider: {
    instanceId: 'compatible',
    modelId: 'release-mock',
    values: {
      baseUrl: `${mockUrl}/v1`,
      apiKey: 'release-provider-key'
    }
  },
  account: {
    username: 'release-owner',
    password: 'Release-only-password-42!',
    confirmPassword: 'Release-only-password-42!'
  }
};

const paperlessProbe = await responseJson(await request('/api/paperless/probe', {
  method: 'POST',
  headers,
  body: JSON.stringify({
    url: setupPayload.paperless.baseUrl,
    token: setupPayload.paperless.token
  })
}));
assert.equal(paperlessProbe.response.status, 200, JSON.stringify(paperlessProbe.body));
assert.equal(paperlessProbe.body.success, true);
assert.equal(paperlessProbe.body.instance?.authenticated, true);
assert.equal(paperlessProbe.body.instance?.error, null);

const providerProbe = await responseJson(await request('/api/setup/v3/provider-probe', {
  method: 'POST',
  headers,
  body: JSON.stringify({
    instanceId: setupPayload.provider.instanceId,
    values: setupPayload.provider.values
  })
}));
assert.equal(providerProbe.response.status, 200, JSON.stringify(providerProbe.body));
assert.equal(providerProbe.body.ok, true);
assert.ok(providerProbe.body.models.some((model) => model.id === setupPayload.provider.modelId));
assert.equal(providerProbe.body.models.some((model) => model.id === 'text-embedding-release'), false);
assert.equal(JSON.stringify(providerProbe.body).includes(setupPayload.provider.values.apiKey), false);

const selectedProviderProbe = await responseJson(await request('/api/setup/v3/provider-probe', {
  method: 'POST',
  headers,
  body: JSON.stringify({
    instanceId: setupPayload.provider.instanceId,
    values: setupPayload.provider.values,
    modelId: setupPayload.provider.modelId
  })
}));
assert.equal(selectedProviderProbe.response.status, 200, JSON.stringify(selectedProviderProbe.body));
assert.equal(selectedProviderProbe.body.validatedModelId, setupPayload.provider.modelId);
assert.equal(selectedProviderProbe.body.validationMode, 'tool');

const cataloglessProviderProbe = await responseJson(await request('/api/setup/v3/provider-probe', {
  method: 'POST',
  headers,
  body: JSON.stringify({
    instanceId: setupPayload.provider.instanceId,
    values: {
      ...setupPayload.provider.values,
      baseUrl: `${mockUrl}/catalogless`
    },
    modelId: setupPayload.provider.modelId
  })
}));
assert.equal(cataloglessProviderProbe.response.status, 200, JSON.stringify(cataloglessProviderProbe.body));
assert.equal(cataloglessProviderProbe.body.validatedModelId, setupPayload.provider.modelId);
assert.equal(cataloglessProviderProbe.body.validationMode, 'tool');
assert.deepEqual(cataloglessProviderProbe.body.models.map((model) => model.id), [setupPayload.provider.modelId]);

const setup = await responseJson(await request('/api/setup/v3', { method: 'POST', headers, body: JSON.stringify(setupPayload) }));
assert.equal(setup.response.status, 200, JSON.stringify(setup.body));
assert.equal(setup.body.success, true);

const takeover = await responseJson(await request('/api/setup/v3', { method: 'POST', headers, body: JSON.stringify(setupPayload) }));
assert.equal(takeover.response.status, 409, JSON.stringify(takeover.body));

const rejectedLogin = await responseJson(await request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username: 'release-owner', password: 'wrong' }) }));
assert.equal(rejectedLogin.response.status, 401);

const login = await responseJson(await request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username: 'release-owner', password: setupPayload.account.password }) }));
assert.equal(login.response.status, 200, JSON.stringify(login.body));
const cookie = login.response.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie?.startsWith('jwt='));
// What a page carries: every change says for which Paperless connection it was made.
const opened = await responseJson(await request('/api/paperless-connection', { headers: { cookie } }));
assert.equal(opened.body.status, 'ok', JSON.stringify(opened.body));
const authenticatedHeaders = { ...headers, cookie, 'x-tagvico-connection': opened.body.connection };

const settings = await responseJson(await request('/api/settings/v3', { headers: { cookie } }));
assert.equal(settings.response.status, 200, JSON.stringify(settings.body));
assert.equal(settings.body.automation.writeMode, 'review');
assert.equal(settings.body.automation.automaticProcessing, false);
assert.equal(JSON.stringify(settings.body).includes(setupPayload.paperless.token), false);
assert.equal(JSON.stringify(settings.body).includes(setupPayload.provider.values.apiKey), false);

const action = await responseJson(await request('/api/actions', {
  method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ paperlessDocumentId: releaseDocumentId, title: 'Compare renewal offer', summary: 'Synthetic release acceptance case', dueAt: '2026-08-15', priority: 'high' })
}));
assert.equal(action.response.status, 201, JSON.stringify(action.body));
assert.equal(action.body.title, 'Compare renewal offer');
const actionId = String(action.body.id);
const ownerMemberId = String(action.body.events?.find((event) => event.event_type === 'case.created')?.actor_member_id || '');
assert.ok(ownerMemberId);

const ownerAccess = await responseJson(await request(`/api/household/members/${ownerMemberId}/paperless`, { method: 'PUT', headers: authenticatedHeaders, body: JSON.stringify({ token: paperlessToken, paperlessUserId: paperlessUser.id }) }));
assert.equal(ownerAccess.response.status, 200, JSON.stringify(ownerAccess.body));
assert.equal(JSON.stringify(ownerAccess.body).includes(paperlessToken), false);

const recoveredSync = await responseJson(await request(`/api/actions/${actionId}/sync`, { method: 'POST', headers: authenticatedHeaders }));
assert.equal(recoveredSync.response.status, 200, JSON.stringify(recoveredSync.body));
assert.equal(recoveredSync.body.ok, true);
const syncedCases = await responseJson(await request('/api/actions', { headers: { cookie } }));
assert.equal(syncedCases.response.status, 200, JSON.stringify(syncedCases.body));
assert.equal(syncedCases.body.cases.find((item) => String(item.id) === actionId)?.syncStatus, 'synced');

const step = await responseJson(await request(`/api/actions/${actionId}/steps`, { method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ title: 'Request comparison quote' }) }));
assert.equal(step.response.status, 201, JSON.stringify(step.body));
const stepId = String(step.body.steps?.at(-1)?.id || '');
assert.ok(stepId);

const completedStep = await responseJson(await request(`/api/actions/${actionId}/steps/${stepId}`, { method: 'PATCH', headers: authenticatedHeaders, body: JSON.stringify({ status: 'done' }) }));
assert.equal(completedStep.response.status, 200, JSON.stringify(completedStep.body));
assert.equal(completedStep.body.steps[0].status, 'done');

const member = await responseJson(await request('/api/household/members', { method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ displayName: 'Release Adult', role: 'adult' }) }));
assert.equal(member.response.status, 201, JSON.stringify(member.body));
const memberId = String(member.body.id);

const access = await responseJson(await request(`/api/household/members/${memberId}/paperless`, { method: 'PUT', headers: authenticatedHeaders, body: JSON.stringify({ token: paperlessToken, paperlessUserId: paperlessUser.id }) }));
assert.equal(access.response.status, 200, JSON.stringify(access.body));
assert.equal(JSON.stringify(access.body).includes(paperlessToken), false);

const cases = await responseJson(await request('/api/actions', { headers: { cookie } }));
assert.equal(cases.response.status, 200);
assert.equal(cases.body.cases.length, 1);

const companionSession = await responseJson(await request('/api/companion', { headers: { cookie } }));
assert.equal(companionSession.response.status, 200, JSON.stringify(companionSession.body));
assert.match(String(companionSession.body.sessionId), /^[0-9a-f-]{36}$/);
const companionRead = await request('/api/companion', {
  method: 'POST',
  headers: authenticatedHeaders,
  body: JSON.stringify({
    sessionId: companionSession.body.sessionId,
    messages: [{ id: 'release-read-request', role: 'user', parts: [{ type: 'text', text: 'When is the insurance renewal due?' }] }]
  })
});
const companionReadBody = await companionRead.text();
assert.equal(companionRead.status, 200, companionReadBody);
assert.match(companionReadBody, new RegExp(`doc:${releaseDocumentId}\\b`));
const companion = await request('/api/companion', {
  method: 'POST',
  headers: authenticatedHeaders,
  body: JSON.stringify({
    sessionId: companionSession.body.sessionId,
    messages: [{ id: 'release-proposal-request', role: 'user', parts: [{ type: 'text', text: `Prepare a follow-up action for document ${releaseActionDocumentId}.` }] }]
  })
});
const companionBody = await companion.text();
assert.equal(companion.status, 200, companionBody);
assert.match(companionBody, /ready for approval/);
const approvals = await responseJson(await request('/api/approvals', { headers: { cookie } }));
assert.equal(approvals.response.status, 200, JSON.stringify(approvals.body));
assert.equal(approvals.body.approvals.length, 1);
assert.equal(approvals.body.approvals[0].action_type, 'action.create');
const approved = await responseJson(await request(`/api/approvals/${approvals.body.approvals[0].id}`, {
  method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ decision: 'approved' })
}));
assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
assert.equal(approved.body.status, 'executed');
const casesAfterApproval = await responseJson(await request('/api/actions', { headers: { cookie } }));
assert.equal(casesAfterApproval.body.cases.length, 2);
assert.equal(casesAfterApproval.body.cases.find((item) => item.title === 'Review synthetic renewal terms')?.syncStatus, 'synced');

const legacyMutation = await responseJson(await request('/api/codex/login/release-missing/cancel', { method: 'POST', headers: authenticatedHeaders }));
assert.equal(legacyMutation.response.status, 200, JSON.stringify(legacyMutation.body));
assert.equal(legacyMutation.body.success, false);

const fixtureState = await responseJson(await fetch(`${mockUrl}/__release/state`));
assert.equal(fixtureState.response.status, 200, JSON.stringify(fixtureState.body));
assert.equal(fixtureState.body.releaseDocumentId, releaseDocumentId);
assert.equal(fixtureState.body.releaseActionDocumentId, releaseActionDocumentId);

const actionTags = await responseJson(await fetch(
  `${paperlessUrl}/api/tags/?name__iexact=${encodeURIComponent('tagvico/action')}`,
  { headers: paperlessHeaders }
));
assert.equal(actionTags.response.status, 200, JSON.stringify(actionTags.body));
const actionTag = actionTags.body.results?.find((item) => item.name === 'tagvico/action');
assert.ok(Number.isInteger(actionTag?.id));

for (const documentId of [releaseDocumentId, releaseActionDocumentId]) {
  const paperlessDocument = await responseJson(await fetch(
    `${paperlessUrl}/api/documents/${documentId}/`,
    { headers: paperlessHeaders }
  ));
  assert.equal(paperlessDocument.response.status, 200, JSON.stringify(paperlessDocument.body));
  const document = paperlessDocument.body;
  const fieldIds = document.custom_fields.map((item) => item.field);
  assert.equal(fieldIds.length, 4);
  assert.equal(new Set(fieldIds).size, 4);
  assert.ok(document.tags.includes(actionTag.id));
}

// Filing: scan, review, apply, webhook, a refused AI key and a manual save.
const paperless = async (path, options = {}) => {
  const result = await responseJson(await fetch(`${paperlessUrl}/api${path}`, {
    ...options, headers: { ...paperlessHeaders, 'content-type': 'application/json' }
  }));
  assert.ok(result.response.ok, `${path}: ${JSON.stringify(result.body)}`);
  return result.body;
};
const create = (path, body) => paperless(path, { method: 'POST', body: JSON.stringify(body) });
const inboxTag = await create('/tags/', { name: 'Release inbox' });
const amountField = await create('/custom_fields/', { name: 'Release amount', data_type: 'monetary' });
const noteField = await create('/custom_fields/', { name: 'Release note', data_type: 'string' });
const invoiceId = await uploadPaperlessDocument({
  title: 'scan_0001', content: 'Synthetic energy invoice over EUR 1234.50 from 4 March 2026.', filename: 'scan-0001.txt'
});
await paperless(`/documents/${invoiceId}/`, {
  method: 'PATCH',
  body: JSON.stringify({ tags: [inboxTag.id], custom_fields: [{ field: noteField.id, value: 'keep me' }] })
});
const untouched = await paperless(`/documents/${invoiceId}/`);

const webhookKey = 'release-webhook-key-0123456789abcdef';
const current = await responseJson(await request('/api/settings/v3', { headers: { cookie } }));
assert.equal(current.response.status, 200, JSON.stringify(current.body));
const saved = await responseJson(await request('/api/settings/v3', {
  method: 'PATCH',
  headers: authenticatedHeaders,
  body: JSON.stringify({
    revision: current.body.revision,
    patch: {
      automation: { assignCustomFields: true },
      security: { apiKey: webhookKey, customFields: [{ value: 'Release amount', data_type: 'monetary', currency: 'EUR' }] }
    }
  })
}));
assert.equal(saved.response.status, 200, JSON.stringify(saved.body));

const queue = async () => {
  const result = await responseJson(await request('/api/review-queue', { headers: { cookie } }));
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  return result.body.suggestions;
};
const suggestionFor = async (documentId) => (await queue()).find((item) => Number(item.document_id ?? item.documentId) === documentId);
const decide = async (id, action) => {
  const result = await responseJson(await request(`/api/review-queue/${id}`, {
    method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ action })
  }));
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
};
const scan = async () => {
  const result = await responseJson(await request('/api/scan/now', { method: 'POST', headers: authenticatedHeaders }));
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  return result.body;
};
const setFiling = (refuse) => fetch(`${mockUrl}/__release/filing`, { method: 'POST', body: JSON.stringify({ refuse }) });

await setFiling(true);
const refusedScan = await scan();
assert.equal(refusedScan.stopped, true);
assert.equal(refusedScan.failed, 1, 'a refused key stops the scan at the first document');
assert.match(String(refusedScan.error), /refused the sign-in \(HTTP 401\)/);
const failures = await responseJson(await request('/api/failures', { headers: { cookie } }));
assert.equal(failures.body.total, 0, 'the document is not to blame for a refused key');
await setFiling(false);

const scanned = await scan();
assert.ok(scanned.stagedForReview >= 1, JSON.stringify(scanned));
assert.equal(scanned.processed, 0);
assert.equal(scanned.failed, 0);
assert.deepEqual(await paperless(`/documents/${invoiceId}/`), untouched, 'review mode must not write to Paperless');
const suggestion = await suggestionFor(invoiceId);
assert.ok(suggestion, 'the scanned document waits for review');
await decide(suggestion.id, 'apply');

const filed = await paperless(`/documents/${invoiceId}/`);
const byName = async (path, name) => (await paperless(`${path}?name__iexact=${encodeURIComponent(name)}`)).results[0];
assert.equal(filed.title, 'Filed by the release fixture');
assert.equal(String(filed.created).slice(0, 10), '2026-03-04');
assert.equal(filed.correspondent, (await byName('/correspondents/', 'Synthetic Energy Ltd')).id);
assert.equal(filed.document_type, (await byName('/document_types/', 'Synthetic invoice')).id);
assert.ok(filed.tags.includes(inboxTag.id), 'existing tags stay');
assert.ok(filed.tags.includes((await byName('/tags/', 'Release invoice')).id));
assert.equal(filed.custom_fields.find((field) => field.field === noteField.id)?.value, 'keep me', 'other custom fields stay');
assert.equal(filed.custom_fields.find((field) => field.field === amountField.id)?.value, 'EUR1234.50');

const announcedId = await uploadPaperlessDocument({
  title: 'scan_0002', content: 'Second synthetic energy invoice, announced by a webhook.', filename: 'scan-0002.txt'
});
const announce = (key, body) => request('/api/webhook/document', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) }, body: JSON.stringify(body)
});
const until = async (check, message) => {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(message);
};
assert.equal((await announce('', { document_id: announcedId })).status, 401);
assert.equal((await announce('wrong-key', { document_id: announcedId })).status, 401);
// The backend notices saved settings within a few seconds.
await until(async () => (await announce(webhookKey, {})).status === 400, 'the saved API key was not accepted');
assert.equal((await announce(webhookKey, { document_id: 999999 })).status, 404);
const announced = await responseJson(await announce(webhookKey, { url: `http://paperless.example/documents/${announcedId}/` }));
assert.equal(announced.response.status, 202, JSON.stringify(announced.body));
const announcedSuggestion = await until(() => suggestionFor(announcedId), 'the webhook document never reached the review queue');
await decide(announcedSuggestion.id, 'reject');
assert.equal((await paperless(`/documents/${announcedId}/`)).title, 'scan_0002', 'a rejected suggestion writes nothing');
assert.equal((await scan()).eligible, 0, 'decided documents are not sent to the AI again');

const manual = await responseJson(await request('/api/manual/update-document', {
  method: 'POST',
  headers: authenticatedHeaders,
  body: JSON.stringify({ documentId: announcedId, title: 'Named by a person', tags: ['Release inbox'], correspondent: 'Synthetic Energy Ltd', documentType: '', ownerId: null })
}));
assert.equal(manual.response.status, 200, JSON.stringify(manual.body));
const named = await paperless(`/documents/${announcedId}/`);
assert.equal(named.title, 'Named by a person');
assert.deepEqual(named.tags, [inboxTag.id]);
assert.equal(named.owner, (await paperless(`/documents/${invoiceId}/`)).owner);
const titleOnly = await responseJson(await request('/api/manual/update-document', {
  method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ documentId: announcedId, title: 'Only the title' })
}));
assert.equal(titleOnly.response.status, 200, JSON.stringify(titleOnly.body));
const renamed = await paperless(`/documents/${announcedId}/`);
assert.equal(renamed.title, 'Only the title');
assert.deepEqual([renamed.tags, renamed.correspondent], [named.tags, named.correspondent], 'a title-only save keeps the rest');

// The compose file sets IGNORE_TAGS. The tag counts whoever owns it, and a nested tag is not taken for a hidden one.
// Paperless refuses the second one the other way round.
const ownPrivate = await create('/tags/', { name: 'Release private', owner: paperlessUser.id });
const sharedPrivate = await create('/tags/', { name: 'Release private', owner: null });
assert.notEqual(sharedPrivate.id, ownPrivate.id);
const parentTag = await create('/tags/', { name: 'Release folder' });
const nestedTag = await create('/tags/', { name: 'Release nested', parent: parentTag.id });
const analyze = () => request('/api/manual/analyze', {
  method: 'POST', headers: authenticatedHeaders, body: JSON.stringify({ id: announcedId, content: 'Second synthetic energy invoice.' })
});
const setTags = (tags) => paperless(`/documents/${announcedId}/`, { method: 'PATCH', body: JSON.stringify({ tags }) });
for (const tag of [sharedPrivate, ownPrivate]) {
  await setTags([inboxTag.id, tag.id]);
  const refused = await responseJson(await analyze());
  assert.equal(refused.response.status, 409, `the ignore tag of owner ${tag.owner} counts: ${JSON.stringify(refused.body)}`);
  assert.match(String(refused.body.error), /has an ignore tag/);
  const rescan = await responseJson(await request(`/api/history/${announcedId}/rescan`, { method: 'POST', headers: authenticatedHeaders }));
  assert.equal(rescan.response.status, 200, JSON.stringify(rescan.body));
  const { processed, stagedForReview, failed } = await scan();
  assert.deepEqual([processed, stagedForReview, failed], [0, 0, 0], 'the scan leaves it alone as well');
}
await setTags([nestedTag.id]);
const nested = await responseJson(await analyze());
assert.equal(nested.response.status, 200, `a tag below another one has to be found: ${JSON.stringify(nested.body)}`);

for (const page of ['/actions', `/actions/${actionId}`, '/companion', '/settings']) {
  const response = await request(page, { headers: { cookie } });
  assert.equal(response.status, 200, `${page} returned ${response.status}`);
  assert.equal(new URL(response.url).pathname, page, `${page} redirected to ${response.url}`);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  const html = await response.text();
  assert.match(html, page === '/companion' ? /<title>Chat · Tagvico<\/title>/i : page === '/settings' ? /Settings · Tagvico/i : /Action center|Compare renewal offer/i);
}

process.stdout.write(JSON.stringify({
  ok: true,
  actionId,
  ownerMemberId,
  memberId,
  paperlessDocumentIds: [releaseDocumentId, releaseActionDocumentId],
  checks: 'passed'
}, null, 2) + '\n');
