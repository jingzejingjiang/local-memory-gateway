// Unit checks for the quick_memory.py fast path. Pure helpers only: no proxy,
// no Python process, no memory database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySearchDefaults,
  isQuickSearchCandidate,
  parseQuickOutput,
  QUICK_SEARCH_TIMEOUT_MS,
  QUICK_SEARCH_MAX_CONCURRENCY,
  SEARCH_DEFAULT_MAX_CHARS
} from './lazy-memory-mcp.mjs';

const call = (name, args) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: args === undefined ? { name } : { name, arguments: args }
});

const applied = (args) => applySearchDefaults(call('memory_search', args)).request;

test('quick path is bounded to the agreed time and concurrency', () => {
  assert.equal(QUICK_SEARCH_TIMEOUT_MS, 1200);
  assert.ok(QUICK_SEARCH_MAX_CONCURRENCY > 0);
});

test('a bare query is a candidate, before and after defaults', () => {
  assert.equal(isQuickSearchCandidate(call('memory_search', { query: 'handoff' })), true);
  assert.deepEqual(applied({ query: 'handoff' }).params.arguments, {
    query: 'handoff',
    limit: 5,
    max_response_chars: 3000
  });
  assert.equal(isQuickSearchCandidate(applied({ query: 'handoff' })), true);
});

test('the default response budget is 3000 and explicit values win', () => {
  assert.equal(SEARCH_DEFAULT_MAX_CHARS, 3000);
  assert.equal(applied({ query: 'q' }).params.arguments.max_response_chars, 3000);
  assert.equal(applied({ query: 'q', max_response_chars: 8000 }).params.arguments.max_response_chars, 8000);
  assert.equal(applied({ query: 'q', max_response_chars: 1 }).params.arguments.max_response_chars, 1);
});

test('explicit limit and max_response_chars stay on the quick path', () => {
  assert.equal(
    isQuickSearchCandidate(applied({ query: 'q', limit: 20, max_response_chars: 30000 })),
    true
  );
});

test('any explicit mode is never a candidate', () => {
  for (const mode of ['decisions', 'milestones', 'all', null, 0]) {
    assert.equal(isQuickSearchCandidate(call('memory_search', { query: 'q', mode })), false);
  }
});

test('extra arguments are not a candidate', () => {
  assert.equal(
    isQuickSearchCandidate(call('memory_search', { query: 'q', tags: ['x'] })),
    false
  );
  assert.equal(
    isQuickSearchCandidate(call('memory_search', { query: 'q', min_similarity: 0.5 })),
    false
  );
});

test('missing, empty or non-string query is not a candidate', () => {
  assert.equal(isQuickSearchCandidate(call('memory_search', { limit: 5 })), false);
  assert.equal(isQuickSearchCandidate(call('memory_search', { query: '   ' })), false);
  assert.equal(isQuickSearchCandidate(call('memory_search', { query: 7 })), false);
  assert.equal(isQuickSearchCandidate(call('memory_search')), false);
});

test('other tools and malformed arguments are untouched', () => {
  assert.equal(isQuickSearchCandidate(call('memory_store', { query: 'q' })), false);
  assert.equal(isQuickSearchCandidate(call('memory_search', ['query'])), false);
  assert.equal(isQuickSearchCandidate({ params: { name: 'memory_search' } }), false);
  assert.equal(isQuickSearchCandidate(null), false);
});

const mcpResult = (text) => ({
  content: [{ type: 'text', text }],
  isError: false
});

test('a valid quick result becomes a JSON-RPC response with the caller id', () => {
  const parsed = parseQuickOutput(JSON.stringify(mcpResult('prioritized')), 'abc');
  assert.equal(parsed.reason, 'ok');
  assert.deepEqual(parsed.response, {
    jsonrpc: '2.0',
    id: 'abc',
    result: { content: [{ type: 'text', text: 'prioritized' }], isError: false }
  });
});

test('quick result text is returned unchanged', () => {
  const text = '## 决策\n- one\n\n## 里程碑\n- two';
  const parsed = parseQuickOutput(JSON.stringify(mcpResult(text)), 3);
  assert.equal(parsed.response.result.content[0].text, text);
  assert.equal(parsed.response.id, 3);
});

test('null and empty stdout mean no match and fall back', () => {
  for (const stdout of ['null', ' null\n', '', '   ']) {
    const parsed = parseQuickOutput(stdout, 1);
    assert.equal(parsed.response, null);
    assert.equal(parsed.reason, 'no-match');
  }
});

test('malformed or wrongly shaped stdout falls back', () => {
  const invalid = [
    '{not json',
    '[]',
    '"text"',
    JSON.stringify({ content: [{ type: 'text', text: 'x' }], isError: true }),
    JSON.stringify({ content: [], isError: false }),
    JSON.stringify({ isError: false }),
    JSON.stringify({ content: [{ type: 'image', data: 'x' }], isError: false }),
    JSON.stringify({ content: [{ type: 'text' }], isError: false }),
    JSON.stringify({ content: 'text', isError: false })
  ];
  for (const stdout of invalid) {
    const parsed = parseQuickOutput(stdout, 1);
    assert.equal(parsed.response, null, stdout);
    assert.equal(parsed.reason, 'invalid', stdout);
  }
});

test('isError must be exactly false', () => {
  const noFlag = parseQuickOutput(JSON.stringify({ content: [{ type: 'text', text: 'x' }] }), 1);
  assert.equal(noFlag.response, null);
  assert.equal(noFlag.reason, 'invalid');
});
