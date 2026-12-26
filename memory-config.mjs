import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
export const SOURCE = fileURLToPath(new URL('.', import.meta.url));
export const ROOT = path.resolve(env.MEMORY_HOME || env.ZCODE_MEMORY_HOOK_ROOT || SOURCE);
export const CONFIG = path.join(ROOT, 'memory.settings.json');
export const CATALOG = path.join(ROOT, 'state', 'memory-catalog.json');
const MEMORY_CLI = env.MEMORY_CLI;

const ranges = {
  port: [8765, 1025, 65535],
  embeddingThreads: [0, 0, 32],
  backendIdleMs: [180000, 1000, 3600000],
  quickIdleMs: [12000, 1000, 120000],
  startupMs: [25000, 1000, 120000],
  requestMs: [30000, 1000, 120000],
  quickTimeoutMs: [1200, 100, 5000],
  maxPending: [24, 1, 128],
  limit: [5, 1, 100],
  maxChars: [3000, 128, 100000],
};
const defaults = {
  ...Object.fromEntries(Object.entries(ranges).map(([k, [v]]) => [k, v])),
  profile: 'daily',
  dataDir: 'data',
  python: '',
  fastSearch: true,
  mappedEmbeddings: false,
  compactTokenizer: false,
  indexedSearch: true,
  offline: false,
  logs: true,
  skipDocumentConflicts: false,
};

export function settingsFor(input = {}, overrides = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw Error('Expected settings object');
  for (const k of Object.keys(input))
    if (!Object.hasOwn(defaults, k)) throw Error('Unknown setting: ' + k);
  const values = { ...defaults, ...input };
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) values[key] = value;
  for (const [key, [, lo, hi]] of Object.entries(ranges)) {
    const n = values[key];
    if (!Number.isInteger(n) || n < lo || n > hi)
      throw Error('Invalid ' + key + ' (' + lo + '..' + hi + ')');
  }
  for (const k of ['fastSearch', 'offline', 'logs', 'skipDocumentConflicts', 'mappedEmbeddings', 'compactTokenizer', 'indexedSearch'])
    if (typeof values[k] !== 'boolean') throw Error('Invalid ' + k);
  if (!['daily', 'readonly', 'maintenance'].includes(values.profile)) throw Error('Invalid profile');
  if (typeof values.python !== 'string' || typeof values.dataDir !== 'string' || !values.dataDir.trim())
    throw Error('Invalid path setting');
  return Object.freeze(values);
}
const numberEnv = (name) => (env[name] === undefined ? undefined : Number(env[name]));
const input = fs.existsSync(CONFIG)
  ? JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''))
  : {};
export const settings = settingsFor(input, {
  port: numberEnv('MEMORY_SHARED_PORT'),
  backendIdleMs: numberEnv('MEMORY_IDLE_MS'),
  python: env.MEMORY_PYTHON,
  profile: env.MEMORY_PROFILE,
});
const cliPython =
  env.MEMORY_CLI &&
  path.resolve(path.dirname(MEMORY_CLI), process.platform === 'win32' ? '../python.exe' : 'python');
export const PYTHON =
  settings.python || cliPython || (process.platform === 'win32' ? 'python' : 'python3');
export const DATA = path.resolve(ROOT, settings.dataDir);
export const DB = path.join(DATA, 'sqlite_vec.db');
export const endpoint = 'http://127.0.0.1:' + settings.port + '/mcp';

// Only explicitly needed variables cross the subprocess boundary.
export function memoryEnvironment() {
  const keep =
    /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|HOMEDRIVE|HOMEPATH|LANG|LC_ALL|VIRTUAL_ENV|HF_HOME|HF_ENDPOINT|HF_HUB_CACHE|HF_HUB_OFFLINE|TRANSFORMERS_OFFLINE|SSL_CERT_FILE|REQUESTS_CA_BUNDLE|XDG_CACHE_HOME)$/i;
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => keep.test(k))),
    ...(settings.mappedEmbeddings ? { MEMORY_MAPPED_DIR: path.join(ROOT, 'model-cache') } : {}),
    ...(settings.embeddingThreads ? {
      MEMORY_EMBEDDING_THREADS: String(settings.embeddingThreads),
      OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1', OMP_NUM_THREADS: '1',
      TOKENIZERS_PARALLELISM: 'false',
    } : {}),
    ...(settings.compactTokenizer ? { MEMORY_VOCAB_DIR: path.join(ROOT, 'model-cache') } : {}),
    MEMORY_COMPACT_TOKENIZER: settings.compactTokenizer ? '1' : '0',
    MEMORY_INDEXED_SEARCH: settings.indexedSearch ? '1' : '0',
    MEMORY_SKIP_DOCUMENT_CONFLICTS: settings.skipDocumentConflicts ? '1' : '0',
    MCP_MEMORY_STORAGE_BACKEND: 'sqlite_vec',
    MCP_MEMORY_USE_ONNX: 'true',
    MCP_EMBEDDING_MODEL: 'paraphrase-multilingual-MiniLM-L12-v2',
    MCP_MEMORY_BASE_DIR: DATA,
    MCP_MEMORY_SQLITE_PATH: DB,
    MCP_MEMORY_BACKUPS_PATH: path.join(DATA, 'backups'),
    MCP_INIT_TIMEOUT: '120',
    MCP_MEMORY_SQLITE_PRAGMAS: 'busy_timeout=30000',
    MCP_CONSOLIDATION_ENABLED: 'false',
    MCP_SEMANTIC_DEDUP_ENABLED: 'false',
    HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
    PYTHONIOENCODING: 'utf-8',
    ...(settings.offline
      ? { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', MCP_MEMORY_ONNX_ALLOW_DOWNLOAD: 'false' }
      : {}),
  };
}
