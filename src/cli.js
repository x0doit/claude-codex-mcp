#!/usr/bin/env node
'use strict';
/*
 * claude-codex-mcp CLI — by Daniel Chepela (x0doit). Apache-2.0, see NOTICE. Original: https://github.com/x0doit/claude-codex-mcp
 * The bridge from a terminal, for checks without Claude:
 *   node cli.js send "текст" [--thread ID] [--title T] [--effort low] [--image FILE] [--writable DIR] [--network] [--wait 300]
 *   node cli.js image "описание" [--save FILE] [--ref FILE] [--edit] [--size "квадрат 1:1"] [--transparent] [--trim] [--raw]
 *                                [--mode direct|checked] [--model ID] [--tier priority|ultrafast] [--thread ID]
 *   node cli.js list [--all] [--limit 15]
 *   node cli.js read ID [--turns 3]
 */
const os = require('node:os');
const path = require('node:path');
const { CodexBridge } = require('./bridge');

function parse(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith('--') ? true : argv[++i];
    if (key === 'image' || key === 'ref' || key === 'writable') (flags[key] = flags[key] || []).push(value);
    else flags[key] = value;
  }
  return { pos, flags };
}

(async () => {
  const { pos, flags } = parse(process.argv.slice(2));
  const verbose = !!flags.verbose;
  const bridge = new CodexBridge({
    cwd: process.env.CODEX_BRIDGE_CWD || path.join(os.homedir(), 'claude-codex'),
    log: line => { if (verbose) console.error('[bridge] ' + line); },
  });
  let res;
  switch (pos[0]) {
    case 'send':
      res = await bridge.send({
        message: pos[1], threadId: flags.thread, title: flags.title, cwd: flags.cwd, images: flags.image,
        model: flags.model, effort: flags.effort, sandbox: flags.sandbox, writableDirs: flags.writable,
        network: !!flags.network, waitSeconds: flags.wait,
      });
      break;
    case 'image':
      res = await bridge.image({
        prompt: pos[1], saveTo: flags.save, references: flags.ref, size: flags.size, transparent: !!flags.transparent,
        trim: !!flags.trim, clean: !flags.raw, edit: !!flags.edit, mode: flags.mode, model: flags.model, serviceTier: flags.tier,
        threadId: flags.thread, title: flags.title, effort: flags.effort, waitSeconds: flags.wait,
      });
      break;
    case 'list':
      res = await bridge.list({ all: !!flags.all, limit: flags.limit });
      break;
    case 'read':
      res = await bridge.read({ threadId: pos[1], turns: flags.turns });
      break;
    default:
      console.error('usage: node cli.js send|image|list|read ...');
      process.exit(2);
  }
  console.log(res.text);
  await bridge.shutdown();
  process.exit(0);
})().catch(err => {
  console.error('FAILED: ' + err.message);
  process.exit(1);
});
