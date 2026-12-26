// Standalone checks for the on-demand search policy. This imports pure
// helpers only: no proxy, no Python worker, no memory database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  discovery,
  applySearchDefaults,
  boundSearchResponse,
  createIdleTracker,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_DEFAULT_MAX_CHARS
} from './lazy-memory-mcp.mjs';

const call = (name, args) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: args === undefined ? { name } : { name, arguments: args }
});

test('defaults are limit=5 and max_response_chars=3000', () => {
  assert.equal(SEARCH_DEFAULT_LIMIT, 5);
  assert.equal(SEARCH_DEFAULT_MAX_CHARS, 3000);
});

test('missing limit and max_response_chars are filled', () => {
  const request = call('memory_search', { query: 'handoff' });
  const { request: out, injected } = applySearchDefaults(request);
  assert.deepEqual(out.params.arguments, {
    query: 'handoff',
    limit: 5,
    max_response_chars: 3000
  });
  assert.deepEqual(injected, ['limit', 'max_response_chars']);
  assert.notEqual(out, request);
  assert.deepEqual(request.params.arguments, { query: 'handoff' }, 'input is not mutated');
});

test('missing arguments object is filled', () => {
  const request = call('memory_search');
  const { request: out, injected } = applySearchDefaults(request);
  assert.deepEqual(out.params.arguments, { limit: 5, max_response_chars: 3000 });
  assert.deepEqual(injected, ['limit', 'max_response_chars']);
});

test('explicit values win', () => {
  const request = call('memory_search', { query: 'q', limit: 20, max_response_chars: 30000 });
  const { request: out, injected } = applySearchDefaults(request);
  assert.equal(out, request);
  assert.deepEqual(out.params.arguments, { query: 'q', limit: 20, max_response_chars: 30000 });
  assert.deepEqual(injected, []);
});

test('only the omitted parameter is filled', () => {
  const request = call('memory_search', { query: 'q', limit: 20 });
  const { request: out, injected } = applySearchDefaults(request);
  assert.deepEqual(out.params.arguments, { query: 'q', limit: 20, max_response_chars: 3000 });
  assert.deepEqual(injected, ['max_response_chars']);
});

test('null means omitted, but an explicit value is untouched', () => {
  const request = call('memory_search', { limit: null, max_response_chars: null });
  const { request: out } = applySearchDefaults(request);
  assert.deepEqual(out.params.arguments, { limit: 5, max_response_chars: 3000 });

  const explicit = call('memory_search', { limit: 1, max_response_chars: 1 });
  assert.equal(applySearchDefaults(explicit).request, explicit);
});

test('other tools and malformed arguments are untouched', () => {
  const store = call('memory_store', { content: 'x' });
  assert.equal(applySearchDefaults(store).request, store);
  assert.deepEqual(applySearchDefaults(store).injected, []);

  const malformed = call('memory_search', ['query']);
  assert.equal(applySearchDefaults(malformed).request, malformed);
  assert.deepEqual(applySearchDefaults(malformed).injected, []);
});

const envelope = (text, id = 7) => ({
  jsonrpc: '2.0',
  id,
  result: { content: [{ type: 'text', text }] }
});

test('oversized search text is trimmed near max_response_chars', () => {
  const body = JSON.stringify(envelope('x'.repeat(9000)));
  const out = boundSearchResponse(body, 'application/json', 7, 8000);
  assert.equal(out.changed, true);
  const parsed = JSON.parse(out.body);
  const text = parsed.result.content[0].text;
  assert.ok(text.length <= 8000 + 200, `length ${text.length}`);
  assert.match(text, /truncated at max_response_chars/);
});

test('a response already at the limit is not trimmed', () => {
  const body = JSON.stringify(envelope('x'.repeat(8000)));
  const out = boundSearchResponse(body, 'application/json', 7, 8000);
  assert.equal(out.changed, false);
  assert.equal(out.body, body);
});

test('the tolerance avoids double-trimming a boundary-counted response', () => {
  const body = JSON.stringify(envelope('x'.repeat(8200)));
  const out = boundSearchResponse(body, 'application/json', 7, 8000);
  assert.equal(out.changed, false);
  assert.equal(out.body, body);
});

test('explicit larger limits are honoured', () => {
  const body = JSON.stringify(envelope('x'.repeat(15000)));
  const out = boundSearchResponse(body, 'application/json', 7, 20000);
  assert.equal(out.changed, false);
  assert.equal(out.body, body);
});

test('trimming prefers a line boundary', () => {
  const text = 'line of memory\n'.repeat(1000);
  const out = boundSearchResponse(JSON.stringify(envelope(text)), 'application/json', 7, 8000);
  assert.equal(out.changed, true);
  const trimmed = JSON.parse(out.body).result.content[0].text;
  const beforeNote = trimmed.split('\n[search response truncated')[0];
  assert.ok(beforeNote.endsWith('memory'), 'cut lands after a complete line');
});

test('SSE responses stay SSE and are trimmed the same way', () => {
  const source = envelope('x'.repeat(9000));
  const body = 'event: message\ndata: ' + JSON.stringify(source) + '\n\n';
  const out = boundSearchResponse(body, 'text/event-stream; charset=utf-8', 7, 8000);
  assert.equal(out.changed, true);
  assert.match(out.body, /^event: message\ndata: /);
  const parsed = JSON.parse(out.body.split(/\r?\n/).find((l) => l.startsWith('data:')).slice(6));
  assert.ok(parsed.result.content[0].text.length <= 8200);
});

test('unrelated responses are untouched', () => {
  const body = JSON.stringify(envelope('x'.repeat(9000), 99));
  assert.equal(boundSearchResponse(body, 'application/json', 7, 8000).body, body);

  const error = JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -1, message: 'boom' } });
  assert.equal(boundSearchResponse(error, 'application/json', 7, 8000).body, error);

  const malformed = '{not json';
  const out = boundSearchResponse(malformed, 'application/json', 7, 8000);
  assert.equal(out.body, malformed);
  assert.equal(out.parseFailed, true);
});

test('the default budget of 3000 trims a larger response', () => {
  const request = { ...call('memory_search', { query: 'q' }), id: 7 };
  const args = applySearchDefaults(request).request.params.arguments;
  assert.equal(args.max_response_chars, 3000);
  const out = boundSearchResponse(
    JSON.stringify(envelope('x'.repeat(4000))), 'application/json', 7, args.max_response_chars
  );
  assert.equal(out.changed, true);
  assert.ok(JSON.parse(out.body).result.content[0].text.length <= 3200);
});

// The idle reclaim must be driven by forwarded requests only. A quick hit
// never acquires, so it cannot cancel or postpone a pending reclaim.
const counting = () => {
  const calls = { arm: 0, cancel: 0 };
  const idle = createIdleTracker({
    arm: () => { calls.arm += 1; return true; },
    cancel: () => { calls.cancel += 1; }
  });
  return { idle, calls };
};

test('a forwarded request cancels the pending reclaim and re-arms it on release', () => {
  const { idle, calls } = counting();
  assert.equal(idle.active, 0);
  idle.acquire();
  assert.equal(calls.cancel, 1);
  assert.equal(idle.active, 1);
  assert.equal(idle.release(), true);
  assert.equal(calls.arm, 1);
  assert.equal(idle.active, 0);
});

test('overlapping forwards re-arm only after the last one finishes', () => {
  const { idle, calls } = counting();
  idle.acquire();
  idle.acquire();
  assert.equal(idle.release(), false);
  assert.equal(calls.arm, 0);
  assert.equal(idle.release(), true);
  assert.equal(calls.arm, 1);
  assert.equal(calls.cancel, 2);
});

test('nothing is armed or cancelled without a forwarded request', () => {
  const { idle, calls } = counting();
  assert.equal(idle.release(), false, 'release without acquire is a no-op');
  assert.equal(calls.arm, 0);
  assert.equal(calls.cancel, 0);
});

test('a release with no live backend is reported, not armed', () => {
  let arms = 0;
  const idle = createIdleTracker({ arm: () => { arms += 1; return false; }, cancel: () => {} });
  idle.acquire();
  assert.equal(idle.release(), false);
  assert.equal(arms, 1);
  assert.equal(idle.active, 0);
});

test('an absent or invalid limit disables trimming', () => {
  const body = JSON.stringify(envelope('x'.repeat(9000)));
  assert.equal(boundSearchResponse(body, 'application/json', 7, undefined).body, body);
  assert.equal(boundSearchResponse(body, 'application/json', 7, 0).body, body);
  assert.equal(boundSearchResponse(body, 'application/json', 7, -1).body, body);
});

test('memory discovery is compact and leaves maintenance and calls intact', () => {
  const names = ['memory_search','memory_store','memory_detail','memory_list',
    'mistake_note_search','mistake_note_add','memory_stats'];
  const full = { tools: names.map(name => ({name, inputSchema:{type:'object'}, description:'original'})) };
  const req = { method:'tools/list' };
  const slim = discovery(full, req);
  assert.match(slim.tools[0].description, /filename.*verify on disk/);
  assert.match(slim.tools[1].description, /relative path/);
  assert.deepEqual(slim.tools.map(t => t.name), names.slice(0,6));
  assert.equal(full.tools[0].description, 'original');
  assert.equal(slim.tools[0].inputSchema, full.tools[0].inputSchema);
  assert.equal(discovery(full, {...req, params:{_meta:{'local/fullCatalog':true}}}), full);
  assert.equal(discovery(full, call('memory_store', {})), full);
  const unknown = {tools:full.tools.slice(1)};
  assert.equal(discovery(unknown, req), unknown);
});
