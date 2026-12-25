import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toChatGPTBody } from '../src/chatgpt/passthrough.mjs';
import { chatToChatGPTResponses } from '../src/chatgpt/from-chat.mjs';
import { validateChat } from '../src/standard/chat-schema.mjs';
import { validateResponses } from '../src/standard/responses-schema.mjs';

// Each fixture pairs a standard client request with the exact body the gateway sends to auth for
// a ChatGPT route. This test pins the gateway side; auth/internal/drivers/siwc_contract_test.go
// checks that auth accepts every chatgpt_body, so the two sides cannot drift apart unnoticed.
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'testdata', 'chatgpt-requests');
const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort();

test('ChatGPT contract fixtures exist', () => {
  assert.ok(files.length >= 8, `expected contract fixtures in ${dir}`);
});

for (const file of files) {
  test(`ChatGPT contract: ${file}`, () => {
    const fixture = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    const request = structuredClone(fixture.request);
    const upstreamModel = request.model.replace(/^chatgpt\//, '');
    let body;
    if (fixture.endpoint === 'chat') {
      body = chatToChatGPTResponses(validateChat(request), { upstreamModel, canonicalModel: request.model, clientKey: 'contract-test-key-0123456789' });
    } else {
      assert.equal(fixture.endpoint, 'responses');
      validateResponses(structuredClone(request));
      body = toChatGPTBody(request, upstreamModel);
    }
    assert.deepEqual(body, fixture.chatgpt_body);
  });
}
