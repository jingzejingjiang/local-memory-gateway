// Desktop bridge for an existing loopback gateway. The portable CLI can run stdio directly.
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { settings, endpoint, SOURCE } from './memory-config.mjs';
import { stdio } from './memory.mjs';

const supervisor = path.join(SOURCE, 'shared-server-supervisor.mjs');
const init = {
  jsonrpc: '2.0',
  id: 0,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'memory-bridge', version: '0.2.0' },
  },
};
async function post(message, timeout) {
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status === 202) return null;
  const reply = await response.json();
  if (reply?.jsonrpc !== '2.0' || reply.id !== message?.id) throw Error('Unexpected response');
  return reply;
}
async function ready() {
  const check = async () => {
    const result = (await post(init, 2500))?.result;
    return result?.serverInfo?.name === 'memory' && ['0.1.0', '0.2.0'].includes(result.serverInfo.version);
  };
  try {
    if (await check()) return;
  } catch (e) {
    if (e.cause?.code !== 'ECONNREFUSED' || process.platform !== 'win32' || !fs.existsSync(supervisor))
      throw e;
    const child = spawn(process.execPath, [supervisor], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    for (let i = 0; i < 32; i++) {
      await delay(250);
      if (await check().catch(() => false)) return;
    }
  }
  throw Error('Memory gateway unavailable');
}
let boot;
await stdio(async (message) => {
  try {
    await (boot ??= ready());
    return await post(message, settings.startupMs + settings.requestMs + 5000);
  } catch (err) {
    boot = undefined;
    if (message?.id == null) return null;
    throw err;
  }
});
