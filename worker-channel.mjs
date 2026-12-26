import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { PYTHON, SOURCE, ROOT, settings, memoryEnvironment } from './memory-config.mjs';

export const failure = (code) => Object.assign(new Error(code), { code });
export const CORE = [
  'memory_search',
  'memory_list',
  'memory_detail',
  'memory_store',
  'mistake_note_search',
  'mistake_note_add',
];
const excluded = new Set(['memory_ingest', 'memory_harvest']);
export function checkCatalog(value) {
  const tools = value?.tools?.tools;
  if (
    value?.initialize?.serverInfo?.name !== 'memory' ||
    !Array.isArray(tools) ||
    !CORE.every((n) => tools.some((t) => t.name === n && t.inputSchema?.type === 'object')) ||
    new Set(tools.map((t) => t.name)).size !== tools.length ||
    tools.some((t) => excluded.has(t.name))
  )
    throw failure('INVALID_CATALOG');
  return value;
}

// Each peer owns its sequence. Different HTTP sessions can reuse the same request ID.
class Peer {
  constructor(kind, log) {
    this.kind = kind;
    this.log = log;
    this.pending = new Map();
    this.seq = 0;
    this.closed = false;
    const quick = kind === 'quick';
    const args = quick ? ['quick_memory.py', '--pipe'] : ['memory_worker.py', 'server'];
    this.proc = spawn(PYTHON, ['-I', '-B', '-u', '-X', 'utf8', path.join(SOURCE, args[0]), args[1]], {
      cwd: ROOT,
      env: memoryEnvironment(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const p = this.proc;
    p.once('error', () => this.close('SPAWN_FAILED'));
    p.once('exit', () => this.close('WORKER_EXIT'));
    p.stdin.on('error', () => this.close('PIPE_CLOSED'));
    p.stdout.on('error', () => this.close('PIPE_CLOSED'));
    p.stdout.setEncoding('utf8');
    let buf = '';
    p.stdout.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > (quick ? 262144 : 16 * 1024 * 1024)) return this.close('REPLY_TOO_LARGE');
      let end;
      while ((end = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, end).trim();
        buf = buf.slice(end + 1);
        if (!line) continue;
        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          return this.close('BAD_WORKER_REPLY');
        }
        if (reply?.id == null) continue;
        if (this.closed) return;
        if (reply.method === 'ping') {
          this.send({ jsonrpc: '2.0', id: reply.id, result: {} });
          continue;
        }
        if (reply.method) continue;
        const waiter = this.pending.get(reply.id);
        if (!waiter) continue;
        this.pending.delete(reply.id);
        clearTimeout(waiter.timer);
        if (reply.error || !Object.hasOwn(reply, 'result')) waiter.reject(failure('WORKER_ERROR'));
        else waiter.resolve(reply.result);
      }
    });
  }
  send(obj) {
    if (this.closed) throw failure('PIPE_CLOSED');
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  }
  request(method, params, timeout) {
    if (this.closed) return Promise.reject(failure('PIPE_CLOSED'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close('WORKER_TIMEOUT'), timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch {
        this.close('PIPE_CLOSED');
      }
    });
  }
  close(reason = 'STOP') {
    if (this.closed) return;
    this.closed = true;
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(failure(reason));
    }
    this.pending.clear();
    this.log(this.kind + '-stop', { reason, pid: this.proc.pid });
    this.proc.stdin.end();
    if (this.proc.exitCode === null && this.proc.pid) {
      const kill = setTimeout(
        () => {
          if (this.proc.exitCode === null) this.proc.kill();
        },
        reason === 'IDLE' || reason === 'STOP' ? 2500 : 50,
      );
      kill.unref();
      this.proc.once('exit', () => clearTimeout(kill));
    }
  }
}

async function handshake(peer) {
  const init = await peer.request(
    'initialize',
    {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'local-memory-gateway', version: '0.2.0' },
    },
    settings.startupMs,
  );
  peer.send({ method: 'notifications/initialized' });
  const list = await peer.request('tools/list', {}, settings.startupMs);
  if (!Array.isArray(list?.tools) || list.nextCursor) throw failure('INVALID_CATALOG');
  return checkCatalog({
    initialize: {
      protocolVersion: init.protocolVersion,
      serverInfo: init.serverInfo,
      capabilities: { tools: {} },
    },
    tools: { tools: list.tools.filter((t) => !excluded.has(t.name)) },
  });
}
export async function buildCatalog() {
  const peer = new Peer('backend', () => {});
  try {
    return await handshake(peer);
  } finally {
    peer.close();
  }
}

export function createIdleTracker({ arm, cancel } = {}) {
  let active = 0;
  return {
    acquire() {
      if (typeof cancel === 'function') cancel();
      active += 1;
    },
    release() {
      if (active === 0) return false;
      active -= 1;
      if (active !== 0) return false;
      return typeof arm === 'function' && arm() === true;
    },
    get active() {
      return active;
    },
  };
}

// One cold start per worker. Fast reads never prolong the lifetime of the semantic backend.
export function channel(kind, catalog, log, idleMs) {
  let peer,
    ready,
    timer,
    stopped = false;
  const idle = createIdleTracker({
    arm() {
      if (stopped || !peer || peer.closed) return false;
      timer = setTimeout(() => peer.close('IDLE'), idleMs);
      return true;
    },
    cancel() {
      clearTimeout(timer);
    },
  });
  const quick = kind === 'quick';
  async function start(p) {
    if (!quick) {
      const live = await handshake(p);
      const byName = new Map(live.tools.tools.map((t) => [t.name, t]));
      for (const t of catalog.tools.tools) {
        if (!isDeepStrictEqual(t.inputSchema, byName.get(t.name)?.inputSchema))
          throw failure('CATALOG_MISMATCH');
      }
    }
    log(kind + '-ready', { pid: p.proc.pid });
  }
  async function call(params) {
    if (stopped) throw failure('STOP');
    idle.acquire();
    try {
      if (!peer || peer.closed) {
        const p = (peer = new Peer(kind, log));
        ready = start(p).catch((err) => {
          p.close('START_FAILED');
          throw err;
        });
      }
      const p = peer;
      await ready;
      return await p.request('tools/call', params, quick ? settings.quickTimeoutMs : settings.requestMs);
    } finally {
      idle.release();
    }
  }
  return {
    call,
    close() {
      stopped = true;
      clearTimeout(timer);
      peer?.close();
    },
  };
}
