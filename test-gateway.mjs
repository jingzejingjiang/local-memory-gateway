import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { gateway, serve, loadCatalog } from './lazy-memory-mcp.mjs';
import { settingsFor, memoryEnvironment } from './memory-config.mjs';

const catalog = loadCatalog();
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 0, method, params });
const full = { _meta: { 'local/fullCatalog': true } };
const call = (name, args) => rpc('tools/call', { name, arguments: args });

test('settings example matches defaults and rejects invalid options', () => {
  const example = JSON.parse(readFileSync(new URL('./memory.settings.example.json', import.meta.url)));
  assert.deepEqual(example, settingsFor());
  for (const opts of [
    null,
    [],
    { profile: 'admin' },
    { maxPending: 0 },
    { mappedEmbeddings: 'yes' },
    { indexedSearch: 1 },
    { compactTokenizer: 'no' },
    { embeddingThreads: -1 },
    { embeddingThreads: 33 },
    { port: 80 },
    { logs: 0 },
    { limit: 101 },
    { limti: 5 },
  ]) {
    assert.throws(() => settingsFor(opts));
  }
  process.env.TEST_MEMORY_CREDENTIAL = 'synthetic';
  assert.equal(memoryEnvironment().TEST_MEMORY_CREDENTIAL, undefined);
});
test('readonly has four operations, including after catalog inspection', async (t) => {
  const app = gateway(catalog, settingsFor({ profile: 'readonly' }));
  t.after(() => app.close());
  const tools = (await app.dispatch(rpc('tools/list', full))).result.tools;
  assert.equal(tools.length, 4);
  for (const msg of [
    call('memory_store', { content: 'demo' }),
    call('mistake_note_add', {}),
    call('memory_search', { query: 'demo', summarize: 'true' }),
  ]) {
    assert.equal((await app.dispatch(msg)).error.code, -32602);
  }
  assert.equal(app.stats.forwarded, 0);
});
test('daily metadata does not grant maintenance calls', async (t) => {
  const app = gateway(catalog, settingsFor({ limit: 3, maxChars: 777 }));
  t.after(() => app.close());
  const list = (await app.dispatch(rpc('tools/list'))).result.tools;
  assert.equal(list.length, 6);
  const props = list.find((x) => x.name === 'memory_search').inputSchema.properties;
  assert.equal(props.limit.default, 3);
  assert.equal(props.max_response_chars.default, 777);
  assert.equal((await app.dispatch(rpc('tools/list', full))).result.tools.length, 26);
  for (const msg of [
    call('memory_store', { content: ' ' }),
    call('memory_delete', {}),
    call('memory_ingest', {}),
    call('memory_harvest', {}),
    call('memory_search', { limit: -1 }),
    call('memory_search', { max_response_chars: 0 }),
  ]) {
    Object.assign(msg.params, full);
    assert.equal((await app.dispatch(msg)).error.code, -32602);
  }
  assert.equal(app.stats.forwarded, 0);
});
test('maintenance profile is private stdio only', async (t) => {
  const app = gateway(catalog, settingsFor({ profile: 'maintenance' }));
  t.after(() => app.close());
  assert.equal((await app.dispatch(rpc('tools/list'))).result.tools.length, 26);
  assert.throws(() => serve(0, app), /private stdio/);
});
test('HTTP origin, malformed input, limits, notification and status', async (t) => {
  const server = serve(0, gateway(catalog, settingsFor()));
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = async (body, headers = {}) =>
    (await fetch(url + '/mcp', { method: 'POST', body, headers })).status;
  assert.equal(await post('{}', { Origin: 'https://example.invalid' }), 403);
  assert.equal(await post('{'), 400);
  assert.equal(await post('[]'), 400);
  assert.equal(await post('a'.repeat(1048577)), 413);
  assert.equal(await post('{"jsonrpc":"2.0","method":"notifications/initialized"}'), 202);
  assert.equal(await post('{}', { 'mcp-protocol-version': 'unknown' }), 400);
  assert.equal((await fetch(url + '/mcp')).status, 405);
  assert.equal((await fetch(url + '/other')).status, 404);
  const status = await (await fetch(url + '/healthz')).json();
  assert.deepEqual(status, { ok: true, inFlight: 0, fast: 0, forwarded: 0, failed: 0, busy: 0 });
});
