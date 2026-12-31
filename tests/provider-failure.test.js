const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyProviderFailure, requestedWaitMs, analysisFailure } = require('../dist/services/providerFailure');

const withStatus = (key, status) => Object.assign(new Error('Provider error'), { [key]: status });

test('provider problems are told apart from document problems', () => {
  for (const status of [401, 402, 404, 410]) assert.equal(classifyProviderFailure(withStatus('status', status)), 'rejected', String(status));
  for (const status of [403, 429, 500, 503, 529]) assert.equal(classifyProviderFailure(withStatus('statusCode', status)), 'unavailable', String(status));
  assert.equal(classifyProviderFailure(withStatus('status', 400)), 'document');
  assert.equal(classifyProviderFailure(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })), 'unavailable');
  assert.equal(classifyProviderFailure(new Error('Invalid response structure: missing tags array')), 'document');
  assert.equal(classifyProviderFailure(new Error('TypeSafe API returned HTTP 429')), 'unavailable');
  assert.equal(classifyProviderFailure(new Error('GitHub Copilot provider: not signed in')), 'rejected');
});

test('the reason survives the way through a provider service', () => {
  const original = Object.assign(new Error('Too many requests'), { status: 429, headers: { 'retry-after': '7' } });
  const failure = analysisFailure(original, 'ChatGPT plan');
  assert.equal(failure.error, 'ChatGPT plan: Too many requests');
  const wrapped = new Error('Document analysis failed', { cause: failure.cause });
  assert.equal(classifyProviderFailure(wrapped), 'unavailable');
  assert.equal(requestedWaitMs(wrapped), 7000);
  assert.equal(requestedWaitMs(new Error('none')), null);
});
