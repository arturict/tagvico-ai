// The whole interface of the Blood version. No build step, no framework.
// Everything from the server is added as text, never as HTML.
'use strict';

const app = document.getElementById('app');
let nav = null;

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list' && key !== 'role') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  return put(node, children);
}
/** Replaces what is in `node`. Lists are flattened; null, undefined and false are left out. */
function put(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

const toast = h('div', { id: 'toast', role: 'status' });
document.body.append(toast);
let toastTimer;
function say(text) {
  toast.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 6000);
}

/**
 * The Paperless connection this page was loaded with. Every change says so, because document 12 is
 * another one in another Paperless, and what is on screen may be older than the last change.
 */
let connection = '';
const about = (method, body) => ({ ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(connection && method !== 'GET' ? { 'x-tagvico-connection': connection } : {}) });
function belongs(response) {
  const now = response.headers.get('x-tagvico-connection') || '';
  if (!now || now === connection) return;
  if (!connection) { connection = now; return; }
  if (!document.getElementById('old')) app.prepend(h('div', { id: 'old', className: 'lock sole', role: 'alert' }, h('strong', {}, 'This page is out of date'),
    h('p', {}, 'The Paperless connection changed after it was loaded. Reload it before you go on.'), h('div', { className: 'row' }, h('button', { type: 'button', className: 'main', onclick: () => location.reload() }, 'Reload'))));
  throw new Error('This page is out of date. Reload it.');
}

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(path, { method, headers: about(method, body), body: body === undefined ? undefined : JSON.stringify(body) });
  } catch { throw new Error('Tagvico does not answer. Is it still running?'); }
  belongs(response);
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && !path.startsWith('/api/auth/')) { location.href = '/login'; throw new Error('Sign in again'); }
  if (!response.ok) throw Object.assign(new Error(data.error || data.message || `Request failed (${response.status})`), { status: response.status });
  return data;
}

/** A button that runs `work` once at a time and shows what went wrong. */
function button(text, work, look = '') {
  const node = h('button', { type: 'button', className: look }, text);
  node.addEventListener('click', () => busy(node, work));
  return node;
}
async function busy(node, work) {
  node.disabled = true;
  try { await work(); } catch (error) { say(error.message); } finally { node.disabled = false; }
}
/** A form whose submit button is locked while `work` runs. */
function form(submit, work, ...children) {
  const send = h('button', { className: 'main' }, submit);
  const problem = h('p', { className: 'bad', role: 'alert' });
  const node = h('form', { className: 'stack' }, children, problem, h('div', { className: 'row' }, send));
  node.addEventListener('submit', async (event) => {
    event.preventDefault();
    send.disabled = true;
    problem.textContent = '';
    try { await work(Object.fromEntries(new FormData(node)), node); } catch (error) { problem.textContent = error.message; } finally { send.disabled = false; }
  });
  return node;
}
const field = (label, props, hint) => h('label', {}, label, h(props.rows ? 'textarea' : 'input', props), hint && h('small', {}, hint));
const check = (label, name, checked) => h('label', { className: 'check' }, h('input', { type: 'checkbox', name, checked }), label);
const select = (label, name, options, value) => h('label', {}, label, h('select', { name }, options.map(([key, text]) => h('option', { value: key, selected: key === value }, text))));
const empty = (text) => h('p', { className: 'muted' }, text);
const stamp = () => h('span', { className: 'stamp' }, 'Blood · pre-alpha');
const show = (value) => Array.isArray(value) ? value.map(show).join(', ') || '—' : value && typeof value === 'object' ? JSON.stringify(value) : value === null || value === undefined || value === '' ? '—' : String(value);
const when = (value) => {
  if (!value) return '';
  const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
};
const docLink = (id, text) => nav?.paperlessUrl ? h('a', { href: `${nav.paperlessUrl}/documents/${Number(id)}/details`, target: '_blank', rel: 'noreferrer' }, text || `Document ${id}`) : h('span', {}, text || `Document ${id}`);
const thumb = (id) => h('img', { className: 'thumb', src: `/thumb/${Number(id)}`, alt: '', loading: 'lazy' });
const changes = (diff) => h('div', { className: 'scroll' }, h('table', {},
  h('thead', {}, h('tr', {}, h('th', {}, 'Field'), h('th', {}, 'Now'), h('th', {}, 'Then'))),
  h('tbody', {}, (diff || []).map((row) => h('tr', {}, h('td', {}, row.field.replace(/_/g, ' ')), h('td', {}, show(row.before)), h('td', {}, show(row.after)))))));

/* ---------- setup and sign-in ---------- */

async function setup() {
  const { open, providers } = await api('GET', '/api/setup/v3').catch((error) => ({ open: false, providers: [], error }));
  if (!open) {
    put(app, h('div', { className: 'center' }, stamp(), h('h1', {}, 'Setup is closed'),
      h('p', {}, 'Set ALLOW_REMOTE_SETUP=yes, restart Tagvico, finish setup here and remove the setting again.')));
    return;
  }
  const usable = providers.filter((entry) => entry.available);
  const values = h('div', { className: 'stack' });
  const pick = select('AI provider', 'provider', usable.map((entry) => [entry.instanceId, entry.name]), 'openrouter');
  const draw = () => {
    const entry = usable.find((one) => one.instanceId === pick.querySelector('select').value);
    put(values, h('small', {}, entry.description), providerFields(entry), modelField(entry, ''));
  };
  pick.addEventListener('change', draw);
  draw();
  put(app, h('div', { className: 'center' }, stamp(), h('h1', {}, 'Set up Tagvico'),
    h('p', { className: 'muted' }, 'This is the Blood version, a pre-alpha for testing. New installations wait for your review before anything in Paperless changes.'),
    form('Check and finish', async (data) => {
      const entry = usable.find((one) => one.instanceId === data.provider);
      await api('POST', '/api/setup/v3', {
        paperless: { baseUrl: data.baseUrl, token: data.token, username: data.paperlessUser },
        provider: { instanceId: data.provider, modelId: data.model, values: Object.fromEntries(entry.fields.map((one) => [one.key, data[`provider.${one.key}`]])) },
        account: { username: data.username, password: data.password, confirmPassword: data.confirm }
      });
      location.href = '/login';
    },
    h('h2', {}, 'Paperless-ngx'),
    field('Address', { name: 'baseUrl', type: 'url', required: true, placeholder: 'http://paperless-ngx:8000' }),
    field('API token', { name: 'token', type: 'password', required: true, autocomplete: 'off' }),
    field('Paperless username', { name: 'paperlessUser' }),
    h('h2', {}, 'AI'), pick, values,
    h('h2', {}, 'Your Tagvico account'),
    field('Username', { name: 'username', required: true, autocomplete: 'username' }),
    field('Password', { name: 'password', type: 'password', required: true, minLength: 12, autocomplete: 'new-password' }, 'At least 12 characters.'),
    field('Repeat password', { name: 'confirm', type: 'password', required: true, autocomplete: 'new-password' }))));
}
const providerFields = (entry) => entry.fields.map((one) => field(one.label, {
  name: `provider.${one.key}`, type: one.type, autocomplete: 'off', required: one.required && !(one.secret && entry.configuration[one.key]?.configured),
  value: one.secret ? '' : entry.configuration[one.key] || one.placeholder || '',
  placeholder: one.secret && entry.configuration[one.key]?.configured ? 'Saved. Leave empty to keep it.' : one.placeholder
}));
const modelField = (entry, value) => {
  const list = h('datalist', { id: 'models' }, entry.suggestedModels.map((model) => h('option', { value: model.id })));
  return [field('Model', { name: 'model', required: true, value: value || entry.suggestedModels[0]?.id || '', list: 'models', autocomplete: 'off' }), list];
};

function login() {
  const code = h('div', { hidden: true }, field('Six-digit code', { name: 'otp', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6 }));
  put(app, h('div', { className: 'center' }, h('div', { className: 'row' }, h('h1', { className: 'grow' }, 'Sign in to Tagvico'), stamp()),
    form('Sign in', async (data) => {
      try { await api('POST', '/api/auth/login', data); } catch (error) {
        if (/MFA/.test(error.message)) { code.hidden = false; code.querySelector('input').focus(); }
        throw error;
      }
      location.href = '/companion';
    },
    field('Username', { name: 'username', required: true, autocomplete: 'username', autofocus: true }),
    field('Password', { name: 'password', type: 'password', required: true, autocomplete: 'current-password' }), code)));
}

/* ---------- frame ---------- */

/** What Tagvico cannot find out by itself. Until it is answered, nothing is written. */
function onlyWriter({ address }) {
  const confirm = async () => {
    await api('POST', '/api/blood/only-writer', { address, noOtherTagvico: true });
    say('Thank you. Tagvico checks for about a minute, then it can write.');
    await frame();
  };
  return h('div', { className: 'lock sole', role: 'status' },
    h('strong', {}, 'Tagvico only reads for now.'),
    h('p', {}, `Does another Tagvico work on the Paperless at ${address}? This version cannot see a current version that uses another data folder. Two at once could undo each other's changes, so stop the other one first.`),
    h('div', { className: 'row' }, button('No other Tagvico works on it', confirm)));
}

/** Asked after the Paperless address changed. Only a person knows, and there is no default. */
function samePaperless(question, owner) {
  const box = h('div', { className: 'lock sole', role: 'alert' });
  const refusedKey = 'The old Tagvico API key is refused from now on, so that a workflow in the old Paperless changes nothing here.';
  const send = (answer) => async () => {
    const { copy, apiKey, apiKeyNeeded } = await api('POST', '/api/paperless-connection', { answer, stored: question.stored, address: question.configured, connection: question.connection });
    if (!copy) { location.reload(); return; }
    put(box, h('strong', {}, 'Tagvico starts fresh with this Paperless'),
      apiKey && h('p', {}, `${refusedKey} This is the new one. It is shown only now, so copy it if a program or a Paperless workflow uses it: `, h('code', {}, apiKey)),
      apiKeyNeeded && h('p', {}, `${refusedKey} Tagvico could not replace it. If API_KEY is set for the container, set a new one there and restart Tagvico. Otherwise enter a new one in Settings.`),
      h('p', {}, 'The records so far are in ', h('code', {}, copy), ' in the data folder. To go back: stop Tagvico, delete documents.db, documents.db-wal and documents.db-shm, rename the copy to documents.db, set the old Paperless address and token and start Tagvico again. It then refuses the API key of this Paperless in the same way.'),
      h('div', { className: 'row' }, button('Continue', async () => location.reload(), 'main')));
  };
  const intro = [h('strong', {}, 'Is this the same Paperless as before?'),
    h('p', {}, 'Tagvico is set to ', h('code', {}, question.configured), ' now. ', question.stored ? ['Its records belong to ', h('code', {}, question.stored), '. '] : 'Which address its records belong to is unknown, because that entry is missing in its database. ',
      'Until this is answered, nothing is processed or written.')];
  const ask = () => put(box, intro, owner ? h('div', { className: 'row' }, button('Same Paperless, new address', send('same')), button('A different Paperless', async () => sure())) : h('p', {}, 'Ask the owner of this Tagvico to answer.'));
  const sure = () => put(box, intro, h('p', {}, 'Tagvico first saves a copy of its whole database. Then it clears everything about the documents of the old Paperless:'),
    h('ul', {}, ['the history, and the original values that “Restore original” needs', 'suggestions waiting for review, proposed tag merges and tag exceptions', 'which tags the AI set, and the list of ignored documents', 'the queues for OCR, failed documents and new scans',
      'actions, approvals and all chats', 'usage metrics (tokens per document)', 'the Paperless token and user of every household member, also in the lists of the Telegram and Discord bots, who then enter them again'].map((text) => h('li', {}, text))),
    h('p', {}, 'The Tagvico API key is replaced too, and you see the new one afterwards, only once. If you miss it, set another one in Settings. A saved address for links is emptied unless it has the same host as the new Paperless.'),
    h('p', {}, 'Users, other settings and prompts stay. Check that the saved Paperless token is one of this Paperless.'),
    h('div', { className: 'row' }, button('Save a copy and start fresh', send('different'), 'main'), button('Back', async () => ask())));
  ask();
  return box;
}
const unreadable = () => h('div', { className: 'lock sole', role: 'alert' }, h('strong', {}, 'Tagvico cannot read which Paperless its records belong to'), h('p', {}, 'Nothing is processed or written. Restore documents.db from a backup and restart Tagvico.'));

const PAGES = { companion: ['Chat', chat], inbox: ['Inbox', inbox], actions: ['Actions', actions], history: ['History', past], household: ['Household', household], settings: ['Settings', settings] };

async function frame() {
  const at = location.pathname.split('/')[1];
  const here = at === 'documents' ? 'history' : at;
  const home = await api('GET', '/api/paperless-connection');
  nav = await api('GET', '/api/navigation/household');
  const [title, view] = PAGES[here] || PAGES.companion;
  document.title = `${title} · Tagvico (Blood pre-alpha)`;
  const main = h('main', {}, empty('Loading…'));
  put(app, h('div', { className: 'shell' },
    home.status === 'changed' ? samePaperless(home, nav.role === 'owner') : home.status === 'unreadable' ? unreadable() : nav.onlyWriter ? onlyWriter(nav.onlyWriter)
      : nav.writeLock && h('div', { className: 'lock', role: 'status' }, `Changes to Paperless are paused: ${nav.writeLock}`),
    h('nav', { className: 'side', 'aria-label': 'Main' },
      h('div', { className: 'brand' }, h('img', { src: '/tagvico-icon.png', alt: '' }), h('span', {}, 'Tagvico', stamp())),
      Object.entries(PAGES).filter(([key]) => key !== 'settings' || nav.role === 'owner').map(([key, [text]]) =>
        h('a', { href: `/${key}`, 'aria-current': key === here ? 'page' : null }, text, key === 'inbox' && nav.needsYouCount > 0 && h('span', { className: 'muted' }, String(nav.needsYouCount)))),
      h('div', { className: 'foot' }, h('small', {}, 'Go back any time: scripts/switch-version.sh node'),
        button('Sign out', async () => { await fetch('/api/auth/logout', { method: 'POST', redirect: 'manual' }); location.href = '/login'; }))),
    main));
  const reload = async () => { try { await view(main, reload); } catch (error) { put(main, h('h1', {}, title), h('p', { className: 'bad', role: 'alert' }, error.message)); } };
  await reload();
}

/* ---------- chat ---------- */

/** Paragraphs, lists, bold text and document links. Everything else stays as written. */
function prose(text) {
  const inline = (line) => line.split(/(\*\*[^*]+\*\*|\[doc:\d+\])/).map((part) => {
    const doc = /^\[doc:(\d+)\]$/.exec(part);
    return doc ? docLink(doc[1]) : /^\*\*.+\*\*$/.test(part) ? h('strong', {}, part.slice(2, -2)) : part;
  });
  return text.split(/\n{2,}/).map((block) => {
    const lines = block.split('\n');
    return lines.every((line) => /^\s*[-*]\s/.test(line)) ? h('ul', {}, lines.map((line) => h('li', {}, inline(line.replace(/^\s*[-*]\s/, '')))))
      : h('p', {}, lines.flatMap((line, i) => i ? [h('br'), inline(line)] : [inline(line)]));
  });
}

async function chat(main) {
  const known = new URLSearchParams(location.search).get('session') || (await api('GET', '/api/companion')).sessionId;
  let session = known;
  const list = h('div', { className: 'chats' });
  const talk = h('div', { className: 'talk', 'aria-live': 'polite' });
  const cards = h('div', { className: 'stack' });
  const box = h('textarea', { placeholder: 'Ask about your documents', 'aria-label': 'Message', maxLength: 12000 });
  const send = h('button', { className: 'main' }, 'Send');

  const drawList = async () => {
    const { sessions } = await api('GET', '/api/companion/sessions');
    put(list, ...sessions.map((entry) => h('button', { type: 'button', title: entry.title, 'aria-current': entry.id === session ? 'true' : null, onclick: () => open(entry.id).catch((error) => say(error.message)) }, entry.title)));
  };
  const drawCards = async () => {
    const { approvals } = await api('GET', `/api/companion/approvals?sessionId=${encodeURIComponent(session)}`);
    put(cards, ...approvals.filter((entry) => entry.status === 'pending').map((entry) => approval(entry, drawCards)));
  };
  const answer = (text, activities) => h('div', { className: 'said' },
    (activities || []).map((one) => h('small', { className: one.status === 'failed' ? 'bad' : '' }, one.detail ? `${one.label}: ${one.detail}` : one.label)), prose(text || ''));
  const open = async (id) => {
    session = id;
    history.replaceState(null, '', `/companion?session=${encodeURIComponent(id)}`);
    const { messages } = await api('GET', `/api/companion/sessions/${encodeURIComponent(id)}`);
    put(talk, ...messages.map((entry) => entry.role === 'user' ? h('div', { className: 'me' }, entry.content.text) : answer(entry.content.text, entry.content.activities)));
    if (!messages.length) talk.append(empty('Ask a question about your documents, or ask Tagvico to propose a change. Nothing changes before you approve it.'));
    await Promise.all([drawList(), drawCards()]);
  };
  const ask = async () => {
    const text = box.value.trim();
    if (!text) return;
    if (talk.firstChild?.tagName === 'P') put(talk);
    const wait = h('p', { className: 'muted' }, 'Thinking. The answer appears when it is complete.');
    talk.append(h('div', { className: 'me' }, text), wait);
    box.value = '';
    try {
      const body = { sessionId: session, messages: [{ id: 'web', role: 'user', parts: [{ type: 'text', text }] }] };
      const response = await fetch('/api/companion', { method: 'POST', headers: about('POST', body), body: JSON.stringify(body) });
      belongs(response);
      const answer = await response.text();
      if (!response.ok) throw new Error(JSON.parse(answer).error);
      const problem = answer.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6))).find((event) => event.type === 'error');
      await open(session);
      if (problem) talk.append(h('p', { className: 'bad', role: 'alert' }, JSON.parse(problem.errorText).error));
      talk.lastElementChild?.scrollIntoView({ block: 'end' });
    } catch (error) { box.value = text; wait.className = 'bad'; wait.textContent = error.message; }
  };
  const composer = h('form', { className: 'ask' }, box, send);
  composer.addEventListener('submit', (event) => { event.preventDefault(); busy(send, ask); });
  box.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!send.disabled) composer.requestSubmit(); } });
  put(main, h('h1', {}, 'Chat'), h('div', { className: 'chat' },
    h('div', { className: 'stack' }, button('New chat', async () => open((await api('POST', '/api/companion/sessions', {})).sessionId)), list),
    h('div', { className: 'stack' },
      h('div', { className: 'row' }, h('span', { className: 'grow' }),
        button('Rename', async () => { const title = prompt('New name'); if (title) { await api('PATCH', `/api/companion/sessions/${session}`, { title }); await drawList(); } }, 'plain'),
        button('Delete', async () => { if (confirm('Delete this conversation?')) { await api('DELETE', `/api/companion/sessions/${session}`); await open((await api('GET', '/api/companion')).sessionId); } }, 'plain danger')),
      talk, cards, composer)));
  await open(session);
}

/* ---------- inbox ---------- */

const KINDS = { 'action.create': 'Create an action', 'action.update': 'Change an action', 'paperless.patch': 'Change a document', 'paperless.tag.create': 'Create a tag', 'paperless.tag.update': 'Change a tag', 'paperless.tag.delete': 'Delete a tag' };
const decider = () => nav.role === 'owner' || nav.role === 'adult';

function approval(entry, done) {
  const decide = (decision, text) => async () => {
    try { await api('POST', `/api/approvals/${entry.id}`, { decision }); say(text); } finally { await done(); }
  };
  const doc = entry.payload?.documentId || entry.payload?.paperlessDocumentId;
  return h('section', { className: 'card' }, h('h2', {}, KINDS[entry.action_type] || entry.action_type), doc && h('p', {}, docLink(doc)),
    h('div', { className: 'scroll' }, h('table', {}, h('tbody', {}, Object.entries(entry.payload || {}).filter(([key]) => key !== 'documentAdded' && key !== 'tagsBefore').flatMap(([key, value]) => key === 'patch' && value ? Object.entries(value) : [[key, value]])
      .map(([key, value]) => h('tr', {}, h('th', {}, key.replace(/_/g, ' ')), h('td', {}, show(value))))))),
    decider() ? h('div', { className: 'row' }, button('Approve', decide('approved', 'Done'), 'main'), button('Reject', decide('rejected', 'Rejected. Nothing was changed.'))) : empty('An owner or adult decides this.'));
}

async function inbox(main, reload) {
  const [{ approvals }, queue] = await Promise.all([api('GET', '/api/approvals'), api('GET', '/api/review-queue')]);
  // Tags a document already has are stored as numbers.
  const { tags } = queue.suggestions.length ? await api('GET', '/api/history/filters').catch(() => ({ tags: [] })) : { tags: [] };
  const named = (value) => Array.isArray(value) ? value.map((one) => tags.find((tag) => tag.id === one)?.name || one) : value;
  const readable = (diff) => (diff || []).map((row) => row.field === 'tags' ? { ...row, before: named(row.before), after: named(row.after) } : row);
  const decide = (row, action, text) => async () => { await api('POST', `/api/review-queue/${row.id}`, { action }); say(text); await reload(); };
  put(main, 
    h('div', { className: 'row' }, h('h1', { className: 'grow' }, 'Inbox'), nav.role !== 'viewer' && button('Scan now', async () => {
      say('Scanning. This can take a while.');
      const done = await api('POST', '/api/scan/now', {});
      say(done.error ? `The scan stopped: ${done.error}` : `${done.stagedForReview || 0} new suggestions, ${done.failed || 0} failed`);
      await reload();
    })),
    h('section', { className: 'stack' }, h('h2', {}, 'Filing suggestions'), queue.suggestions.length ? queue.suggestions.map((row) => h('article', { className: 'card' },
      h('div', { className: 'row' }, thumb(row.document_id), h('div', { className: 'grow' }, h('h2', {}, row.title || `Document ${row.document_id}`), docLink(row.document_id, 'Open in Paperless'))),
      changes(readable(row.diff)), row.proposed_metadata?.unclear?.length > 0 && h('p', { className: 'warn' }, `Check by hand, not saved: ${row.proposed_metadata.unclear.join('; ')}`), row.last_error && h('p', { className: 'bad' }, row.last_error),
      queue.canMutate ? h('div', { className: 'row' }, button('Apply', decide(row, 'apply', 'Applied in Paperless'), 'main'), button('Reject', decide(row, 'reject', 'Rejected. The document stays as it is.'))) : empty('An owner or adult decides this.')))
      : empty(queue.reviewMode ? 'Nothing waits for review.' : 'Automatic mode is on, so new filing is applied without a review.')),
    h('section', { className: 'stack' }, h('h2', {}, 'Proposed by the assistant'), approvals.length ? approvals.map((entry) => approval(entry, reload)) : empty('No open proposals.')));
}

/* ---------- actions ---------- */

const STATUSES = [['suggested', 'Suggested'], ['open', 'Open'], ['waiting', 'Waiting'], ['done', 'Done'], ['dismissed', 'Dismissed']];
const PRIORITIES = [['low', 'Low'], ['normal', 'Normal'], ['high', 'High'], ['urgent', 'Urgent']];
const people = () => [['', 'Nobody'], ...nav.members.map((one) => [one.id, one.displayName])];

function actions(main, reload) {
  const id = location.pathname.split('/')[2];
  return id ? action(main, id, () => action(main, id)) : actionList(main, reload);
}
async function actionList(main, reload) {
  const { cases } = await api('GET', '/api/actions');
  const today = new Date().toLocaleDateString('sv');
  const card = (item) => h('a', { className: 'card', href: `/actions/${item.id}` }, h('div', { className: 'row' }, h('strong', { className: 'grow' }, item.title), h('span', { className: 'tag' }, Object.fromEntries(STATUSES)[item.status])),
    h('small', {}, [item.priority !== 'normal' && `${item.priority} priority`, item.assignee_name, item.step_count > 0 && `${item.completed_step_count} of ${item.step_count} steps`].filter(Boolean).join(' · '),
      item.dueAt && h('span', { className: item.dueAt < today && item.status !== 'done' ? 'bad' : '' }, ` Due ${item.dueAt.slice(0, 10)}`)));
  const live = cases.filter((item) => !['done', 'dismissed'].includes(item.status));
  const rest = cases.filter((item) => ['done', 'dismissed'].includes(item.status));
  put(main, h('h1', {}, 'Actions'),
    live.length ? h('div', { className: 'stack' }, live.map(card)) : empty('No open actions.'),
    nav.role !== 'viewer' && h('details', {}, h('summary', {}, 'New action'), form('Create', async (data) => {
      await api('POST', '/api/actions', { ...data, paperlessDocumentId: Number(data.paperlessDocumentId), dueAt: data.dueAt || null, assigneeMemberId: data.assigneeMemberId || null });
      await reload();
    }, field('Title', { name: 'title', required: true, maxLength: 240 }), h('div', { className: 'two' }, field('Paperless document number', { name: 'paperlessDocumentId', type: 'number', min: 1, required: true }), field('Due', { name: 'dueAt', type: 'date' }),
      select('Priority', 'priority', PRIORITIES, 'normal'), select('Assigned to', 'assigneeMemberId', people(), nav.currentMemberId)), field('Notes', { name: 'summary', rows: 3, maxLength: 2000 }))),
    rest.length > 0 && h('details', {}, h('summary', {}, `Finished (${rest.length})`), h('div', { className: 'stack' }, rest.map(card))));
}
async function action(main, id, again) {
  const reload = again || (() => action(main, id));
  const item = await api('GET', `/api/actions/${encodeURIComponent(id)}`);
  const patch = (path, body) => async () => { await api('PATCH', path, body); await reload(); };
  const write = nav.role !== 'viewer';
  put(main, h('a', { href: '/actions' }, 'All actions'), h('h1', {}, item.title),
    h('div', { className: 'row' }, thumb(item.paperlessDocumentId), h('div', { className: 'grow' }, h('p', {}, docLink(item.paperlessDocumentId)),
      h('p', { className: item.syncStatus === 'synced' ? 'good' : 'warn' }, item.syncStatus === 'synced' ? 'Saved in Paperless too' : `Not in Paperless yet${item.syncError ? `: ${item.syncError}` : ''}`)),
      write && button('Send to Paperless', async () => { await api('POST', `/api/actions/${id}/sync`, {}); await reload(); }),
      write && button('Take from Paperless', async () => { await api('POST', `/api/actions/${id}/sync?direction=pull`, {}); await reload(); })),
    write ? form('Save', async (data) => {
      await api('PATCH', `/api/actions/${id}`, { ...data, dueAt: data.dueAt || null, assigneeMemberId: data.assigneeMemberId || null });
      say('Saved');
      await reload();
    }, field('Title', { name: 'title', value: item.title, required: true, maxLength: 240 }), h('div', { className: 'two' }, select('Status', 'status', STATUSES, item.status), select('Priority', 'priority', PRIORITIES, item.priority),
      field('Due', { name: 'dueAt', type: 'date', value: (item.dueAt || '').slice(0, 10) }), select('Assigned to', 'assigneeMemberId', people(), item.assigneeMemberId || '')), field('Notes', { name: 'summary', rows: 3, value: item.summary || '', maxLength: 2000 })) : h('p', {}, item.summary),
    h('section', { className: 'stack' }, h('h2', {}, 'Steps'), item.steps.map((step) => h('div', { className: 'row' }, h('label', { className: 'check grow' },
      h('input', { type: 'checkbox', checked: step.status === 'done', disabled: !write, onchange: (event) => busy(event.target, patch(`/api/actions/${id}/steps/${step.id}`, { status: event.target.checked ? 'done' : 'open' })) }), step.title))),
    write && form('Add step', async (data) => { await api('POST', `/api/actions/${id}/steps`, data); await reload(); }, field('New step', { name: 'title', required: true, maxLength: 240 }))),
    h('details', {}, h('summary', {}, 'What happened'), h('ul', {}, item.events.map((event) => h('li', {}, `${when(event.created_at)}: ${event.event_type.replace(/[._]/g, ' ')}`)))));
}

/* ---------- history ---------- */

async function past(main, reload) {
  const params = new URLSearchParams(location.search);
  const start = Number(params.get('start')) || 0;
  const search = params.get('q') || '';
  const [page, failed, ignored] = await Promise.all([
    api('GET', `/api/history?draw=1&start=${start}&length=20&${new URLSearchParams({ 'search[value]': search })}`), api('GET', '/api/failures?limit=50'), api('GET', '/api/ignored?limit=50')]);
  const move = (next) => { history.pushState(null, '', `/history?${new URLSearchParams({ q: search, start: next })}`); return reload(); };
  const run = (path, text, method = 'POST') => async () => { await api(method, path, method === 'POST' ? {} : undefined); say(text); await reload(); };
  const write = nav.role !== 'viewer';
  put(main, h('h1', {}, 'History'),
    form('Search', async (data) => { history.pushState(null, '', `/history?${new URLSearchParams({ q: data.q })}`); await reload(); }, field('Title or correspondent', { name: 'q', type: 'search', value: search })),
    page.data.length ? page.data.map((row) => h('article', { className: 'card' },
      h('div', { className: 'row' }, h('strong', { className: 'grow' }, row.title), h('small', {}, when(row.created_at))),
      h('div', { className: 'row' }, h('span', { className: 'muted' }, row.correspondent), row.tags.map((tag) => h('span', { className: 'tag' }, tag.name)), docLink(row.document_id, 'Open in Paperless')),
      h('details', { ontoggle: async (event) => {
        const box = event.target.querySelector('div');
        if (!event.target.open || box.childNodes.length) return;
        try { box.append(changes((await api('GET', `/api/history/${row.document_id}/diff`)).diff)); } catch (error) { box.append(error.message); }
      } }, h('summary', {}, 'Changes'), h('div')),
      write && h('div', { className: 'row' }, button('Undo', async () => { if (confirm('Put back the title, tags and other details from before Tagvico?')) await run(`/api/history/${row.document_id}/restore`, 'The original details are back')(); }),
        button('Analyse again', run(`/api/history/${row.document_id}/rescan`, 'Queued for the next scan'))))) : empty(search ? 'Nothing found.' : 'Nothing filed yet.'),
    page.recordsFiltered > 20 && h('div', { className: 'row' }, start > 0 && button('Newer', () => move(Math.max(0, start - 20))), start + 20 < page.recordsFiltered && button('Older', () => move(start + 20))),
    failed.total > 0 && h('section', { className: 'stack' }, h('h2', {}, `Failed (${failed.total})`), failed.rows.map((row) => h('article', { className: 'card' }, h('strong', {}, row.title), h('p', { className: 'bad' }, row.last_error || row.failed_reason || ''),
      write && h('div', { className: 'row' }, button('Try again', run(`/api/failures/${row.document_id}/reset`, 'Queued for the next scan')), button('Ignore', run(`/api/failures/${row.document_id}/ignore`, 'Ignored')))))),
    h('section', { className: 'stack' }, h('h2', {}, 'Ignored documents'), ignored.rows.map((row) => h('div', { className: 'row' }, h('span', { className: 'grow' }, row.title, h('small', {}, ` ${row.reason || ''}`)), write && button('Stop ignoring', run(`/api/ignored/${row.document_id}`, 'Queued for the next scan', 'DELETE')))),
      write && h('details', {}, h('summary', {}, 'Ignore a document'), form('Ignore', async (data) => { await api('POST', '/api/ignored', { documentId: Number(data.id), reason: data.reason }); await reload(); }, field('Paperless document number', { name: 'id', type: 'number', min: 1, required: true }), field('Reason', { name: 'reason' })))));
}

/* ---------- household ---------- */

async function household(main, again) {
  nav = await api('GET', '/api/navigation/household');
  const owner = nav.role === 'owner';
  const roles = [['adult', 'Adult'], ['member', 'Member'], ['viewer', 'Viewer']];
  put(main, h('h1', {}, nav.household.name || 'Household'), empty('Owners and adults approve changes. Members can plan actions. Viewers only read.'),
    nav.members.map((one) => h('section', { className: 'card' }, h('div', { className: 'row' }, h('h2', { className: 'grow' }, one.displayName), h('span', { className: 'tag' }, one.role), h('small', {}, `${one.openCount} open`)),
      h('small', {}, one.paperlessConfigured ? 'Uses their own Paperless token' : 'Uses the shared Paperless token'),
      (owner || one.id === nav.currentMemberId) && h('details', {}, h('summary', {}, 'Own Paperless token'), form('Save token', async (data) => { await api('PUT', `/api/household/members/${one.id}/paperless`, data.token ? { token: data.token } : { removeToken: true }); say(data.token ? 'Token saved' : 'Token removed'); await again(); },
        field('API token', { name: 'token', type: 'password', autocomplete: 'off' }, 'Leave empty to go back to the shared token.'))),
      owner && one.role !== 'owner' && h('div', { className: 'row' }, roles.filter(([key]) => key !== one.role).map(([key, text]) => button(`Make ${text.toLowerCase()}`, async () => { await api('PATCH', `/api/household/members/${one.id}`, { role: key }); await again(); })),
        button('Remove', async () => { if (confirm(`Remove ${one.displayName}?`)) { await api('DELETE', `/api/household/members/${one.id}`); await again(); } }, 'danger')))),
    owner && h('section', { className: 'card' }, h('h2', {}, 'Add a person'), form('Add', async (data) => { await api('POST', '/api/household/members', data); await again(); }, field('Name', { name: 'displayName', required: true, maxLength: 80 }), select('Role', 'role', roles, 'member'))));
}

/* ---------- settings ---------- */

async function settings(main, again) {
  const now = await api('GET', '/api/settings/v3');
  const save = async (patch) => { await api('PATCH', '/api/settings/v3', { revision: now.revision, patch }); say('Saved'); await again(); };
  const flags = (data, names) => Object.fromEntries(names.map((name) => [name, data[name] === 'on']));
  const part = (title, text, ...body) => h('section', { className: 'card' }, h('h2', {}, title), text && empty(text), body);

  const values = h('div', { className: 'stack' });
  const pick = select('Provider', 'provider', now.ai.providers.map((entry) => [entry.instanceId, entry.available ? entry.name : `${entry.name} (not in the Blood version yet)`]), now.ai.activeProviderInstanceId);
  const entry = () => now.ai.providers.find((one) => one.instanceId === pick.querySelector('select').value);
  const draw = () => {
    const one = entry();
    put(values, ...(one.available ? [providerFields(one), modelField(one, one.instanceId === now.ai.activeProviderInstanceId ? now.ai.activeModelId : ''), h('div', {}, button('Load models', async () => {
      const { models } = await api('GET', `/api/providers/${one.instanceId}/models`);
      put(document.getElementById('models'), ...models.map((model) => h('option', { value: model.id }, model.name)));
      say(`${models.length} models found. Type to choose one.`);
    }))].flat(Infinity) : [empty(one.description)]));
  };
  pick.addEventListener('change', draw);
  draw();
  const a = now.automation;
  const t = now.tags;
  const key = now.security.apiKey;
  put(main, h('h1', {}, 'Settings'),
    part('AI model', 'Document text goes to the provider you choose here.', form('Save', async (data) => {
      const one = entry();
      if (!one.available) throw new Error('This provider is not available in the Blood version yet.');
      await save({ provider: { instanceId: one.instanceId, values: Object.fromEntries(one.fields.map((f) => [f.key, data[`provider.${f.key}`]])) }, ai: { activeProviderInstanceId: one.instanceId, activeModelId: data.model } });
    }, pick, values)),
    part('Automation', null, form('Save', (data) => save({ automation: { ...flags(data, ['automaticProcessing', 'useExistingData', 'assignCustomFields']), writeMode: data.writeMode, scanInterval: data.scanInterval, customPrompt: data.customPrompt } }),
      check('Scan for new documents on a schedule', 'automaticProcessing', a.automaticProcessing), field('Schedule', { name: 'scanInterval', value: a.scanInterval, required: true }, 'A cron expression in UTC. */30 * * * * means every 30 minutes.'),
      select('When a suggestion is ready', 'writeMode', [['review', 'Review first'], ['automatic', 'Apply without asking']], a.writeMode), check('Show existing tags and names to the AI', 'useExistingData', a.useExistingData), check('Fill in custom fields', 'assignCustomFields', a.assignCustomFields),
      field('Your own instructions', { name: 'customPrompt', rows: 5, value: a.customPrompt, maxLength: 20000 }))),
    part('What Tagvico fills in', null, form('Save', (data) => save({ tags: { ...flags(data, ['assignTitle', 'assignTags', 'assignCorrespondents', 'assignDocumentType', 'restrictToExistingTags', 'restrictToExistingCorrespondents', 'restrictToExistingDocumentTypes', 'addProcessedTag']),
      maximumPerDocument: Number(data.maximumPerDocument), processedTagName: data.processedTagName, triggerTags: data.triggerTags.split(',').map((name) => name.trim()).filter(Boolean) } }),
    h('div', { className: 'two' }, check('Title', 'assignTitle', t.assignTitle), check('Tags', 'assignTags', t.assignTags), check('Correspondent', 'assignCorrespondents', t.assignCorrespondents), check('Document type', 'assignDocumentType', t.assignDocumentType),
      check('Only existing tags', 'restrictToExistingTags', t.restrictToExistingTags), check('Only existing correspondents', 'restrictToExistingCorrespondents', t.restrictToExistingCorrespondents), check('Only existing document types', 'restrictToExistingDocumentTypes', t.restrictToExistingDocumentTypes), check('Mark processed documents with a tag', 'addProcessedTag', t.addProcessedTag)),
    h('div', { className: 'two' }, field('Tags per document', { name: 'maximumPerDocument', type: 'number', min: 1, max: 10, value: t.maximumPerDocument, required: true }), field('Name of that tag', { name: 'processedTagName', value: t.processedTagName, required: true })),
    field('Only process documents with these tags', { name: 'triggerTags', value: t.triggerTags.join(', ') }, 'Separate names with commas. Empty means every document.')),
    empty(t.controlled ? `Tag groups are on with ${t.vocabularySize} allowed tags. Edit the groups in the current version.` : 'Tag groups are off. They can be edited in the current version and are respected here.')),
    part('Paperless-ngx', null, form('Save', async (data) => {
      await save({ paperless: { baseUrl: data.baseUrl, publicUrl: data.publicUrl, username: data.username, token: data.token } });
      // Another address may open the question whether it is the same Paperless, at the top.
      await frame();
      if (document.querySelector('.sole')) window.scrollTo(0, 0);
    },
      field('Address', { name: 'baseUrl', type: 'url', value: now.paperless.baseUrl, required: true }), field('Address for links in your browser', { name: 'publicUrl', type: 'url', value: now.paperless.publicUrl }), field('Username', { name: 'username', value: now.paperless.username }),
      field('API token', { name: 'token', type: 'password', autocomplete: 'off', placeholder: now.paperless.token.configured ? 'Saved. Leave empty to keep it.' : '' })),
    h('div', {}, button('Test connection', async () => say((await api('POST', '/api/paperless/test', {})).message)))),
    part('API key for scripts', !key.retired ? 'Scripts send it as x-api-key to scan and read the history.'
      : `The key was made for an earlier Paperless, so it is refused. ${key.fromEnvironment ? 'It comes from the container: set a new API_KEY there and restart Tagvico.' : 'Enter a new one, also where it is used.'}`,
    !(key.retired && key.fromEnvironment) && form('Save', (data) => save({ security: { apiKey: data.apiKey } }), field('New key', { name: 'apiKey', type: 'password', minLength: 32, autocomplete: 'off', required: true, placeholder: key.configured && !key.retired ? 'A key is saved' : '' }))),
    part('About', null, h('p', {}, `Tagvico ${now.diagnostics.version}`), empty('Telegram, Discord, OCR, manual processing, tag clean-up and several providers are not in the Blood version yet. To go back, run scripts/switch-version.sh node. Your data stays.')));
}

/* ---------- start ---------- */

const start = { setup, login }[location.pathname.split('/')[1]] || frame;
window.addEventListener('popstate', () => { frame().catch(() => {}); });
Promise.resolve(start()).catch((error) => put(app, h('div', { className: 'center' }, stamp(), h('p', { className: 'bad', role: 'alert' }, error.message))));
