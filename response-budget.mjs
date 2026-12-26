// Response budget for the shared memory MCP proxy.
//
// budgetResult(body, contentType, request) is synchronous and side-effect free.
// It trims only oversized results from whitelisted read-only query tools and
// returns the (possibly re-encoded) body as a string.
//
// Deliberately left alone:
//   - memory_search      -> lazy-memory-mcp.mjs already bounds it (max_response_chars)
//   - memory_conflicts   -> already bounded by boundedConflicts()
//   - memory_health / memory_stats -> status results
//   - get_onboarding_guide         -> static help text, not a query result
//   - every write / state-changing tool
//
// Whitelist provenance: state/memory-catalog.json, tools with
// annotations.readOnlyHint === true, minus the exclusions above. Keep in sync;
// test-budget.mjs asserts this against the catalog.

export const DEFAULT_TEXT_BUDGET = 6000;

const BUDGETED = [
  'memory_list',
  'memory_detail',
  'memory_explore',
  'memory_graph',
  'mistake_note_search',
  'get_quarantined_memories',
];

export const BUDGETED_TOOLS = Object.freeze(new Set(BUDGETED));

// Retrieval paths that actually exist in the catalog's inputSchema.
const RETRIEVAL_HINTS = Object.freeze({
  memory_list:
    '减小 page_size（如 10）或增加 page 后分页重读；也可用 tags/memory_type/store 缩小范围',
  memory_detail:
    'memory_detail 减小 limit（如 20）并设 include_related:false 后重读该 entity_id；仍不够时用 memory_list 找相邻实体',
  memory_explore:
    '减小 max_entities（如 5）或 chunks_per_entity（如 1）后重读；也可用 tags/min_score 缩小范围',
  memory_graph:
    '改用 action:"path" 并指定 hash1/hash2，或减小 max_depth/max_hops/radius 后重读',
  mistake_note_search: '减小 limit（如 3）或使用更精确的 query 后重读',
  get_quarantined_memories: '减小 limit（如 20）后分页重读',
});

const FULL_FLAGS = ['full', 'include_full', 'no_truncate'];

function toolName(request) {
  if (!request || typeof request !== 'object') return null;
  if (request.method && request.method !== 'tools/call') return null;
  const params = request.params;
  if (params && typeof params === 'object' && typeof params.name === 'string') {
    return params.name;
  }
  if (typeof request.name === 'string') return request.name;
  return null;
}

function requestArguments(request) {
  const params = request && request.params;
  if (!params || typeof params !== 'object') return null;
  const args = params.arguments;
  return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
}

function resolvePolicy(request) {
  const args = requestArguments(request);
  if (args) {
    for (const flag of FULL_FLAGS) {
      if (args[flag] === true) return { limit: 0, explicit: true };
    }
    if (Object.hasOwn(args, 'max_response_chars')) {
      const n = Number(args.max_response_chars);
      // <= 0 / non-finite means "no budget" (matches memory_search's convention).
      if (!Number.isFinite(n) || n <= 0) return { limit: 0, explicit: true };
      return { limit: Math.floor(n), explicit: true };
    }
  }
  return { limit: DEFAULT_TEXT_BUDGET, explicit: false };
}

function cutAtBoundary(text, max) {
  if (max <= 0) return '';
  let slice = text.slice(0, max);
  // Do not split a UTF-16 surrogate pair.
  if (slice.length && /[\uD800-\uDBFF]/.test(slice[slice.length - 1])) {
    slice = slice.slice(0, -1);
  }
  const boundary = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'));
  // Only trust a line boundary reasonably close to the cap.
  if (boundary >= Math.floor(max * 0.5)) return slice.slice(0, boundary);
  return slice;
}

function budgetEnvelope(obj, id, tool, policy) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (obj.id !== id) return null;
  if (obj.error) return null;

  const result = obj.result;
  if (!result || typeof result !== 'object' || result.isError === true) return null;

  const content = Array.isArray(result.content) ? result.content : null;
  const textItems = content
    ? content.filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          item.type === 'text' &&
          typeof item.text === 'string',
      )
    : [];
  const hasStructured = result.structuredContent != null;
  if (!textItems.length && !hasStructured) return null;

  // structuredContent counts toward the text budget and is removed on trim so
  // it cannot be used to bypass the cap.
  const structuredJson = hasStructured ? JSON.stringify(result.structuredContent) : '';
  const originalChars =
    textItems.reduce((sum, item) => sum + item.text.length, 0) + structuredJson.length;
  if (originalChars <= policy.limit) return null;

  const hint = RETRIEVAL_HINTS[tool] || '缩小 limit/page_size 等范围参数后重新调用';
  const structuredNote = hasStructured ? '（structuredContent 副本一并省略）' : '';
  const label = policy.explicit ? '显式预算' : '默认';
  const markerFor = (omitted) =>
    `\n\n[响应超出${label} ${policy.limit} 字符文本预算，已截断：省略 ${omitted} 字符` +
    `${structuredNote}；未修改任何记忆或数据，截断内容未落盘。取回：${hint}]`;

  // Reserve room for the longest marker we could emit, based on the number of
  // digits in the omitted count, so the final text stays within the budget.
  const digits = String(Math.max(1, originalChars)).length;
  const reserve = markerFor('9'.repeat(digits)).length;
  let remaining = Math.max(0, policy.limit - reserve);
  let kept = 0;

  for (const item of textItems) {
    if (remaining <= 0) {
      item.text = '';
      continue;
    }
    if (item.text.length <= remaining) {
      kept += item.text.length;
      remaining -= item.text.length;
      continue;
    }
    const cut = cutAtBoundary(item.text, remaining);
    item.text = cut;
    kept += cut.length;
    remaining = 0;
  }

  if (hasStructured) delete result.structuredContent;

  const omitted = Math.max(0, originalChars - kept);
  if (!Array.isArray(result.content)) result.content = [];
  result.content.push({ type: 'text', text: markerFor(omitted) });

  return obj;
}

function sseLineSeparator(blob) {
  return blob.includes('\r\n') ? '\r\n' : '\n';
}

function budgetSse(body, id, tool, policy) {
  const chunks = body.split(/(\r?\n\r?\n)/);
  let changed = false;

  for (let i = 0; i < chunks.length; i += 2) {
    const blob = chunks[i];
    if (!blob) continue;

    const lines = blob.split(/\r?\n/);
    const dataLines = [];
    for (let j = 0; j < lines.length; j += 1) {
      if (lines[j].startsWith('data:')) dataLines.push(j);
    }
    if (!dataLines.length) continue;

    const payload = dataLines
      .map((j) => lines[j].slice(5).replace(/^ /, ''))
      .join('\n');

    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      continue;
    }

    const next = budgetEnvelope(obj, id, tool, policy);
    if (!next) continue;

    const first = dataLines[0];
    const last = dataLines[dataLines.length - 1];
    const rebuilt = [
      ...lines.slice(0, first),
      `data: ${JSON.stringify(next)}`,
      ...lines.slice(last + 1),
    ];
    chunks[i] = rebuilt.join(sseLineSeparator(blob));
    changed = true;
  }

  return changed ? chunks.join('') : body;
}

export function budgetResult(body, contentType, request) {
  try {
    if (typeof body !== 'string') return body;

    const tool = toolName(request);
    if (!tool || !BUDGETED_TOOLS.has(tool)) return body;

    const policy = resolvePolicy(request);
    if (!(policy.limit > 0)) return body;

    const id = request && request.id;
    if (id === undefined || id === null) return body;

    if (/text\/event-stream/i.test(String(contentType || ''))) {
      return budgetSse(body, id, tool, policy);
    }

    const obj = JSON.parse(body);
    const next = budgetEnvelope(obj, id, tool, policy);
    return next ? JSON.stringify(next) : body;
  } catch {
    return body;
  }
}

export default budgetResult;
