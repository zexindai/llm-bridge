import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogs, CATALOG_TTL_MS, CATALOG_RETRY_MS } from '../src/catalogs.mjs';

test('catalogs share one in-flight fetch, cache for the TTL, refresh in the background and back off on failure', async () => {
  let clock = 0;
  let calls = 0;
  let fail = false;
  let release;
  const authTransport = { listModels: () => {
    calls++;
    if (fail) return Promise.reject(Object.assign(new Error('down'), { code: 'model_catalog_unavailable' }));
    return new Promise(resolve => { release = () => resolve([{ slug: `m${calls}`, display_name: `M${calls}` }, null, { slug: '' }]); });
  } };
  const logs = [];
  const catalogs = createCatalogs({ now: () => clock });
  const get = () => catalogs.catalogFor('slot', authTransport, { log: e => logs.push(e) });

  // Concurrent cold requests share one fetch; invalid items are dropped.
  const a = get(); const b = get();
  release();
  assert.deepEqual(await a, [{ slug: 'm1', display_name: 'M1' }]);
  assert.equal(await b, await a);
  assert.equal(calls, 1);

  clock = CATALOG_TTL_MS - 1;
  await get();
  assert.equal(calls, 1, 'fresh within the TTL');

  clock = CATALOG_TTL_MS;
  assert.equal((await get())[0].slug, 'm1', 'stale copy served immediately');
  assert.equal(calls, 2, 'one background refresh started');
  await get();
  assert.equal(calls, 2, 'no second refresh while one is pending');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await get())[0].slug, 'm2');

  fail = true;
  clock += CATALOG_TTL_MS;
  assert.equal((await get())[0].slug, 'm2');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logs.at(-1).event, 'dynamic_models_unavailable');
  const afterFailure = calls;
  clock += CATALOG_RETRY_MS - 1;
  await get();
  assert.equal(calls, afterFailure, 'backing off after a failure');
  clock += 1;
  await get();
  assert.equal(calls, afterFailure + 1, 'retries after the back-off');
});
