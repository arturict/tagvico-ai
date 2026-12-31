const test = require('node:test');
const assert = require('node:assert/strict');
const { startRuntime } = require('./fixtures/runtime');

const TEXT = 'Synthetic invoice text that is long enough to be analyzed.';
let runtime;
let filing;
test.before(async () => {
  runtime = await startRuntime({
    env: { ACTIVATE_CUSTOM_FIELDS: 'yes', SYSTEM_PROMPT: 'Choose from: [%RESTRICTED_TAGS%] and [%RESTRICTED_CORRESPONDENTS%].' },
    reply: () => ({ title: 'Synthetic invoice', tags: [], correspondent: '', document_type: '', language: 'en', custom_fields: {}, ...filing })
  });
});
test.after(() => runtime.close());

test('a failed read of the custom fields stops the approval instead of emptying them', async () => {
  const { paperless, load, pipeline } = runtime;
  const review = load('services/reviewService.js');
  const kept = paperless.add('custom_fields', { name: 'Contract', data_type: 'string', extra_data: {} });
  const amount = paperless.add('custom_fields', { name: 'Amount', data_type: 'float', extra_data: {} });
  paperless.addDocument({ id: 1, title: 'Scan', content: TEXT, custom_fields: [{ field: kept.id, value: 'keep me' }] });
  filing = { custom_fields: { 0: { field_name: 'Amount', value: '12.5' } } };
  await pipeline.runScan('manual');
  const [suggestion] = await review.listPendingSuggestions(10);

  // The first read of the document fails for good, everything after it works.
  paperless.fail('GET /api/documents/1/', 500, 1);
  const refused = await review.applySuggestion(suggestion.id, 'tester');
  assert.equal(refused.ok, false);
  assert.deepEqual(paperless.document(1).custom_fields, [{ field: kept.id, value: 'keep me' }]);
  assert.equal(paperless.requests.filter((entry) => entry.method === 'PATCH').length, 0);

  assert.equal((await review.listPendingSuggestions(10)).length, 1, 'the suggestion can be approved again');
  assert.equal((await review.applySuggestion(suggestion.id, 'tester')).ok, true);
  assert.deepEqual(
    paperless.document(1).custom_fields.map(({ field, value }) => [field, value]).sort(),
    [[kept.id, 'keep me'], [amount.id, 12.5]].sort()
  );
});

test('a date is read as written or left out, never made up', () => {
  const { load } = runtime;
  const paperless = load('services/paperlessService.js');
  const { parseLocalizedDate } = load('services/ocrNormalizer.js');
  for (const [text, date] of [
    ['31 August 2026', '2026-08-31'], ['31st August 2026', '2026-08-31'], ['August 31, 2026', '2026-08-31'],
    ['31. Dez. 2026', '2026-12-31'], ['1er août 2026', '2026-08-01'], ['31.08.2026', '2026-08-31'],
    ['08/31/2026', '2026-08-31'], ['August 2026', null], ['2026-08', null], ['2026', null], ['08/09/2026', null], ['03.13.2026', null], ['2026-08-31 to 2026-09-01', null], ['2026-08-31T23:30:00+02:00', '2026-08-31'],
    ['31 February 2026', null], ['2026-02-31', null], ['Invoice 2026', null], ['31 Foo 2026', null],
    ['Ju 2026', null], ['Jui 2026', null], ['soon', null], ['', null]
  ]) {
    assert.equal(parseLocalizedDate(text), date, text);
    assert.equal(paperless.normalizeDocumentDate(text), date, text);
  }
  assert.equal(paperless.normalizeDocumentDate(null), null);
});

test('an unreadable date keeps the one the document has', async () => {
  const { paperless, load } = runtime;
  paperless.addDocument({ id: 2, title: 'Scan', content: TEXT, created: '2026-05-04' });
  const service = load('services/paperlessService.js');
  await service.changeDocument(2, () => service.writable({ title: 'New', created: 'sometime in summer' }));
  assert.equal(paperless.document(2).title, 'New');
  assert.equal(paperless.document(2).created, '2026-05-04');
});

test('only a clear DRY_RUN=no writes without approval', () => {
  const review = runtime.load('services/reviewService.js');
  try {
    for (const [value, mode] of [
      ['', 'review'], ['  ', 'review'], ['ture', 'review'], ['true', 'review'], ['1', 'review'],
      ['false', 'automatic'], ['0', 'automatic'], ['no', 'automatic']
    ]) {
      process.env.DRY_RUN = value;
      assert.equal(review.getWriteMode(), mode, `DRY_RUN="${value}"`);
    }
    assert.equal(review.writeReviewConfig({ DRY_RUN: '' }).WRITE_MODE, 'review');
  } finally {
    delete process.env.DRY_RUN;
  }
});

test('the placeholders in a prompt become the names from Paperless', async () => {
  const { paperless, ai, load, pipeline } = runtime;
  paperless.add('tags', { name: 'Insurance' });
  paperless.add('correspondents', { name: 'Synthetic Energy' });
  load('services/paperlessService.js').lastTagRefresh = 0;
  paperless.addDocument({ id: 3, title: 'Scan', content: TEXT });
  filing = {};
  ai.requests.length = 0;
  await pipeline.runScan('manual');
  assert.match(JSON.stringify(ai.requests.at(-1).messages), /Choose from: \[Insurance\] and \[Synthetic Energy\]\./);
});

test('a recorded tag keeps its own id when another one is skipped', async () => {
  const { paperless, load, dataDirectory } = runtime;
  Object.assign(process.env, {
    CONTROLLED_TAGGING_ENABLED: 'yes',
    TAG_GROUPS_JSON: JSON.stringify([{ id: 'other', enabled: true, tags: ['Missing', 'Tax'] }])
  });
  try {
    const tax = paperless.add('tags', { name: 'Tax' });
    load('services/paperlessService.js').lastTagRefresh = 0;
    const result = await load('services/controlledTaggingService.js').processSuggestions(3, ['Missing', 'Tax']);
    assert.deepEqual(result.tagIds, [tax.id]);
    const db = new (require('better-sqlite3'))(require('node:path').join(dataDirectory, 'documents.db'), { readonly: true });
    const rows = db.prepare('SELECT normalized_name, tag_id FROM tag_ai_assignments WHERE document_id = 3').all();
    db.close();
    assert.deepEqual(rows, [{ normalized_name: 'tax', tag_id: tax.id }]);
  } finally {
    delete process.env.CONTROLLED_TAGGING_ENABLED;
    delete process.env.TAG_GROUPS_JSON;
  }
});

test('signing in takes the same work whether or not the username exists', async () => {
  const bcrypt = require('bcryptjs');
  const { hashPassword, passwordChecksBusy, passwordMatches } = runtime.load('services/passwordService.js');
  const stored = bcrypt.hashSync('right password', 4);
  assert.equal(await passwordMatches('right password', stored), true);
  assert.equal(await passwordMatches('wrong password', stored), false);

  // A real check takes seconds, so from here on only its cost is recorded.
  const { compare, hash } = bcrypt;
  const checks = [];
  let running = 0;
  bcrypt.hash = async (_password, cost) => cost;
  bcrypt.compare = async (_password, value) => {
    checks.push(bcrypt.getRounds(value));
    running += 1;
    assert.equal(running, 1, 'checks run one after the other');
    await new Promise((resolve) => setImmediate(resolve));
    running -= 1;
    return true;
  };
  try {
    const cost = await hashPassword('x');
    assert.equal(cost, 15);
    assert.equal(await passwordMatches('anything', undefined), false, 'an unknown name never signs in');
    assert.deepEqual(checks, [cost], 'an unknown name must cost as much as a real one');
    const many = Array.from({ length: 20 }, () => passwordMatches('x', undefined));
    assert.equal(passwordChecksBusy(), true);
    await Promise.all(many);
    assert.equal(passwordChecksBusy(), false);
  } finally {
    Object.assign(bcrypt, { compare, hash });
  }
  const route = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/app/api/auth/login/route.ts'), 'utf8');
  assert.match(route, /passwordMatches\(password, user\?\.password\)/);
  assert.doesNotMatch(route, /bcrypt/);
});
