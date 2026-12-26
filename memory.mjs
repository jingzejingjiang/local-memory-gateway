#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { settings, CATALOG, PYTHON, DATA, DB, ROOT, memoryEnvironment } from './memory-config.mjs';
import { gateway, launch, loadCatalog, rpcError } from './lazy-memory-mcp.mjs';
import { buildCatalog } from './worker-channel.mjs';

export async function stdio(dispatch) {
  const pending = new Set();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (reply) => {
    if (reply != null) process.stdout.write(JSON.stringify(reply) + '\n');
  };
  for await (const line of input) {
    if (!line.trim()) continue;
    if (Buffer.byteLength(line) > 1048576) {
      write(rpcError(null, -32600, 'Message too large'));
      continue;
    }
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      write(rpcError(null, -32700, 'Parse error'));
      continue;
    }
    const task = Promise.resolve()
      .then(() => dispatch(request))
      .then(write, () =>
        write(rpcError(request?.id, -32000, 'Service unavailable. Verify writes before retrying.')),
      );
    pending.add(task);
    task.finally(() => pending.delete(task));
    if (pending.size >= settings.maxPending) await Promise.race(pending);
  }
  await Promise.all(pending);
}

async function doctor() {
  const report = {
    node: process.versions.node,
    profile: settings.profile,
    port: settings.port,
    fastSearch: settings.fastSearch,
    embeddingThreads: settings.embeddingThreads,
    indexedSearch: settings.indexedSearch,
    compactTokenizer: settings.compactTokenizer,
    mappedEmbeddings: settings.mappedEmbeddings,
    backendIdleMs: settings.backendIdleMs,
    offline: settings.offline,
  };
  try {
    const script = [
      'import json,sys,importlib.metadata as m,sqlite3,pathlib,os',
      'from tokenizers import Tokenizer',
      'db=pathlib.Path(os.environ["MCP_MEMORY_SQLITE_PATH"])',
      'con=sqlite3.connect(db.as_uri()+"?mode=ro",uri=True,timeout=1) if db.is_file() else None',
      'cols={r[1] for r in con.execute("pragma table_info(memories)")} if con else set()',
      'print(json.dumps(dict(python=sys.version.split()[0],service=m.version("mcp-memory-service"),mcp=m.version("mcp"),tokenizers=m.version("tokenizers"),encodeBatch=hasattr(Tokenizer,"encode_batch"),onnxruntime=m.version("onnxruntime"),sqlite=sqlite3.sqlite_version,dbReady={"content","content_hash","superseded_by","deleted_at","store","metadata","tags","created_at","memory_type"}<=cols)))',
    ].join('\n');
    Object.assign(
      report,
      JSON.parse(
        execFileSync(PYTHON, ['-I', '-B', '-c', script], {
          env: memoryEnvironment(),
          windowsHide: true,
          timeout: 6000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      ),
    );
  } catch {
    report.pythonCheck = 'failed';
  }
  try {
    const app = gateway(loadCatalog());
    report.tools = (
      await app.dispatch({ method: 'tools/list', jsonrpc: '2.0', id: 1 })
    ).result.tools.length;
    app.close();
  } catch {
    report.tools = 0;
  }
  report.tokenizerMode = 'upstream';
  if (settings.compactTokenizer) {
    try {
      const script = fileURLToPath(new URL('./compact_tokenizer.py', import.meta.url));
      const probe = [
        'from pathlib import Path',
        'import sys',
        'sys.path.insert(0,str(Path(sys.argv[1]).parent))',
        'from compact_tokenizer import CompactTokenizer',
        'path = Path.home()/".cache/mcp_memory/onnx_models/paraphrase-multilingual-MiniLM-L12-v2/tokenizer.json"',
        'enc = CompactTokenizer.from_file(str(path))',
        'print("packed" if getattr(enc,"packed",False) else "compact" if isinstance(enc,CompactTokenizer) else "upstream")',
      ].join('\n');
      report.tokenizerMode = execFileSync(PYTHON, ['-I', '-B', '-c', probe, script], {
        env: memoryEnvironment(), windowsHide: true, timeout: 15000, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      report.tokenizerMode = 'unavailable';
    }
  }
  if (settings.mappedEmbeddings) {
    try {
      const verifier = fileURLToPath(new URL('./prepare_model.py', import.meta.url));
      execFileSync(PYTHON, ['-I', '-B', verifier, '--check'], {
        env: { ...memoryEnvironment(), MEMORY_HOME: ROOT },
        windowsHide: true,
        timeout: 30000,
        stdio: 'ignore',
      });
      report.mappedCacheVerified = true;
    } catch {
      report.mappedCacheVerified = false;
      report.fix = 'Run prepare_model.py --check or disable mappedEmbeddings';
    }
  }
  report.ok = Boolean(
    report.dbReady && report.tools && report.encodeBatch && report.mappedCacheVerified !== false &&
      report.service === '12.3.1' && report.mcp === '1.30.0',
  );
  if (report.encodeBatch === false) report.fix = 'Install tokenizers==0.23.2 from requirements.txt';
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

function indexCommand(command) {
  const script = fileURLToPath(new URL('./memory_index.py', import.meta.url));
  execFileSync(PYTHON, ['-I', '-B', '-X', 'utf8', script, command], {
    env: memoryEnvironment(), windowsHide: true, stdio: 'inherit',
  });
}

async function main(command) {
  if (command === 'index-check') return indexCommand(command);
  if (command === 'index-repair') {
    if (settings.profile === 'readonly')
      throw Object.assign(Error(), { code: 'Read-only profile' });
    return indexCommand(command);
  }
  if (command === 'doctor') return doctor();
  if (command === 'init' || command === 'refresh') {
    fs.mkdirSync(DATA, { recursive: true });
    fs.mkdirSync(path.dirname(CATALOG), { recursive: true });
    if (command === 'init' && fs.existsSync(CATALOG))
      throw Object.assign(Error(), { code: 'Catalog already exists. Run node memory.mjs doctor.' });
    const fresh = command === 'init' && !fs.existsSync(DB) && settings.profile !== 'readonly';
    const catalog = await buildCatalog();
    if (fresh && settings.indexedSearch) indexCommand('new-empty');
    const write = (file) => fs.writeFileSync(file, JSON.stringify(catalog), { flag: 'wx', mode: 0o600 });
    if (command === 'refresh' && fs.existsSync(CATALOG)) {
      const stamp = CATALOG + '.' + process.pid + '-' + Date.now();
      write(stamp + '.new');
      fs.copyFileSync(CATALOG, stamp + '.backup', fs.constants.COPYFILE_EXCL);
      fs.renameSync(stamp + '.new', CATALOG);
    } else write(CATALOG);
    console.log('Catalog ready. Run node memory.mjs doctor.');
    return;
  }
  if (command === 'stdio') {
    const app = gateway();
    try {
      await stdio(app.dispatch);
    } finally {
      app.close();
    }
    return;
  }
  if (command === 'serve') {
    if (settings.profile === 'maintenance')
      throw Object.assign(Error(), { code: 'Use private stdio for maintenance' });
    launch();
    return;
  }
  if (command === 'settings') {
    console.log(
      JSON.stringify(
        {
          ...settings,
          python: settings.python ? 'custom' : 'auto',
          dataDir: settings.dataDir === 'data' ? 'data' : 'custom',
        },
        null,
        2,
      ),
    );
    return;
  }
  console.error('Usage: node memory.mjs init | refresh | doctor | index-check | index-repair | settings | stdio | serve');
  process.exitCode = 2;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch((err) => {
    console.error(
      err.code || 'Check configuration, catalog and Python dependency. Run node memory.mjs doctor.',
    );
    process.exitCode = 1;
  });
}
