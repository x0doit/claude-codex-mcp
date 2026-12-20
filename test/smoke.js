#!/usr/bin/env node
'use strict';
/*
 * Smoke test: start the MCP server, list its tools and list Codex chats through a real `codex app-server`.
 * Runs on Windows, macOS and Linux (CI). Needs a codex binary (desktop app or `npm i -g @openai/codex`).
 *   EXPECT_BIN=<path>   fail unless the server started exactly this codex binary
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccm-smoke-'));
const logFile = path.join(dir, 'bridge.log');
const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
  env: { ...process.env, CODEX_BRIDGE_CWD: path.join(dir, 'project'), CODEX_BRIDGE_LOG: logFile },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const waiting = new Map();
let buf = '';
child.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  }
});
let next = 1;
const call = (method, params) => new Promise(res => {
  const id = next++;
  waiting.set(id, res);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const fail = m => { console.error('FAIL: ' + m); try { console.error(fs.readFileSync(logFile, 'utf8').slice(-3000)); } catch {} process.exit(1); };
setTimeout(() => fail('timeout'), 150000).unref();

(async () => {
  const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  if (!init.result || !init.result.serverInfo) fail('initialize: ' + JSON.stringify(init));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await call('tools/list', {});
  const names = (list.result.tools || []).map(t => t.name).sort().join(',');
  console.log('tools:', names);
  if (names !== 'archive,chats,image,read,send,stop,wait') fail('unexpected tools ' + names);
  for (const t of list.result.tools) {
    const a = t.annotations || {};
    for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) if (typeof a[k] !== 'boolean') fail(t.name + ' has no ' + k);
  }
  const readOnly = list.result.tools.filter(t => t.annotations.readOnlyHint).map(t => t.name).sort().join(',');
  if (readOnly !== 'chats,read') fail('unexpected read-only tools ' + readOnly);
  const idle = await call('tools/call', { name: 'stop', arguments: { thread_id: 'none' } });
  if (idle.result.isError || !/Nothing is running/.test(idle.result.content[0].text)) fail('stop on an idle chat: ' + JSON.stringify(idle.result));
  const stray = await call('tools/call', { name: 'wait', arguments: { thread_id: 'none' } });
  if (!stray.result.isError || !/`read`/.test(stray.result.content[0].text)) fail('wait on a foreign chat: ' + JSON.stringify(stray.result));
  const chats = await call('tools/call', { name: 'chats', arguments: { limit: 3 } });
  const text = (chats.result.content || []).map(c => c.text).join('\n');
  console.log('chats ->', chats.result.isError ? 'ERROR' : 'ok', '|', text.slice(0, 300));
  const log = fs.readFileSync(logFile, 'utf8');
  const spawned = (log.match(/spawn (.+?) (?:-c |app-server)/) || [])[1];
  console.log('codex binary:', spawned);
  if (chats.result.isError) fail('chats returned an error');
  if (!spawned) fail('codex app-server was not started');
  if (process.env.EXPECT_BIN && path.resolve(spawned) !== path.resolve(process.env.EXPECT_BIN)) fail('expected ' + process.env.EXPECT_BIN);
  console.log('PASS on', process.platform);
  child.kill();
  process.exit(0);
})().catch(e => fail(e.stack));
