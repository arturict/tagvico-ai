'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const setupService = require('../dist/services/setupService');

test('Ollama setup accepts only a verified tool call from the selected model', async (t) => {
  const originalPost = axios.post;
  t.after(() => {
    axios.post = originalPost;
  });

  let captured;
  axios.post = async (...args) => {
    captured = args;
    return {
      data: {
        message: {
          tool_calls: [{
            function: {
              name: 'confirm_tagvico_tool_support',
              arguments: { supported: true }
            }
          }]
        }
      }
    };
  };

  assert.equal(
    await setupService.validateOllamaConfig(
      'https://ollama.example/',
      'qwen3.5:9b',
      'cloud-token'
    ),
    true
  );
  assert.equal(captured[0], 'https://ollama.example/api/chat');
  assert.equal(captured[1].model, 'qwen3.5:9b');
  assert.equal(captured[1].tools[0].function.name, 'confirm_tagvico_tool_support');
  assert.equal(captured[1].tools[0].function.parameters.additionalProperties, false);
  assert.equal(captured[1].stream, false);
  assert.equal(captured[1].think, false, 'reasoning models must answer with the tool call, not thinking');
  assert.ok(captured[2].timeout >= 60_000, 'a cold local model load must not fail setup');
  assert.equal(captured[2].headers.Authorization, 'Bearer cloud-token');

  axios.post = async () => ({
    data: {
      message: {
        tool_calls: [{
          function: {
            name: 'confirm_tagvico_tool_support',
            arguments: { supported: false }
          }
        }]
      }
    }
  });
  assert.equal(
    await setupService.validateOllamaConfig('http://ollama.internal:11434', 'broken-tools'),
    false
  );
});

/** Answers every request of the OpenAI SDK and keeps what was sent. */
function captureFetch(t, answer) {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return Response.json(answer);
  };
  t.after(() => { global.fetch = originalFetch; });
  return requests;
}
const TOOL = 'confirm_tagvico_tool_support';
const chatAnswer = { choices: [{ message: { tool_calls: [{ function: { name: TOOL, arguments: '{"supported":true}' } }] } }] };

test('OpenAI setup checks a model on the API its tools work on', async (t) => {
  const requests = captureFetch(t, {
    ...chatAnswer,
    output: [{ type: 'function_call', name: TOOL, arguments: '{"supported":true}' }]
  });
  assert.equal(await setupService.validateOpenAIConfig('test-key', 'gpt-6-luna'), true);
  assert.match(requests[0].url, /\/chat\/completions$/);
  assert.equal(requests[0].body.reasoning_effort, 'none');

  assert.equal(await setupService.validateOpenAIConfig('test-key', 'gpt-6.2-sol'), true);
  assert.match(requests[1].url, /\/responses$/);
  assert.deepEqual(requests[1].body.reasoning, { effort: 'low' });
  assert.equal(requests[1].body.store, false);
  assert.equal(requests[1].body.tools[0].name, TOOL);
});

test('OpenCode requests carry the session header, other endpoints do not', async (t) => {
  const requests = captureFetch(t, chatAnswer);
  assert.equal(await setupService.validateCustomConfig('https://opencode.ai/zen/go/v1', 'test-key', 'glm-5.3-flash'), true);
  assert.ok(requests[0].headers.get('x-opencode-session'));
  assert.match(requests[0].headers.get('user-agent'), /^tagvico\/\d/);

  assert.equal(await setupService.validateCustomConfig('http://proxy.internal/v1', 'test-key', 'any-model'), true);
  assert.equal(requests[1].headers.get('x-opencode-session'), null);
  assert.equal((await setupService.validateCustomConfig('https://opencode.ai.example.test/v1', 'k', 'm')), true);
  assert.equal(requests[2].headers.get('x-opencode-session'), null, 'a look-alike host is not OpenCode');
});
