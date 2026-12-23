import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResponses } from '../src/standard/responses-schema.mjs';
import { geminiTools, selectParts } from '../src/gemini/tools.mjs';
import { validateChat } from '../src/standard/chat-schema.mjs';
import { responsesToGemini } from '../src/gemini/from-responses.mjs';
import { chatToGemini } from '../src/gemini/from-chat.mjs';

const fn = name => ({ type: 'function', name });
const search = { type: 'web_search' };
const code = { type: 'code_interpreter' };
const lookup = fn('lookup');
const map = fields => geminiTools(validateResponses({ model: 'google/test', input: 'hello', ...fields }));

test('Gemini tool names are stable, reversible, bounded and unique', () => {
  const namespace = 'n'.repeat(64);
  const name = 'x'.repeat(64);
  const tools = [fn('-read'), fn('_-read'), fn('9test'), { type: 'namespace', name: 'fs', tools: [fn('read')] },
    { type: 'namespace', name: namespace, tools: [fn(name)] }];
  const a = map({ tools });
  const b = map({ tools: tools.toReversed() });
  assert.deepEqual(a.names, b.names);
  assert.equal(a.byName.size, 5);
  assert.equal(a.names.get('9test'), '_9test');
  assert.equal(a.names.get('_-read'), '_-read');
  assert.equal(a.byName.get('fs.read').namespace, 'fs');
  for (const [wire, original] of a.byName) {
    assert.match(wire, /^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/);
    assert.deepEqual(b.byName.get(wire), original);
  }
  assert.throws(() => map({ tools: [lookup, lookup] }), { param: 'tools' });
});

test('Gemini AUTO filters declarations, ANY can include allowedFunctionNames', () => {
  const tools = [lookup, fn('other'), search];
  const choice = { type: 'allowed_tools', tools: [lookup], mode: 'auto' };
  const auto = map({ tools, tool_choice: choice });
  assert.deepEqual(auto.request.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
  assert.deepEqual(auto.request.tools, [{ functionDeclarations: [{ name: 'lookup' }] }]);
  const forced = map({ tools, tool_choice: lookup });
  assert.deepEqual(forced.request.toolConfig.functionCallingConfig, { mode: 'ANY', allowedFunctionNames: ['lookup'] });
  assert.equal(map({ tools }).request.toolConfig.includeServerSideToolInvocations, true);
  assert.deepEqual(map({ tools, tool_choice: 'none' }).request, {});
  assert.throws(() => map({ tools, tool_choice: fn('missing') }), { param: 'tool_choice' });
});

test('max_tool_calls depends on the active built-ins after updates and selection', () => {
  const tools = [lookup, search];
  for (const selected of [[search], [code], [lookup, code], tools]) {
    assert.throws(() => map({ tools: selected, max_tool_calls: 1 }),
      { code: 'unsupported_parameter', param: 'max_tool_calls', status: 400 });
  }
  assert.deepEqual(map({ tools, max_tool_calls: 1, tool_choice: 'none' }).request, {});
  assert.equal(map({ tools, max_tool_calls: 1, tool_choice: lookup }).byName.size, 1);
  const input = [{ type: 'configuration_update', tools: { remove: [search] } }, { role: 'user', content: 'hello' }];
  const result = map({ tools, input, max_tool_calls: 1 });
  assert.equal(result.serial, false);
  assert.deepEqual(result.request, map({ tools: [lookup] }).request);
  input.push({ type: 'configuration_update', tools: { add: [{ reference: search }] } });
  assert.throws(() => map({ tools, input, max_tool_calls: 1 }), { param: 'max_tool_calls' });
});

test('serial policy delivers the first signed call only, independent of chunk boundaries', () => {
  const config = map({ tools: [lookup], parallel_tool_calls: false });
  assert.match(config.instruction, /one function call/);
  const calls = ['A', 'B', 'C'].map(key => ({ functionCall: { name: 'lookup', args: { key } } }));
  calls[0].thoughtSignature = 'signed';
  const text = { text: 'answer' };
  for (const batch of [[calls], [calls.slice(0, 1), calls.slice(1)], calls.map(call => [call])]) {
    const filter = selectParts(config.serial);
    assert.deepEqual([[], ...batch, [text]].flatMap(filter), [calls[0], text]);
    assert.deepEqual(batch.flatMap(selectParts(false)), calls);
  }
  assert.equal(map({ tools: [lookup], parallel_tool_calls: false, tool_choice: 'none' }).instruction, undefined);
});

test('custom tool grammar and user-provided function schemas survive declaration conversion', () => {
  const schema = { type: 'object', properties: { x: { anyOf: [{ type: 'string' }, { type: 'number' }] } } };
  const grammar = { type: 'grammar', syntax: 'regex', definition: 'a+b' };
  const result = map({ tools: [{ ...lookup, parameters: schema }, { type: 'custom', name: 'write', format: grammar }] });
  const [a, b] = result.request.tools[0].functionDeclarations;
  assert.deepEqual(a.parametersJsonSchema, schema);
  assert.ok(b.description.includes(JSON.stringify(grammar)));
  assert.deepEqual(b.parametersJsonSchema.required, ['input']);
});

test('built-ins are deduplicated and wireName resolves removed historical tools consistently', () => {
  const result = map({ tools: [search, { type: 'web_search_preview' }, code, code, lookup] });
  assert.deepEqual(result.request.tools.slice(0, 2), [{ googleSearch: {} }, { codeExecution: {} }]);
  assert.equal(result.wireName('lookup'), 'lookup');
  assert.equal(result.wireName('9old', 'ns'), 'ns.9old');
  const longWire = result.wireName('a'.repeat(64), 'b'.repeat(64));
  assert.match(longWire, /^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/);
  assert.equal(result.wireName('a'.repeat(64), 'b'.repeat(64)), longWire);
  assert.equal(result.wireName('-removed'), '_-removed');
});

test('Gemini rejects what it cannot honor: forced built-in tools and non-default verbosity', () => {
  const unsupported = param => ({ status: 400, code: 'unsupported_parameter', param });
  // Built-in tools cannot be forced; functions still map to ANY.
  for (const tool_choice of ['required', { type: 'web_search' }, { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] }]) {
    assert.throws(() => map({ tools: [search, code], tool_choice }), unsupported('tool_choice'), JSON.stringify(tool_choice));
  }
  assert.equal(map({ tools: [search, lookup], tool_choice: 'required' }).request.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.deepEqual(map({ tools: [search], tool_choice: 'auto' }).request.tools, [{ googleSearch: {} }]);

  // Verbosity: the default is honored by omission; other values are rejected on both APIs.
  const opts = { canonicalModel: 'google/gemini-4-helium', protocol: 'ai-studio', clientKey: 'k' };
  const responses = verbosity => responsesToGemini(validateResponses({ model: 'm', input: 'hi', ...(verbosity ? { text: { verbosity } } : {}) }), opts).request;
  const chat = verbosity => chatToGemini(validateChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...(verbosity ? { verbosity } : {}) }), opts).request;
  assert.deepEqual(responses('medium'), responses());
  assert.deepEqual(chat('medium'), chat());
  for (const verbosity of ['low', 'high']) {
    assert.throws(() => responses(verbosity), unsupported('text.verbosity'));
    assert.throws(() => chat(verbosity), unsupported('verbosity'));
  }
});
