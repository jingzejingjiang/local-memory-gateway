import { fileURLToPath } from 'node:url';
// Loopback MCP endpoint that defers the Python memory worker until a tool call.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT, CATALOG, settings } from './memory-config.mjs';
import { CORE, channel, checkCatalog, createIdleTracker } from './worker-channel.mjs';
import { budgetResult } from './response-budget.mjs';

// Bounded local event log. Only fixed metadata (counts, ports, pids, error
// codes) is written: never request/response bodies, headers, environment or
// credentials. Logging is best effort and must not affect proxying.
const EVENT_LOG_FILE = path.join(ROOT, 'logs', 'lazy-memory-mcp.events.log');
const EVENT_LOG_MAX_BYTES = 128 * 1024;
const EVENT_LOG_KEEP_BYTES = 48 * 1024;
const EVENT_FIELD_MAX = 160;

function rotateEventLog() {
  let stat;
  try {
    stat = fs.statSync(EVENT_LOG_FILE);
  } catch {
    return;
  }
  if (stat.size <= EVENT_LOG_MAX_BYTES) return;
  const start = Math.max(0, stat.size - EVENT_LOG_KEEP_BYTES);
  const buffer = Buffer.alloc(stat.size - start);
  let fd;
  try {
    fd = fs.openSync(EVENT_LOG_FILE, 'r');
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const newline = buffer.indexOf(0x0a);
  const tail = newline >= 0 ? buffer.subarray(newline + 1) : buffer;
  fs.writeFileSync(EVENT_LOG_FILE, tail);
}

function logEvent(event, fields = {}) {
  if (!settings.logs) return;
  try {
    fs.mkdirSync(path.dirname(EVENT_LOG_FILE), { recursive: true });
    rotateEventLog();
    const entry = { ts: new Date().toISOString(), event };
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'string') entry[key] = value.slice(0, EVENT_FIELD_MAX);
      else if (typeof value === 'number' || typeof value === 'boolean') entry[key] = value;
    }
    fs.appendFileSync(EVENT_LOG_FILE, `${JSON.stringify(entry)}\n`);
  } catch {
    // Never let logging break the proxy.
  }
}

// Reuse the upstream input schemas. The gateway also checks the execution profile.
const everyday = new Map([
  [
    'memory_search',
    'Find prior files, deliverables, versions or decisions. For unknown paths try a short project keyword or filename first, then verify on disk. Use mode=hybrid for context. Reassess old solutions.',
  ],
  ['memory_list', 'Page through memory records by tag, type or agent.'],
  ['memory_detail', 'Read ranked chunks and related entities for one entity ID.'],
  ['memory_store', 'Save verified facts with tags and conversation_id. For deliverables include name, relative path, version and verification near the start. Omit secrets.'],
  ['mistake_note_add', 'Record an error pattern and its correction.'],
  ['mistake_note_search', 'Find prior corrections for a specific error.'],
]);
export function discovery(result, request) {
  if (
    request?.method !== 'tools/list' ||
    !Array.isArray(result?.tools) ||
    request.params?._meta?.['local/fullCatalog'] === true
  )
    return result;
  const tools = result.tools
    .filter((t) => everyday.has(t.name))
    .map((t) => ({ ...t, description: everyday.get(t.name) }));
  return tools.length === everyday.size ? { ...result, tools } : result;
}

const SEARCH_TOOL = 'memory_search';
const SEARCH_DEFAULT_LIMIT = settings.limit;
const SEARCH_DEFAULT_MAX_CHARS = settings.maxChars;
// Allow a small envelope/character-count difference before trimming so a
// backend that already truncated at max_response_chars is not trimmed twice.
const SEARCH_SIZE_TOLERANCE = 256;
const SEARCH_TRUNCATION_NOTE =
  '\n[search response truncated at max_response_chars; narrow the query or set the limit explicitly]';

const QUICK_SEARCH_TIMEOUT_MS = settings.quickTimeoutMs;
const QUICK_SEARCH_MAX_CONCURRENCY = settings.maxPending;
const QUICK_SEARCH_KEYS = new Set(['query', 'limit', 'max_response_chars']);

function isQuickSearchCandidate(request) {
  const params = request?.params;
  if (!params || typeof params !== 'object' || params.name !== SEARCH_TOOL) return false;
  const args = params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (Object.hasOwn(args, 'mode')) return false;
  for (const key of Object.keys(args)) {
    if (!QUICK_SEARCH_KEYS.has(key)) return false;
  }
  return typeof args.query === 'string' && args.query.trim().length > 0;
}

// stdout must be one JSON MCP result of the exact advertised shape, or null.
// Anything else is treated as no answer so the caller can fall back.
function parseQuickOutput(stdout, id) {
  const text = String(stdout ?? '').trim();
  if (!text || text === 'null') return { response: null, reason: 'no-match' };
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    return { response: null, reason: 'invalid' };
  }
  if (!result || typeof result !== 'object' || result.isError !== false) {
    return { response: null, reason: 'invalid' };
  }
  if (!Array.isArray(result.content) || result.content.length === 0) {
    return { response: null, reason: 'invalid' };
  }
  for (const item of result.content) {
    if (!item || item.type !== 'text' || typeof item.text !== 'string') {
      return { response: null, reason: 'invalid' };
    }
  }
  return {
    response: { jsonrpc: '2.0', id, result: { content: result.content, isError: false } },
    reason: 'ok',
  };
}

function applySearchDefaults(request, config = settings) {
  const params = request?.params;
  if (!params || typeof params !== 'object' || params.name !== SEARCH_TOOL) {
    return { request, injected: [] };
  }
  const args = params.arguments;
  if (args == null) {
    return {
      request: {
        ...request,
        params: {
          ...params,
          arguments: { limit: config.limit, max_response_chars: config.maxChars },
        },
      },
      injected: ['limit', 'max_response_chars'],
    };
  }
  if (typeof args !== 'object' || Array.isArray(args)) return { request, injected: [] };
  const injected = [];
  const next = { ...args };
  if (next.limit == null) {
    next.limit = config.limit;
    injected.push('limit');
  }
  if (next.max_response_chars == null) {
    next.max_response_chars = config.maxChars;
    injected.push('max_response_chars');
  }
  if (!injected.length) return { request, injected };
  return { request: { ...request, params: { ...params, arguments: next } }, injected };
}

function parseEnvelope(body, sse) {
  if (!sse) return JSON.parse(body);
  const line = body.split(/\r?\n/).find((text) => text.startsWith('data:'));
  if (!line) throw new SyntaxError('missing SSE data line');
  return JSON.parse(line.slice(5).replace(/^ /, ''));
}

function encodeEnvelope(obj, sse) {
  return sse ? 'event: message\ndata: ' + JSON.stringify(obj) + '\n\n' : JSON.stringify(obj);
}

// Defense in depth: even if the backend ignores max_response_chars, keep the
// text payload near the effective limit. Trimming only happens at line breaks
// when one is available, and the stored memories are never changed.
function boundSearchResponse(body, contentType, id, maxChars) {
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0) return { body, changed: false };
  const sse = contentType.includes('text/event-stream');
  let obj;
  try {
    obj = parseEnvelope(body, sse);
  } catch {
    return { body, changed: false, parseFailed: true };
  }
  if (!obj || obj.id !== id || !obj.result || !Array.isArray(obj.result.content)) {
    return { body, changed: false };
  }
  const items = obj.result.content.filter(
    (item) => item && item.type === 'text' && typeof item.text === 'string',
  );
  if (!items.length) return { body, changed: false };
  const total =
    items.reduce((sum, item) => sum + item.text.length, 0) +
    (obj.result.structuredContent ? JSON.stringify(obj.result.structuredContent).length : 0);
  if (total <= limit + SEARCH_SIZE_TOLERANCE) return { body, changed: false, textChars: total };
  delete obj.result.structuredContent;
  let remaining = limit;
  for (const item of items) {
    if (remaining <= 0) {
      item.text = '';
      continue;
    }
    if (item.text.length <= remaining) {
      remaining -= item.text.length;
      continue;
    }
    const slice = item.text
      .slice(0, Math.max(0, remaining - SEARCH_TRUNCATION_NOTE.length))
      .replace(/[\uD800-\uDBFF]$/, '');
    const boundary = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'));
    const keep = boundary >= Math.floor(remaining * 0.5) ? slice.slice(0, boundary) : slice;
    item.text = (keep + SEARCH_TRUNCATION_NOTE).slice(0, remaining);
    remaining = 0;
  }
  return {
    body: encodeEnvelope(obj, sse),
    changed: true,
    textChars: items.reduce((sum, item) => sum + item.text.length, 0),
  };
}

// The frozen 1.30 catalog has no paging arguments. Keep the backend count
// and complete pairs, with a hard bound even if the response format changes.
function boundedConflicts(body, contentType, id) {
  const sse = contentType.includes('text/event-stream');
  const encode = (obj) =>
    sse ? 'event: message\ndata: ' + JSON.stringify(obj) + '\n\n' : JSON.stringify(obj);
  try {
    const obj = JSON.parse(
      sse
        ? body
            .split(/\r?\n/)
            .find((line) => line.startsWith('data:'))
            .slice(5)
        : body,
    );
    const item = obj.result?.content?.[0];
    if (obj.id === id && typeof item?.text === 'string') {
      const parts = item.text.split(/(?=^- [a-f0-9]{12} vs [a-f0-9]{12} )/m);
      if (parts.length > 21) {
        item.text = parts.slice(0, 21).join('') + '\n[已提示前 20 对，未修改任何记忆]';
        body = encode(obj);
        logEvent('conflict-limit', { returned: 20, total: parts.length - 1 });
      }
    }
  } catch {
    logEvent('conflict-format-unknown');
  }
  if (Buffer.byteLength(body) <= 24576) return body;
  logEvent('conflict-size-limit');
  return encode({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: '冲突响应超过 24 KiB，已省略。未修改任何记忆。' }] },
  });
}

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const readers = new Set(['memory_search', 'memory_list', 'memory_detail', 'mistake_note_search']);
export const rpcError = (id, code, message) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});
const record = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

export function loadCatalog(file = CATALOG) {
  if (!fs.existsSync(file)) throw Error('Missing tool catalog. Run node memory.mjs init.');
  return checkCatalog(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function gateway(catalog = loadCatalog(), config = settings) {
  checkCatalog(catalog);
  const tools = catalog.tools.tools;
  const names = new Set(tools.map((t) => t.name));
  const allowed =
    config.profile === 'maintenance' ? names : config.profile === 'readonly' ? readers : new Set(CORE);
  const short = discovery(catalog.tools, { method: 'tools/list' });
  const publicTools = {
    tools: short.tools
      .filter((t) => allowed.has(t.name))
      .map((tool) => {
        if (tool.name !== 'memory_search') return tool;
        const t = structuredClone(tool);
        const props = t.inputSchema.properties;
        if (props?.limit) props.limit.default = config.limit;
        if (props?.max_response_chars) {
          props.max_response_chars.default = config.maxChars;
          props.max_response_chars.description = 'Response character budget for this query.';
        }
        return t;
      }),
  };
  const quick = channel('quick', catalog, logEvent, config.quickIdleMs);
  const backend = channel('backend', catalog, logEvent, config.backendIdleMs);
  const stats = { inFlight: 0, fast: 0, forwarded: 0, failed: 0, busy: 0 };
  const init = { serverInfo: { name: 'memory', version: '0.2.0' }, capabilities: { tools: {} } };
  async function dispatch(request) {
    const { id, method, params = {} } = record(request) ? request : {};
    if (
      !method ||
      typeof method !== 'string' ||
      request.jsonrpc !== '2.0' ||
      !record(params) ||
      (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))
    )
      return rpcError(null, -32600, 'Invalid request');
    if (id === undefined) return null;
    const success = (result) => ({ jsonrpc: '2.0', id, result });
    const invalid = () => rpcError(id, -32602, 'Invalid parameters');
    if (method === 'initialize')
      return success({
        ...init,
        protocolVersion: versions.has(params.protocolVersion) ? params.protocolVersion : '2025-06-18',
      });
    if (method === 'ping') return success({});
    if (method === 'tools/list') {
      // Full schema inspection never grants additional execution rights.
      if (
        config.profile === 'maintenance' ||
        (config.profile === 'daily' && params._meta?.['local/fullCatalog'] === true)
      )
        return success(catalog.tools);
      return success(publicTools);
    }
    if (method !== 'tools/call') return rpcError(id, -32601, 'Unknown method');
    if (!names.has(params.name) || !allowed.has(params.name))
      return rpcError(id, -32602, 'Unknown or disabled tool');
    if (params.arguments === null) return invalid();
    const args = params.arguments ?? {};
    if (!record(args)) return invalid();
    if (params.name === 'memory_store' && (typeof args.content !== 'string' || !args.content.trim()))
      return invalid();
    if (params.name === SEARCH_TOOL) {
      if (args.limit != null && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100))
        return invalid();
      if (
        args.max_response_chars != null &&
        (!Number.isSafeInteger(args.max_response_chars) || args.max_response_chars < 1)
      )
        return invalid();
      if (args.query != null && typeof args.query !== 'string') return invalid();
      if (config.profile === 'readonly' && args.summarize != null && args.summarize !== false)
        return invalid();
    }
    if (stats.inFlight >= config.maxPending) {
      stats.busy++;
      return rpcError(id, -32002, 'Busy. Request was not forwarded.');
    }
    stats.inFlight++;
    try {
      const call = applySearchDefaults(request, config).request;
      const normalized = { name: params.name, arguments: call.params.arguments ?? {} };
      if (config.fastSearch && isQuickSearchCandidate(call)) {
        // Fall back on errors or misses. Do not retry writes under any circumstances.
        try {
          const hit = await quick.call(normalized);
          const parsed = parseQuickOutput(JSON.stringify(hit), id);
          if (parsed.response) {
            stats.fast++;
            return parsed.response;
          }
        } catch {
          logEvent('quick-fallback');
        }
      }
      stats.forwarded++;
      const result = await backend.call(normalized);
      if (!result || !Array.isArray(result.content)) throw Error('Malformed backend response');
      if (result.isError) stats.failed++;
      if (result.isError)
        return success({
          isError: true,
          content: [
            { type: 'text', text: 'Memory tool failed. Check inputs and run the local doctor.' },
          ],
        });
      let body = JSON.stringify(success(result));
      if (params.name === SEARCH_TOOL)
        body = boundSearchResponse(
          body,
          'application/json',
          id,
          normalized.arguments.max_response_chars,
        ).body;
      if (params.name === 'memory_conflicts') body = boundedConflicts(body, 'application/json', id);
      return JSON.parse(budgetResult(body, 'application/json', call));
    } catch (err) {
      stats.failed++;
      const code = [
        'WORKER_TIMEOUT',
        'WORKER_EXIT',
        'PIPE_CLOSED',
        'CATALOG_MISMATCH',
        'SPAWN_FAILED',
        'INVALID_CATALOG',
        'REPLY_TOO_LARGE',
      ].includes(err.code)
        ? err.code
        : 'WORKER_FAILURE';
      logEvent('call-failed', { code });
      const note = readers.has(params.name)
        ? 'Run node memory.mjs doctor.'
        : 'Write state unknown. Verify before retrying.';
      return rpcError(id, -32000, code + '. ' + note);
    } finally {
      stats.inFlight--;
    }
  }
  return {
    dispatch,
    stats,
    profile: config.profile,
    close() {
      quick.close();
      backend.close();
    },
  };
}

export function serve(port = settings.port, app = gateway()) {
  if (app.profile === 'maintenance') throw Error('Use private stdio for maintenance');
  const json = (res, code, obj) =>
    res
      .writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(obj));
  const server = http.createServer(async (req, res) => {
    if (
      Object.hasOwn(req.headers, 'origin') ||
      req.headers.host !== '127.0.0.1:' + server.address()?.port
    )
      return res.writeHead(403).end();
    if (req.url === '/healthz' && req.method === 'GET')
      return json(res, 200, { ok: true, ...app.stats });
    if (req.url !== '/mcp') return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    if (req.headers['mcp-protocol-version'] && !versions.has(req.headers['mcp-protocol-version']))
      return res.writeHead(400).end();
    let message;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1048576) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return json(res, 400, rpcError(null, -32700, 'Parse error'));
    }
    try {
      const out = await app.dispatch(message);
      if (!out) return res.writeHead(202).end();
      return json(res, out.error?.code === -32600 ? 400 : 200, out);
    } catch {
      return json(res, 500, rpcError(null, -32603, 'Internal error'));
    }
  });
  server.on('close', () => app.close());
  server.on('error', () => {
    app.close();
    console.error('Cannot listen on requested loopback port');
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => logEvent('proxy-ready', { port: server.address().port }));
  return server;
}

export function launch(port = settings.port, app = gateway()) {
  const server = serve(port, app);
  const end = () => server.close();
  if (process.send) process.once('disconnect', end);
  process.once('SIGINT', end);
  process.once('SIGTERM', end);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Accept the previous launcher's unused third positional argument on upgrades.
  const [file, p, , idle] = process.argv.slice(2);
  const port = Number(p ?? settings.port),
    backendIdleMs = Number(idle ?? settings.backendIdleMs);
  if (
    !Number.isInteger(port) ||
    port <= 1024 ||
    port > 65535 ||
    !Number.isSafeInteger(backendIdleMs) ||
    backendIdleMs < 1000
  )
    throw Error('Invalid port or idle time');
  launch(port, gateway(loadCatalog(file), { ...settings, port, backendIdleMs }));
}

export {
  applySearchDefaults,
  boundSearchResponse,
  createIdleTracker,
  isQuickSearchCandidate,
  parseQuickOutput,
  QUICK_SEARCH_TIMEOUT_MS,
  QUICK_SEARCH_MAX_CONCURRENCY,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_DEFAULT_MAX_CHARS,
};
