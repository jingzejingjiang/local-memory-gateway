import test from 'node:test';
import { CATALOG as catalogPath } from './memory-config.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_TEXT_BUDGET,
  BUDGETED_TOOLS,
  budgetResult,
} from './response-budget.mjs';

const CATALOG = JSON.parse(
  readFileSync(catalogPath, 'utf8'),
);
const CATALOG_TOOLS = CATALOG.tools.tools;

const BIG = 'line\n'.repeat(3000); // 15,000 chars

function envelope(text, id = 'req-1', resultExtra = {}) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text }], ...resultExtra },
  });
}

function request(name, args = {}, id = 'req-1') {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

function textOf(body) {
  const obj = JSON.parse(body);
  return (obj.result.content || [])
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('');
}

function sseData(body) {
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

test('whitelist is the catalog read-only query set minus handled/status tools', () => {
  const byName = new Map(CATALOG_TOOLS.map((tool) => [tool.name, tool]));

  for (const name of BUDGETED_TOOLS) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} must exist in state/memory-catalog.json`);
    assert.equal(tool.annotations?.readOnlyHint, true, `${name} must be read-only`);
    assert.equal(tool.inputSchema?.type, 'object', `${name} needs an object inputSchema`);
  }

  const excluded = new Set([
    'memory_search', // lazy-memory-mcp.mjs existing logic
    'memory_conflicts', // boundedConflicts()
    'memory_health', // status
    'memory_stats', // status
    'get_onboarding_guide', // static guide, not query output
  ]);
  const expected = CATALOG_TOOLS
    .filter((tool) => tool.annotations?.readOnlyHint === true && !excluded.has(tool.name))
    .map((tool) => tool.name)
    .sort();

  assert.deepEqual([...BUDGETED_TOOLS].sort(), expected);
});

test('default budget is 6000 text chars', () => {
  assert.equal(DEFAULT_TEXT_BUDGET, 6000);
});

test('memory_list oversized JSON is trimmed, id kept, marker has page_size path', () => {
  const out = budgetResult(envelope(BIG), 'application/json', request('memory_list'));

  assert.notEqual(out, undefined);
  const obj = JSON.parse(out);
  assert.equal(obj.id, 'req-1');

  const text = textOf(out);
  assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
  assert.match(text, /已截断/);
  assert.match(text, /省略 \d+ 字符/);
  assert.match(text, /page_size/);
  assert.match(text, /未落盘/);
  assert.equal(obj.result.structuredContent, undefined);
});

test('memory_detail oversized result is trimmed with detail retrieval hint', () => {
  const out = budgetResult(envelope(BIG), 'application/json', request('memory_detail', {
    entity_id: 'abc',
  }));
  const text = textOf(out);

  assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
  assert.match(text, /memory_detail/);
  assert.match(text, /include_related/);
  assert.match(text, /entity_id/);
});

for (const name of [
  'memory_explore',
  'memory_graph',
  'mistake_note_search',
  'get_quarantined_memories',
]) {
  test(`${name} oversized result is budgeted`, () => {
    const out = budgetResult(envelope(BIG), 'application/json', request(name));
    const text = textOf(out);

    assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
    assert.match(text, /已截断/);
    assert.equal(JSON.parse(out).id, 'req-1');
  });
}

test('memory_search keeps the proxy existing logic (untouched)', () => {
  const body = envelope(BIG);
  assert.equal(budgetResult(body, 'application/json', request('memory_search')), body);
});

test('memory_conflicts is handled elsewhere and stays untouched', () => {
  const body = envelope(BIG);
  assert.equal(budgetResult(body, 'application/json', request('memory_conflicts')), body);
});

test('status and static-guide results stay untouched', () => {
  for (const name of [
    'memory_health',
    'memory_stats',
    'get_onboarding_guide',
    'memory_consolidate',
    'memory_quality',
    'memory_distill',
  ]) {
    const body = envelope(BIG);
    assert.equal(budgetResult(body, 'application/json', request(name)), body, name);
  }
});

test('write tools stay untouched even when huge', () => {
  const writes = [
    'memory_store',
    'memory_store_session',
    'memory_update',
    'memory_delete',
    'memory_cleanup',
    'memory_resolve',
    'mistake_note_add',
    'mistake_note_update',
    'mistake_note_delete',
    'unquarantine_memory',
    'commit_session_legacy',
    'get_bootstrap_profile',
  ];
  for (const name of writes) {
    const body = envelope(BIG);
    assert.equal(budgetResult(body, 'application/json', request(name)), body, name);
  }
});

test('unknown tools stay untouched', () => {
  const body = envelope(BIG);
  assert.equal(budgetResult(body, 'application/json', request('not_a_tool')), body);
});

test('under-budget results are returned byte-for-byte unchanged', () => {
  const body = envelope('short result');
  assert.equal(budgetResult(body, 'application/json', request('memory_list')), body);
});

test('top-level JSON-RPC errors and tool errors stay untouched', () => {
  const rpcError = JSON.stringify({
    jsonrpc: '2.0',
    id: 'req-1',
    error: { code: -32000, message: 'boom' },
  });
  assert.equal(
    budgetResult(rpcError, 'application/json', request('memory_list')),
    rpcError,
  );

  const toolError = JSON.stringify({
    jsonrpc: '2.0',
    id: 'req-1',
    result: { isError: true, content: [{ type: 'text', text: BIG }] },
  });
  assert.equal(
    budgetResult(toolError, 'application/json', request('memory_list')),
    toolError,
  );
});

test('mismatched or missing request id stays untouched', () => {
  const body = envelope(BIG, 'other-id');
  assert.equal(budgetResult(body, 'application/json', request('memory_list')), body);
  assert.equal(
    budgetResult(body, 'application/json', {
      method: 'tools/call',
      params: { name: 'memory_list', arguments: {} },
    }),
    body,
  );
});

test('non-JSON bodies and non-tools/call requests stay untouched', () => {
  assert.equal(
    budgetResult('not json', 'application/json', request('memory_list')),
    'not json',
  );

  const body = envelope(BIG);
  assert.equal(
    budgetResult(body, 'application/json', {
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'tools/list',
    }),
    body,
  );
});

test('explicit max_response_chars raises or lowers the budget', () => {
  const body = envelope('x'.repeat(7000));

  const raised = budgetResult(
    body,
    'application/json',
    request('memory_list', { max_response_chars: 9000 }),
  );
  assert.equal(raised, body);

  const lowered = budgetResult(
    envelope('x'.repeat(5000)),
    'application/json',
    request('memory_list', { max_response_chars: 2000 }),
  );
  const text = textOf(lowered);
  assert.ok(text.length <= 2000, `text length ${text.length}`);
  assert.match(text, /显式预算 2000/);
});

test('explicit full / unbounded requests are never truncated', () => {
  for (const args of [
    { full: true },
    { include_full: true },
    { no_truncate: true },
    { max_response_chars: 0 },
    { max_response_chars: -1 },
  ]) {
    const body = envelope(BIG);
    assert.equal(
      budgetResult(body, 'application/json', request('memory_list', args)),
      body,
      JSON.stringify(args),
    );
  }
});

test('oversized response over SSE stays SSE and keeps framing', () => {
  const sse = `event: message\ndata: ${envelope(BIG)}\n\n`;
  const out = budgetResult(sse, 'text/event-stream; charset=utf-8', request('memory_list'));

  assert.ok(out.startsWith('event: message\ndata: '));
  assert.ok(out.endsWith('\n\n'));

  const [obj] = sseData(out);
  assert.equal(obj.id, 'req-1');
  const text = (obj.result.content || []).map((item) => item.text).join('');
  assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
  assert.match(text, /已截断/);
});

test('SSE keeps unrelated events intact', () => {
  const notification = JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progress: 1 },
  });
  const sse = `data: ${notification}\n\ndata: ${envelope(BIG)}\n\n`;

  const out = budgetResult(sse, 'text/event-stream', request('memory_list'));
  assert.ok(out.includes(`data: ${notification}`));

  const events = sseData(out);
  assert.equal(events.length, 2);
  assert.equal(events[0].method, 'notifications/progress');
  assert.equal(events[1].id, 'req-1');
});

test('structuredContent cannot bypass the budget', () => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 'req-1',
    result: {
      content: [{ type: 'text', text: 'short summary' }],
      structuredContent: { blob: 'y'.repeat(10000) },
    },
  });

  const out = budgetResult(body, 'application/json', request('memory_detail'));
  const obj = JSON.parse(out);
  assert.equal(obj.result.structuredContent, undefined);

  const text = textOf(out);
  assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
  assert.match(text, /structuredContent/);
});

test('structuredContent-only results are replaced by a clear marker', () => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 'req-1',
    result: { structuredContent: { rows: 'z'.repeat(10000) } },
  });

  const out = budgetResult(body, 'application/json', request('memory_list'));
  const obj = JSON.parse(out);
  assert.equal(obj.result.structuredContent, undefined);
  assert.ok(Array.isArray(obj.result.content));
  const text = textOf(out);
  assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
  assert.match(text, /已截断/);
});

test('truncation does not split a UTF-16 surrogate pair', () => {
  const body = envelope(`${'a'.repeat(5990)}😀tail`);
  const out = budgetResult(body, 'application/json', request('memory_list'));
  const text = textOf(out);

  assert.ok(text.length <= DEFAULT_TEXT_BUDGET, `text length ${text.length}`);
  // No lone high surrogate at the end of the retained body segment.
  const kept = text.split('\n\n[响应超出')[0];
  assert.ok(!/[\uD800-\uDBFF]$/.test(kept));
});
