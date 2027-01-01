const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const batchService = require('../dist/services/openaiBatchService');
const { normalizeProcessingMode } = require('../dist/services/processingMode');

test('processing modes fall back according to provider capabilities', () => {
  assert.equal(normalizeProcessingMode('flex', 'openai'), 'flex');
  assert.equal(normalizeProcessingMode('batch', 'openai'), 'batch');
  assert.equal(normalizeProcessingMode('batch', 'openrouter'), 'standard');
  assert.equal(normalizeProcessingMode('batch', 'codex'), 'standard');
});

test('OpenAI requests from one scan share a batch', async () => {
  let inputLines = [];
  const client = {
    files: {
      async create({ file }) {
        inputLines = fs.readFileSync(file.path, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
        return { id: 'file-input' };
      },
      async content() {
        return { async text() {
          return inputLines.map((line) => JSON.stringify({ custom_id: line.custom_id, response: {
            status_code: 200, body: { choices: [{ message: { content: '{"tags":[],"correspondent":"Test"}' } }], usage: {} }
          } })).join('\n');
        } };
      }
    },
    batches: {
      async create() { return { id: 'batch-test', status: 'completed', output_file_id: 'file-output' }; },
      async retrieve() { throw new Error('completed batches should not be polled'); }
    }
  };
  const { forModel } = require('../dist/services/modelGate');
  const results = await forModel(() => Promise.all([
    batchService.enqueue(client, { model: 'gpt-test', messages: [{ role: 'user', content: 'one' }] }),
    batchService.enqueue(client, { model: 'gpt-test', messages: [{ role: 'user', content: 'two' }] })
  ]));
  assert.equal(inputLines.length, 2);
  assert.equal(results.every((result) => result.choices[0].message.content.includes('Test')), true);
});
