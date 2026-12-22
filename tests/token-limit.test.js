'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { calculateTokens, truncateToTokenLimit } = require('../dist/services/serviceUtils');

test('truncating a long document for an OpenAI model returns clean text', async () => {
  const text = 'Zürich Rechnung 😀 汉字 '.repeat(200);
  const complete = [...text];
  for (const limit of [50, 51, 52, 53, 54, 55, 56, 57, 58]) {
    const truncated = await truncateToTokenLimit(text, limit, 'gpt-4o-mini');
    assert.equal(typeof truncated, 'string');
    assert.ok(truncated.length > 0 && text.startsWith(truncated), `limit ${limit} must keep a clean prefix`);
    assert.deepEqual([...truncated], complete.slice(0, [...truncated].length), `limit ${limit} must not split a character`);
    assert.ok(await calculateTokens(truncated, 'gpt-4o-mini') <= limit);
  }
});
