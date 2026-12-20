#!/usr/bin/env node
'use strict';
/*
 * claude-codex-mcp — MCP server that lets Claude talk to the Codex desktop app.
 * Author: Daniel Chepela (x0doit) — https://github.com/x0doit — https://x0do.it
 * License: Apache-2.0 — keep the NOTICE file (author + original repository) in any copy or fork
 *
 *   claude mcp add claude-codex --scope user -- node /path/to/claude-codex-mcp/src/server.js
 *
 * Settings (environment):
 *   CODEX_BRIDGE_CWD       Codex project folder new chats go to (default ~/claude-codex, created if missing)
 *   CODEX_BRIDGE_KEEP_MCP  comma-separated Codex MCP servers to leave enabled in bridge chats (default none)
 *   CODEX_BRIDGE_BIN       full path to the codex binary, when it cannot be found next to the desktop app
 *
 * Transport: MCP over stdio, one JSON-RPC message per line. No dependencies.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexBridge } = require('./bridge');

const LOG_FILE = process.env.CODEX_BRIDGE_LOG || path.join(__dirname, '..', 'bridge.log');
const PROJECT_DIR = process.env.CODEX_BRIDGE_CWD || path.join(os.homedir(), 'claude-codex');
try { fs.mkdirSync(PROJECT_DIR, { recursive: true }); } catch { /* the bridge reports it later if it matters */ }

function log(line) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging must never break the server */ }
}

const bridge = new CodexBridge({
  cwd: PROJECT_DIR,
  log,
  keepMcp: (process.env.CODEX_BRIDGE_KEEP_MCP || '').split(',').map(s => s.trim()).filter(Boolean),
});

// Effort for work Codex does itself through `send` (animations, multi-step assets).
const SEND_EFFORT = process.env.CODEX_BRIDGE_SEND_EFFORT || 'high';

const INSTRUCTIONS = [
  'This server («claude-codex», by x0doit) is a bridge to Codex, the OpenAI agent in the user\'s Codex desktop app (same PC, the user\'s own ChatGPT account). It can generate and edit raster pictures, make animations, give second opinions and carry out delegated tasks.',
  'Scope. `image` covers raster pictures (illustration, background, sticker, texture, icon, cover); `send` covers animations (GIF, APNG, WebP), second opinions and delegated work. Use the danger-full-access sandbox only when the user asks for it.',
  'Cost. Usage counts against the user\'s ChatGPT/Codex plan. Past the weekly limit, turns can spend paid Codex credits; the result then says so.',
  'Quality. A picture is drawn by a separate image model, so the agent\'s mode does not improve it — the lever is your spec. For work Codex does itself (`send`: animations, multi-step assets) the lever is a detailed brief: the same animation came out plain from a one-line request and rich from a brief that named every motion and asked Codex to check its own result. High effort is the default; Ultra matched it in both tests and only took longer.',
  `Every chat started here is created in the Codex project folder ${PROJECT_DIR} and shows up in the Codex sidebar titled «Claude · …», so the user can read what you asked and what Codex answered. Test and throwaway chats can be moved out of it with \`archive\`.`,
  'Write messages to Codex in the user\'s language, as to a colleague, and make the first message of a chat self-contained: Codex knows nothing about your conversation with the user. The spec inside `image` goes in English, because it reaches the image model word for word.',
  'Pictures: use `image`. It verifies what came back (real size, whether the background is really transparent), tidies the alpha channel in the saved copy and returns a preview flattened on a checkerboard. Judge transparent images by that preview, not by opening the PNG with the file viewer: the viewer drops the alpha channel and shows the picture on black with specks that are not in the file. Look at every result before using it; to fix one, continue its chat (thread_id) with a single targeted change.',
  'Animations (GIF, APNG, WebP): use `send` with `images` (the character or key art as reference) and `writable_dirs` (the output folder). Say where to save the file, what exactly should move (a bare "waves" gets a bare arm swing), ask Codex to keep the frames next to it and to check the seams and the loop itself. A short loop takes two to four minutes. GIF has only on/off transparency, so for soft edges ask for APNG or WebP, or take the PNG frames.',
].join('\n');

const WAIT = {
  type: 'number',
  description: 'How long to wait for the answer, in seconds (5–3000). If Codex is not done by then the call returns with status STILL RUNNING and `wait` picks it up.',
};

// Hints follow the worst case: `send` can run commands and change files, `image` and `wait` overwrite save_to.
const TOOLS = [
  {
    name: 'send',
    annotations: { title: 'Send a message to Codex', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      'Send a message to Codex and return its answer. Without thread_id a new chat is created in the bridge\'s Codex project folder; ' +
      'with thread_id the message continues that chat (if the user has the chat open in the Codex app, the message is sent through the app and appears there live). ' +
      'Codex works in a sandbox: it reads anything, writes only inside the project folder and the writable_dirs you pass, and has no network for shell commands unless you set network. ' +
      'If the answer takes longer than wait_seconds, the result says STILL RUNNING: call `wait` to get the rest, or `stop` to interrupt. For a single picture use `image`; to look at a chat without writing into it use `read`.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The message for Codex, in the user\'s language. Give paths as absolute paths.' },
        thread_id: { type: 'string', description: 'Chat to continue: the thread_id from an earlier result or from `chats`. Omit to start a new chat.' },
        title: { type: 'string', description: 'Title of a new chat, shown in the Codex sidebar after «Claude · ». Default: first line of the message.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Local image files to attach so Codex can see them (screenshots, renders, references).' },
        effort: {
          type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Reasoning effort, default high. Do not go lower to save time on real work. `ultra` adds sub-agents: in two side-by-side tests (a picture, an animation) it gave the same result as high and took 1.2–1.5× longer, so keep it for large multi-part jobs or when the user asks.',
        },
        model: { type: 'string', description: 'Codex model id. Default: the model set in the user\'s Codex config.' },
        sandbox: {
          type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Default workspace-write. Use danger-full-access only when the user asked for it. Ignored when the message goes through the app, which applies the chat\'s own setting.',
        },
        writable_dirs: { type: 'array', items: { type: 'string' }, description: 'Extra folders Codex may write to in this and later turns (absolute paths), e.g. the project you are working on.' },
        network: { type: 'boolean', description: 'Let Codex\'s shell commands reach the network (downloads, package installs). Default false.' },
        wait_seconds: { ...WAIT, description: WAIT.description + ' Default 300.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'image',
    annotations: { title: 'Generate or edit an image', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      'Have Codex generate or edit a raster image with its built-in image generation, and copy the result to save_to. ' +
      'The picture is drawn by a separate image model; Codex hands it your prompt word for word, so quality comes from how the prompt is written and from you looking at the result (a preview with transparency shown as a checkerboard comes back, plus the real size). ' +
      'Takes about 30 s, or about 40 s with a transparent background (ask for transparency only when it is needed). Several pictures: call `image` for each in parallel — they finish in about the time of one. ' +
      'Output is PNG of about 1.5 megapixels: 1254×1254 square, 941×1672 for 9:16, 1672×941 for 16:9; resize or crop it yourself for exact sizes. ' +
      'To refine a result, call again with the returned thread_id and name the one thing to change, repeating what must stay the same. ' +
      'An existing file at save_to is overwritten.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'The spec for the image model, best in English, as short labeled lines in this order (use the ones that help): ' +
            'Use case (photorealistic-natural, product-mockup, ui-mockup, infographic-diagram, ads-marketing, logo-brand, illustration-story, stylized-concept …); ' +
            'Asset type (where it will be used); Scene/backdrop; Subject; Style/medium; Composition/framing (viewpoint, margins, empty space for captions); Lighting/mood; Color palette; ' +
            'Text (verbatim): the exact words in quotes with their typography; Constraints; Avoid. ' +
            'Be specific rather than long. For a photo say `photorealistic` and name real textures. With references say what each one is for (Image 1: character, Image 2: style).',
        },
        mode: {
          type: 'string', enum: ['checked', 'direct'],
          description: 'Default `checked`: one generation with your prompt passed as is, then Codex inspects the result at full resolution and regenerates only on a real fault (wrong letter, missing required element, broken anatomy, wrong frame or background); when nothing is wrong this adds a few seconds. `direct`: no inspection — for bulk drafts.',
        },
        edit: { type: 'boolean', description: 'true when the first reference is the picture to change (keep everything not named in the prompt). Default false: references guide character and style of a new picture.' },
        save_to: { type: 'string', description: 'Where to put the result: a file path (the extension is replaced by the real one, normally .png) or a folder path ending with a slash. Several images get _2, _3. Without it the result stays in ~/.codex/generated_images and its path is returned.' },
        references: { type: 'array', items: { type: 'string' }, description: 'Local images to edit or to use as reference.' },
        size: { type: 'string', description: 'Format in words, e.g. «square 1:1», «vertical 9:16», «wide cover 16:9» (any language).' },
        transparent: { type: 'boolean', description: 'Ask for a transparent background (PNG with alpha). The result is verified: the report says how much of the canvas is transparent, or warns if no transparency came.' },
        trim: { type: 'boolean', description: 'Crop the saved file to the subject (with a small margin). Only for transparent images.' },
        clean_alpha: { type: 'boolean', description: 'Default true: in the saved copy, invisible alpha dust (alpha ≤ 4) becomes fully transparent and almost-solid pixels (alpha ≥ 250) fully solid, so trimming, outlines and engines behave. Pass false for a byte-identical copy of Codex\'s file.' },
        thread_id: { type: 'string', description: 'Continue an image chat to refine its result. Omit for a new picture.' },
        title: { type: 'string', description: 'Title of a new chat in the Codex sidebar. Default: the start of the prompt.' },
        wait_seconds: { ...WAIT, description: WAIT.description + ' Default 480 (900 in checked mode).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'wait',
    annotations: { title: 'Wait for a running answer', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description: 
      'Wait for an answer that was STILL RUNNING when `send` or `image` returned. Blocks until Codex finishes or wait_seconds runs out; it sends nothing to Codex and can be called again. ' +
      'Returns the status, the answer text, image paths, changed files and plan usage, and saves the image if `image` was given save_to. If Codex is still working, it returns STILL RUNNING with the latest note. ' +
      'Works only for chats this session sent a message to; for any other chat use `read`.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: 'The chat to wait for.' },
        wait_seconds: { ...WAIT, description: WAIT.description + ' Default 300.' },
      },
      required: ['thread_id'],
    },
  },
  {
    name: 'read',
    annotations: { title: 'Read a Codex chat', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 
      'Read the last turns of a Codex chat, oldest first: what was asked, what Codex answered, paths of generated images, the status of each turn. Works for any chat, including ones the user had with Codex themself. ' +
      'Changes nothing and sends nothing to Codex; long messages are cut. Get the thread_id from `chats`; to continue the conversation use `send`, to wait for an answer this session asked for use `wait`.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: 'The chat to read: an id from `chats` or from an earlier result.' },
        turns: { type: 'number', description: 'How many of the latest turns to show (1–30). Default 3.' },
      },
      required: ['thread_id'],
    },
  },
  {
    name: 'chats',
    annotations: { title: 'List Codex chats', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 
      'List recent Codex chats, most recently updated first. Each entry has the thread id, time of the last update, title, working folder and a mark when Codex is answering there for this session. ' +
      'By default only chats made through this bridge; all=true lists every interactive chat in the user\'s Codex. Read-only. Use it to find a thread_id for `read`, `send` or `archive`; it does not show the messages.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many chats (1–100). Default 15.' },
        all: { type: 'boolean', description: 'Include the user\'s own Codex chats.' },
      },
    },
  },
  {
    name: 'archive',
    annotations: { title: 'Archive Codex chats', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Move Codex chats to its archive: they leave the sidebar and the project and can be restored in Codex. Nothing is deleted. Use it to clear out test and throwaway chats when the user asks to tidy up; do not archive chats the user started themself unless they name them. ' +
      'Returns one line per chat: archived, or not archived with the reason. A chat where this session\'s answer is still running is skipped: `stop` it or `wait` first.',
    inputSchema: {
      type: 'object',
      properties: { thread_ids: { type: 'array', items: { type: 'string' }, description: 'The chats to archive (ids from `chats` or from earlier results).' } },
      required: ['thread_ids'],
    },
  },
  {
    name: 'stop',
    annotations: { title: 'Interrupt a running answer', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 
      'Interrupt the answer Codex is working on, when it is no longer needed or went the wrong way. Returns the status and the text Codex had written so far; files it has already changed stay changed, and the chat can be continued with `send`. ' +
      'If nothing is running, it says so and does nothing. Works only for chats this session sent a message to. To let Codex finish, use `wait` instead.',
    inputSchema: {
      type: 'object',
      properties: { thread_id: { type: 'string', description: 'The chat to interrupt: the thread_id returned by `send` or `image`.' } },
      required: ['thread_id'],
    },
  },
];

async function callTool(name, a) {
  switch (name) {
    case 'send':
      return bridge.send({
        message: a.message, threadId: a.thread_id, title: a.title, images: a.images, effort: a.effort || SEND_EFFORT,
        model: a.model, sandbox: a.sandbox, writableDirs: a.writable_dirs, network: !!a.network, waitSeconds: a.wait_seconds,
      });
    case 'image':
      return bridge.image({
        prompt: a.prompt, saveTo: a.save_to, references: a.references, size: a.size, transparent: !!a.transparent,
        trim: !!a.trim, clean: a.clean_alpha !== false, edit: !!a.edit, mode: a.mode, effort: a.effort,
        threadId: a.thread_id, title: a.title, waitSeconds: a.wait_seconds,
      });
    case 'wait':
      return bridge.wait({ threadId: a.thread_id, waitSeconds: a.wait_seconds });
    case 'read':
      return bridge.read({ threadId: a.thread_id, turns: a.turns });
    case 'chats':
      return bridge.list({ limit: a.limit, all: !!a.all });
    case 'archive':
      return bridge.archive({ threadIds: a.thread_ids });
    case 'stop':
      return bridge.stop({ threadId: a.thread_id });
    default:
      throw new Error('unknown tool: ' + name);
  }
}

// ------------------------------------------------------------------ MCP over stdio

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  if (!method) return; // a response to something this server never asks
  try {
    switch (method) {
      case 'initialize':
        write({
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: (params && typeof params.protocolVersion === 'string') ? params.protocolVersion : '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'claude-codex', title: 'Claude ↔ Codex bridge (by x0doit)', version: '1.3.1' },
            instructions: INSTRUCTIONS,
          },
        });
        return;
      case 'ping':
        write({ jsonrpc: '2.0', id, result: {} });
        return;
      case 'tools/list':
        write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      case 'tools/call': {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        const token = params && params._meta && params._meta.progressToken;
        const started = Date.now();
        // Long answers: keep the client informed so it does not give up on the call.
        const ticker = token === undefined || token === null ? null : setInterval(() => {
          const s = Math.round((Date.now() - started) / 1000);
          write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: s, message: `Codex is working (${s} s)` } });
        }, 10000);
        log(`call ${name} ${JSON.stringify(args).slice(0, 300)}`);
        try {
          const res = await callTool(name, args);
          log(`done ${name} in ${Math.round((Date.now() - started) / 1000)} s`);
          const content = [{ type: 'text', text: res.text }];
          // Show the picture right in the result, flattened on a checkerboard, so transparency is visible.
          for (const p of res.previews || []) content.push({ type: 'image', data: p.data.toString('base64'), mimeType: 'image/png' });
          write({ jsonrpc: '2.0', id, result: { content, isError: false } });
        } catch (err) {
          log(`fail ${name}: ${err.message}`);
          write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Codex bridge error: ' + err.message }], isError: true } });
        } finally {
          if (ticker) clearInterval(ticker);
        }
        return;
      }
      default:
        if (isRequest) write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
        return;
    }
  } catch (err) {
    log('handler error: ' + (err && err.stack || err));
    if (isRequest) write({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err && err.message || err) } });
  }
}

let pendingInput = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  pendingInput += chunk;
  let nl;
  while ((nl = pendingInput.indexOf('\n')) !== -1) {
    const line = pendingInput.slice(0, nl).trim();
    pendingInput = pendingInput.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { log('bad json from client: ' + line.slice(0, 200)); continue; }
    if (Array.isArray(msg)) msg.forEach(m => { handle(m); });
    else handle(msg);
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  log('client closed the connection, shutting down');
  try { await bridge.shutdown(); } catch { /* nothing left to clean */ }
  process.exit(0);
}
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', err => log('uncaught: ' + (err && err.stack || err)));
process.on('unhandledRejection', err => log('unhandled rejection: ' + (err && err.stack || err)));

log(`bridge started, project folder ${PROJECT_DIR}`);
