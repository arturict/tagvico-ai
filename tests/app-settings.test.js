'use strict';

// Settings from older versions: what the Settings page shows is what runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./fixtures/app');

const settingsOf = async (app) => (await app.call('/api/settings/v3')).json;

test('DRY_RUN=false alone means automatic, in Settings and for the scan', async (t) => {
  const app = await startApp({ settings: { DRY_RUN: 'false' } });
  t.after(() => app.close());
  app.paperless.addDocument({ id: 1, title: 'Old', content: 'Synthetic invoice text that is long enough.' });
  const { automation } = await settingsOf(app);
  assert.equal(automation.writeMode, 'automatic');
  const { json } = await app.api('/api/scan/now', {});
  assert.equal(json.processed, 1);
  assert.equal(json.stagedForReview, 0);
});

test('a saved AI_MODEL alone is the model that Settings shows and the scan uses', async (t) => {
  for (const [settings, provider] of [
    [{ AI_PROVIDER: 'compatible', COMPATIBLE_MODEL: '', AI_MODEL: 'saved-long-ago' }, 'compatible'],
    [{ AI_PROVIDER: 'ollama', OLLAMA_MODEL: '', AI_MODEL: 'saved-long-ago' }, 'ollama']
  ]) {
    const app = await startApp({ settings });
    t.after(() => app.close());
    app.paperless.addDocument({ id: 1, title: 'Old', content: 'Synthetic invoice text that is long enough.' });
    const { ai } = await settingsOf(app);
    assert.equal(ai.activeProviderInstanceId, provider);
    assert.equal(ai.activeModelId, 'saved-long-ago');
    const { json } = await app.api('/api/scan/now', {});
    assert.equal(json.stagedForReview, 1, app.log().slice(-1500));
    assert.equal(app.ai.requests.at(-1).model, 'saved-long-ago');
  }
});

test('sign-ins at the same moment do not get past the limit of ten wrong passwords', async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  // A cheap hash keeps the test quick; the route does not know the difference.
  const hash = require('bcryptjs').hashSync('correct horse', 4);
  app.database((db) => db.prepare('UPDATE users SET password = ? WHERE id = 1').run(hash));
  const signIn = (password, username = 'owner') => app.call('/api/auth/login', { username, password });
  const attempts = await Promise.all(Array.from({ length: 18 }, () => signIn('wrong')));
  const count = (status) => attempts.filter((attempt) => attempt.status === status).length;
  assert.deepEqual([count(401), count(429)], [10, 8]);
  assert.equal((await signIn('correct horse')).status, 429);
  assert.equal((await signIn('wrong', 'somebody-else')).status, 401);
});
