'use strict';
/*
 * claude-codex-mcp — by Daniel Chepela (x0doit). Apache-2.0, see NOTICE. Original: https://github.com/x0doit/claude-codex-mcp
 *
 * Claude ↔ Codex bridge: start or continue a Codex chat, wait for the answer,
 * collect generated images, and keep the Codex desktop app's sidebar in step.
 *
 * Who runs a turn
 * ---------------
 * Codex allows one writer per chat: the process that has it loaded holds a lock
 * (~/.codex/thread-writer-locks) until that process exits. So:
 *   - a chat nobody has open is run by the bridge's own `codex app-server`, which is
 *     shut down as soon as the answer is in, handing the chat back;
 *   - a chat that is open in the desktop app is run by the app itself: the bridge asks
 *     the app window to send the message (it shows up live there) and reads the answer
 *     from the shared store.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CodexAppServer } = require('./codex-client');
const { CodexAppIpc, CodexAppTools } = require('./app-ipc');
const png = require('./png');

const PREVIEW_DIR = path.join(__dirname, 'previews');
const ANNOUNCE_RUNNING_AFTER_MS = 90000;
// The Codex model for bridge chats. Empty = whatever ~/.codex/config.toml says.
const DEFAULT_MODEL = process.env.CODEX_BRIDGE_MODEL || '';
// Model and speed tier of the agent that places an image call (not of the image model itself).
const IMAGE_MODEL = process.env.CODEX_BRIDGE_IMAGE_MODEL || DEFAULT_MODEL;
const IMAGE_TIER = process.env.CODEX_BRIDGE_IMAGE_TIER || '';
// "checked" image mode: effort of the agent while it checks its own result, and how many tries it
// gets. High and Ultra gave the same picture in the comparison; Ultra only took longer.
const CHECK_EFFORT = process.env.CODEX_BRIDGE_CHECK_EFFORT || 'high';
const CHECK_ATTEMPTS = 3;
const ORIGINATOR = 'claude_codex_bridge';
const TITLE_PREFIX = 'Claude · ';
const SANDBOXES = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };

// What Codex is told when it opens a question dialog: nobody can click in it here.
const NO_HUMAN = 'На вопросы в этом чате отвечает Claude, а не человек, и окно с вариантами ему недоступно. ' +
  'Реши сам; если без ответа никак — задай вопрос текстом в итоговом сообщении.';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class TurnState {
  constructor() {
    this.id = null;
    this.status = 'inProgress';
    this.startedAt = Date.now();
    this.finishedAt = null;
    this.viaApp = false;
    this.error = null;
    this.errors = [];
    this.questions = [];
    this.declined = [];
    this._waiters = [];
    this.reset();
  }

  /** Drop what was collected from items; the app-run path rebuilds it on every poll. */
  reset() {
    this.messages = [];   // { text, phase }
    this.images = [];     // { path, status, revisedPrompt, failure }
    this.commands = [];   // { command, exitCode }
    this.files = new Set();
    this.searches = [];
    this.tools = [];
  }

  collect(item) {
    switch (item.type) {
      case 'agentMessage':
        if (item.text && item.text.trim()) this.messages.push({ text: item.text, phase: item.phase || null });
        break;
      case 'imageGeneration':
        this.images.push({
          path: item.savedPath || null,
          status: item.status,
          revisedPrompt: item.revisedPrompt || null,
          failure: item.failure || null,
        });
        break;
      case 'commandExecution':
        this.commands.push({ command: item.command, exitCode: item.exitCode });
        break;
      case 'fileChange':
        for (const c of item.changes || []) if (c.path) this.files.add(c.path);
        break;
      case 'webSearch':
        if (item.query) this.searches.push(item.query);
        break;
      case 'mcpToolCall':
        this.tools.push(`${item.server}.${item.tool}`);
        break;
      default:
        break;
    }
  }

  get running() {
    return this.status === 'inProgress';
  }

  finish(status, error) {
    if (!this.running) return;
    this.status = status === 'inProgress' ? 'failed' : status;
    this.error = error || null;
    this.finishedAt = Date.now();
    for (const w of this._waiters.splice(0)) w();
  }

  /** Resolves true when the turn has ended, false when the time ran out first. */
  wait(ms) {
    if (!this.running) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const i = this._waiters.indexOf(done);
        if (i !== -1) this._waiters.splice(i, 1);
        resolve(false);
      }, ms);
      this._waiters.push(done);
    });
  }
}

function defaultTitle(message) {
  const line = String(message).trim().split(/\r?\n/)[0].replace(/\s+/g, ' ');
  return line.length > 60 ? line.slice(0, 57).trimEnd() + '…' : line;
}

function clampWait(seconds, fallback) {
  const n = Number(seconds);
  if (seconds === undefined || seconds === null || !Number.isFinite(n)) return fallback * 1000;
  return Math.min(Math.max(n, 5), 3000) * 1000;
}

function trim(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + `… [ещё ${s.length - max} симв.]` : s;
}

/** Same folder regardless of the \\?\ prefix, slashes, case and a trailing separator. */
function samePath(a, b) {
  if (process.platform !== 'win32') {
    // macOS volumes are case-insensitive by default, Linux ones are not.
    const norm = p => { const s = String(p || '').replace(/\/+$/, ''); return process.platform === 'darwin' ? s.toLowerCase() : s; };
    return norm(a) === norm(b);
  }
  const norm = p => String(p || '').replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function plainPath(p) {
  return String(p || '').replace(/^\\\\\?\\/, '');
}

/**
 * What the turn cost. Inside the weekly limit Codex reports only a percentage; once the limit is
 * used up, turns are paid from the credit balance and the difference is the price of this one
 * (approximate when several turns ran at the same time).
 */
function usageLine(turn) {
  const before = turn.usageBefore;
  const after = turn.usageAfter;
  if (turn.running || !after) return null;
  if (after.withinPlan) return `Codex usage: weekly limit ${after.usedPercent ?? '?'}% used`;
  const resets = after.resetsAt ? new Date(after.resetsAt * 1000).toLocaleString('sv-SE').slice(0, 16) : 'unknown';
  const cost = before && before.balance !== null && after.balance !== null ? before.balance - after.balance : null;
  return `Codex usage: weekly limit is used up (resets ${resets}), so this was paid from credits: ` +
    `${cost === null ? 'cost unknown' : cost.toFixed(2) + ' credits'}, balance ${after.balance === null ? 'unknown' : after.balance.toFixed(0)}`;
}

/** The file Codex named after "FINAL:" in its answer, or null. */
function finalPathFrom(turn) {
  const finals = turn.messages.filter(m => m.phase === 'final_answer');
  const text = (finals.length ? finals : turn.messages.slice(-1)).map(m => m.text).join('\n');
  const at = text.toUpperCase().lastIndexOf('FINAL:');
  if (at === -1) return null;
  const found = text.slice(at).match(/(?:[A-Za-z]:[\\/]|(?<![\w.~])\/)[^\n`"'<>()[\]|*?]+?\.(?:png|jpe?g|webp)/gi);
  return found ? path.normalize(found[found.length - 1]) : null;
}

/** Previews are only for looking at; keep the folder from growing. */
function prunePreviews(maxAgeMs = 3 * 24 * 3600 * 1000) {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(PREVIEW_DIR)) {
      const file = path.join(PREVIEW_DIR, name);
      if (now - fs.statSync(file).mtimeMs > maxAgeMs) fs.unlinkSync(file);
    }
  } catch { /* nothing to prune */ }
}

function isWriterConflict(err) {
  const m = String(err && err.message || '').toLowerCase();
  return m.includes('already has an active writer') || m.includes('already has a live local writer');
}

class CodexBridge {
  /**
   * @param {object} opts
   * @param {string} opts.cwd folder (Codex project root) new chats are created in
   * @param {(line: string) => void} [opts.log]
   * @param {string[]} [opts.keepMcp] Codex MCP servers to leave enabled in bridge chats
   */
  constructor(opts = {}) {
    this.defaultCwd = path.resolve(opts.cwd || process.cwd());
    this.log = opts.log || (() => {});
    this.keepMcp = opts.keepMcp || [];
    this.srv = null;
    this.starting = null;
    this.stopping = null;
    this.idleTimer = null;
    this.threads = new Map();
    this.ipc = new CodexAppIpc({ log: this.log });
    this.appTools = new CodexAppTools({ log: this.log });
  }

  // ---------------------------------------------------------------- app-server process

  async _server() {
    clearTimeout(this.idleTimer);
    if (this.stopping) await this.stopping;
    if (this.srv && this.srv.alive) return this.srv;
    if (!this.starting) {
      this.starting = (async () => {
        const srv = new CodexAppServer({
          log: this.log,
          keepMcp: this.keepMcp,
          onServerRequest: (method, params) => this._onServerRequest(method, params),
        });
        srv.on('notification', (method, params) => this._onNotification(method, params));
        srv.on('exit', () => {
          if (this.srv === srv) this.srv = null;
          for (const st of this.threads.values()) {
            st.loaded = false;
            const turn = st.turn;
            if (turn && turn.running && !turn.viaApp && !turn.settling) {
              turn.finish('failed', 'codex app-server exited while the turn was running');
            }
          }
        });
        await srv.start();
        this.srv = srv;
        return srv;
      })().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  /** A request that survives the server having been shut down in between. */
  async _call(method, params, timeoutMs) {
    try {
      return await (await this._server()).request(method, params, timeoutMs);
    } catch (err) {
      if (this.srv && this.srv.alive) throw err;
      return (await this._server()).request(method, params, timeoutMs);
    }
  }

  _localTurnsRunning() {
    for (const st of this.threads.values()) {
      if (st.turn && st.turn.running && !st.turn.viaApp && !st.turn.settling) return true;
    }
    return false;
  }

  _anyTurnRunning() {
    for (const st of this.threads.values()) if (st.turn && st.turn.running) return true;
    return false;
  }

  /** Stop the server now, unless one of its own turns is still running. */
  async _releaseServer() {
    if (this._localTurnsRunning()) return;
    clearTimeout(this.idleTimer);
    const srv = this.srv;
    if (!srv) return;
    this.srv = null;
    for (const st of this.threads.values()) st.loaded = false;
    this.stopping = srv.stop().finally(() => { this.stopping = null; });
    await this.stopping;
  }

  /** After reads and app-run turns the server holds no locks; let it go a little later. */
  _releaseServerWhenIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this._anyTurnRunning()) this._releaseServer().catch(() => {});
    }, 15000);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  _thread(id) {
    let st = this.threads.get(id);
    if (!st) {
      st = { id, title: null, cwd: null, loaded: false, turn: null, sandbox: null };
      this.threads.set(id, st);
    }
    return st;
  }

  // ---------------------------------------------------------------- events from the own server

  _onNotification(method, p) {
    const st = p.threadId ? this.threads.get(p.threadId) : null;
    if (!st) return;
    const turn = st.turn;
    switch (method) {
      case 'turn/started':
        if (turn && turn.running && !turn.viaApp && !turn.id && p.turn) turn.id = p.turn.id;
        break;
      case 'item/completed':
        if (turn && !turn.viaApp && (!p.turnId || !turn.id || p.turnId === turn.id)) turn.collect(p.item || {});
        break;
      case 'turn/completed':
        if (turn && !turn.viaApp && p.turn && (!turn.id || p.turn.id === turn.id)) {
          turn.id = turn.id || p.turn.id;
          this._settleLocalTurn(st, turn, p.turn.status || 'completed', p.turn.error ? p.turn.error.message : null);
        }
        break;
      case 'error':
        if (turn && turn.running) turn.errors.push((p.error && p.error.message || 'unknown error') + (p.willRetry ? ' (Codex is retrying)' : ''));
        break;
      case 'thread/name/updated':
        if (p.threadName) st.title = p.threadName;
        break;
      default:
        break;
    }
  }

  /**
   * The answer is in: hand the chat back (server exit frees the lock), tell the app to
   * re-read it, and only then report the turn as finished.
   */
  async _settleLocalTurn(st, turn, status, error) {
    if (turn.settling || !turn.running) return;
    turn.settling = true;
    try {
      clearTimeout(st.announceTimer);
      if (st.setup) await st.setup.catch(() => {});
      st.setup = null;
      turn.usageAfter = await this._usage();
      await this._releaseServer();
      await this.ipc.showThread(st.id);
    } catch (err) {
      this.log('settle failed: ' + err.message);
    } finally {
      turn.settling = false;
      turn.finish(status, error);
    }
  }

  /** Codex asking this client for something. Nobody is here to click, so nothing is granted. */
  _onServerRequest(method, p) {
    const st = p.threadId ? this.threads.get(p.threadId) : null;
    const turn = st && st.turn;
    switch (method) {
      case 'item/commandExecution/requestApproval':
        if (turn) turn.declined.push('command: ' + trim(p.command || JSON.stringify(p.commandActions || ''), 200));
        return { decision: 'decline' };
      case 'item/fileChange/requestApproval':
        if (turn) turn.declined.push('file change' + (p.reason ? ': ' + p.reason : ''));
        return { decision: 'decline' };
      case 'item/permissions/requestApproval':
        if (turn) turn.declined.push('extra permissions' + (p.reason ? ': ' + p.reason : ''));
        return { permissions: {} };
      case 'item/tool/requestUserInput': {
        const answers = {};
        for (const q of p.questions || []) {
          answers[q.id] = { answers: [NO_HUMAN] };
          if (turn) turn.questions.push(q.question || q.header || q.id);
        }
        return { answers };
      }
      case 'mcpServer/elicitation/request':
        if (turn) turn.declined.push('MCP form: ' + trim(p.message || '', 200));
        return { action: 'decline' };
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: 'denied' };
      case 'item/tool/call':
        return { contentItems: [], success: false };
      default:
        return undefined;
    }
  }

  // ---------------------------------------------------------------- sending

  /** Where the account stands: weekly limit and, once that is used up, the credit balance. */
  async _usage() {
    try {
      const r = await this._call('account/rateLimits/read', {}, 20000);
      const rl = r.rateLimits || {};
      const credits = rl.credits || {};
      const balance = credits.balance === undefined || credits.balance === null ? null : Number(credits.balance);
      return {
        balance: Number.isFinite(balance) ? balance : null,
        usedPercent: rl.primary ? rl.primary.usedPercent : null,
        resetsAt: rl.primary ? rl.primary.resetsAt : null,
        withinPlan: r.ordinaryUsageAllowed !== false,
      };
    } catch (err) {
      this.log('usage read failed: ' + err.message);
      return null;
    }
  }

  /** Id of the Codex project whose root is this folder, so the chat is filed under it. */
  async _projectIdFor(cwd) {
    try {
      const res = await this._call('project/list', { limit: 100 }, 30000);
      for (const project of res.data || []) {
        if ((project.roots || []).some(root => samePath(root.path, cwd))) return project.id;
      }
    } catch (err) {
      this.log('project/list failed: ' + err.message);
    }
    return null;
  }

  /**
   * Send a message into a new or an existing chat and wait for the answer.
   */
  async send(opts) {
    const message = String(opts.message || '');
    if (!message.trim()) throw new Error('message is empty');
    if (opts.sandbox && !SANDBOXES[opts.sandbox]) throw new Error('sandbox must be one of: ' + Object.keys(SANDBOXES).join(', '));

    const attach = [];
    for (const img of opts.images || []) {
      const p = path.resolve(String(img));
      if (!fs.existsSync(p)) throw new Error('image not found: ' + p);
      attach.push(p);
    }
    const writable = (opts.writableDirs || []).map(d => path.resolve(String(d)));
    for (const dir of writable) if (!fs.existsSync(dir)) throw new Error('folder not found: ' + dir);

    const input = [{ type: 'text', text: message, text_elements: [] }, ...attach.map(p => ({ type: 'localImage', path: p }))];
    const sandbox = opts.sandbox || 'workspace-write';
    const sandboxPolicy = sandbox === 'workspace-write'
      ? { type: 'workspaceWrite', writableRoots: writable, networkAccess: !!opts.network }
      : sandbox === 'read-only'
        ? { type: 'readOnly', networkAccess: !!opts.network }
        : { type: SANDBOXES[sandbox] };

    let st;
    let created = false;
    if (opts.threadId) {
      st = this._thread(String(opts.threadId));
      if (st.turn && st.turn.running) {
        throw new Error('Codex is still working on the previous message in this chat. Call codex_wait for the answer, or codex_stop to interrupt it.');
      }
    }

    const turn = new TurnState();
    // Read alongside the start of the turn rather than before it: it must not delay the message.
    this._usage().then(u => { turn.usageBefore = u; });
    const clientUserMessageId = crypto.randomUUID();
    const turnParams = { input, clientUserMessageId, approvalPolicy: 'never', sandboxPolicy };
    const model = opts.model || DEFAULT_MODEL;
    if (model) turnParams.model = model;
    if (opts.effort) turnParams.effort = opts.effort;
    if (opts.serviceTier) turnParams.serviceTier = opts.serviceTier;

    if (st) {
      // An existing chat: run it here if it is free, through the app if the app has it open.
      let viaApp = false;
      if (!st.loaded) {
        try {
          const res = await this._call('thread/resume', { threadId: st.id, excludeTurns: true, approvalPolicy: 'never', sandbox }, 180000);
          st.loaded = true;
          st.title = (res.thread && res.thread.name) || st.title;
          st.cwd = res.cwd || (res.thread && res.thread.cwd) || st.cwd;
        } catch (err) {
          if (!isWriterConflict(err)) throw err;
          viaApp = true;
        }
      }
      st.turn = turn;
      st.imageJob = opts.imageJob || null;
      if (viaApp) {
        await this._startThroughApp(st, turn, { ...turnParams, threadId: st.id });
      } else {
        await this._startLocal(st, turn, { ...turnParams, threadId: st.id });
      }
    } else {
      const cwd = path.resolve(opts.cwd || this.defaultCwd);
      if (!fs.existsSync(cwd)) throw new Error('folder not found: ' + cwd);
      const params = { cwd, approvalPolicy: 'never', sandbox };
      const projectId = await this._projectIdFor(cwd);
      if (projectId) params.projectId = projectId;
      if (model) {
        params.model = model;
        params.allowProviderModelFallback = true; // a retired model id falls back to the current default
      }
      const res = await this._call('thread/start', params, 180000);
      st = this._thread(res.thread.id);
      st.loaded = true;
      st.cwd = res.cwd || res.thread.cwd;
      st.title = TITLE_PREFIX + (opts.title ? String(opts.title).trim() : defaultTitle(message));
      st.turn = turn;
      st.imageJob = opts.imageJob || null;
      created = true;
      const srv = await this._startLocal(st, turn, { ...turnParams, threadId: st.id });
      // The chat exists on disk from the first message on: name it now (the turn is not reported
      // as finished before that is done). It is put into the app's sidebar when the answer is in:
      // a chat opened in the app while this process still writes to it shows "open in another app"
      // and stays stale until the user presses Retry. Long turns are announced after a while anyway,
      // so the user can see that something is going on.
      const chat = st;
      chat.setup = (async () => {
        try {
          await srv.request('thread/name/set', { threadId: chat.id, name: chat.title }, 30000);
        } catch (err) {
          this.log('thread/name/set failed: ' + err.message);
        }
      })();
      chat.setup.catch(() => {});
      chat.announceTimer = setTimeout(() => {
        if (turn.running) this.ipc.showThread(chat.id).catch(() => {});
      }, ANNOUNCE_RUNNING_AFTER_MS);
      if (chat.announceTimer.unref) chat.announceTimer.unref();
    }

    await turn.wait(clampWait(opts.waitSeconds, 300));
    return this._report(st, turn, { created });
  }

  /** Start the turn on the bridge's own server; returns that server. */
  async _startLocal(st, turn, params) {
    try {
      const srv = await this._server();
      const res = await srv.request('turn/start', params, 180000);
      if (res && res.turn && res.turn.id && !turn.id) turn.id = res.turn.id;
      return srv;
    } catch (err) {
      turn.finish('failed', err.message);
      await this._releaseServer().catch(() => {});
      throw err;
    }
  }

  /** The chat is open in the desktop app: ask that window to send the message. */
  async _startThroughApp(st, turn, request) {
    turn.viaApp = true;
    if (!st.title) {
      try {
        const meta = await this._call('thread/read', { threadId: st.id, includeTurns: false }, 30000);
        st.title = (meta.thread && meta.thread.name) || null;
        st.cwd = (meta.thread && meta.thread.cwd) || st.cwd;
      } catch (err) {
        this.log('thread/read failed: ' + err.message);
      }
    }
    const owner = await this.ipc.findThreadOwner(st.id);
    if (!owner) {
      turn.finish('failed', 'chat is locked by another Codex process');
      throw new Error('This chat is held by another Codex process that is not the desktop app (for example a second bridge or `codex` in a terminal). Wait for it to finish, or start a new chat.');
    }
    // The app applies its own permission setting for the chat; only what the message needs is passed.
    const { approvalPolicy, sandboxPolicy, ...appRequest } = request;
    let res;
    try {
      res = await this.ipc.request('thread-follower-start-turn', {
        conversationId: st.id,
        turnStart: { request: appRequest, context: {} },
      }, { targetClientId: owner, timeoutMs: 60000 });
    } catch (err) {
      turn.finish('failed', err.message);
      throw new Error('The Codex app did not answer the request to send the message (' + err.message + ').');
    }
    if (res.resultType !== 'success') {
      turn.finish('failed', String(res.error));
      if (res.error === 'request-version-mismatch') {
        throw new Error('This chat is open in the Codex app, and the app was updated: its window-to-window messages changed (VERSIONS in app-ipc.js need an update). Until then: start a new chat, or ask the user to restart Codex so it lets go of this one.');
      }
      throw new Error('The Codex app refused to send the message into this chat: ' + res.error);
    }
    const started = res.result && res.result.result;
    if (started && started.turn && started.turn.id) turn.id = started.turn.id;
    this._watchAppTurn(st, turn, request.clientUserMessageId).catch(err => {
      this.log('watch failed: ' + err.message);
      turn.finish('failed', err.message);
    });
  }

  /**
   * Follow a turn the app is running by reading the shared store. From another process a
   * running turn reads as "interrupted" with no completion time; a real stop has one.
   */
  async _watchAppTurn(st, turn, clientUserMessageId) {
    const began = Date.now();
    let failures = 0;
    let ownerless = 0;
    let lastOwnerCheck = Date.now();
    while (turn.running) {
      await sleep(2000);
      let page;
      try {
        page = await this._call('thread/turns/list', { threadId: st.id, limit: 3, sortDirection: 'desc', itemsView: 'full' }, 60000);
        failures = 0;
      } catch (err) {
        if (++failures >= 8) { turn.finish('failed', 'cannot read the chat: ' + err.message); break; }
        continue;
      }
      const mine = (page.data || []).find(t => t.id === turn.id) ||
        (page.data || []).find(t => (t.items || []).some(i => i.type === 'userMessage' && i.clientId === clientUserMessageId));
      if (!mine) {
        if (Date.now() - began > 90000) turn.finish('failed', 'the message never showed up in the chat');
        continue;
      }
      turn.id = mine.id;
      turn.reset();
      for (const item of mine.items || []) turn.collect(item);
      const ended = mine.status === 'completed' || mine.status === 'failed' || (mine.status === 'interrupted' && mine.completedAt != null);
      if (ended) {
        turn.usageAfter = await this._usage();
        turn.finish(mine.status, mine.error ? mine.error.message : null);
        break;
      }
      if (Date.now() - lastOwnerCheck > 20000) {
        lastOwnerCheck = Date.now();
        ownerless = (await this.ipc.findThreadOwner(st.id)) ? 0 : ownerless + 1;
        if (ownerless >= 2) turn.finish('failed', 'the Codex app closed the chat before the answer was complete');
      }
    }
    this._releaseServerWhenIdle();
  }

  /** Keep waiting for a turn that was still running when send() returned. */
  async wait(opts) {
    const st = this.threads.get(String(opts.threadId || ''));
    if (!st || !st.turn) {
      throw new Error('This bridge session has not sent anything into that chat. Use codex_read to look at its history.');
    }
    await st.turn.wait(clampWait(opts.waitSeconds, 300));
    return this._report(st, st.turn, {});
  }

  async stop(opts) {
    const st = this.threads.get(String(opts.threadId || ''));
    if (!st || !st.turn || !st.turn.running) return { text: 'Nothing is running in that chat.' };
    const turn = st.turn;
    if (!turn.id) await turn.wait(3000);
    if (turn.viaApp) {
      const owner = await this.ipc.findThreadOwner(st.id);
      if (!owner) throw new Error('The Codex app no longer has this chat open; nothing to interrupt.');
      const res = await this.ipc.request('thread-follower-interrupt-turn', {
        conversationId: st.id, mode: 'user-stop', expectedTurnId: turn.id,
      }, { targetClientId: owner, timeoutMs: 20000 });
      if (res.resultType !== 'success') throw new Error('The Codex app refused to interrupt: ' + res.error);
    } else {
      await (await this._server()).request('turn/interrupt', { threadId: st.id, turnId: turn.id }, 30000);
    }
    await turn.wait(20000);
    return this._report(st, turn, {});
  }

  /**
   * Move chats to Codex's archive: they leave the sidebar and can be restored there. Nothing is deleted.
   * While the app is running it does the archiving itself, because it may have the chat loaded.
   */
  async archive(opts) {
    const ids = [...new Set((opts.threadIds || []).map(String).filter(Boolean))];
    if (!ids.length) throw new Error('thread_ids is empty');
    // Chats this process finished are still loaded here until the server exits; let them go first.
    await this._releaseServer();
    const lines = [];
    for (const id of ids) {
      const live = this.threads.get(id);
      if (live && live.turn && live.turn.running) {
        lines.push(`${id}: Codex is still answering here, not archived`);
        continue;
      }
      try {
        if (this.appTools.available) {
          const res = await this.appTools.call('set_thread_archived', { threadId: id, archived: true }, id);
          if (!res.success) throw new Error(res.text || 'the Codex app refused');
        } else {
          await this._call('thread/archive', { threadId: id }, 60000);
        }
        lines.push(`${id}: archived`);
      } catch (err) {
        lines.push(`${id}: NOT archived — ${err.message}`);
      }
    }
    this._releaseServerWhenIdle();
    return { text: lines.join('\n') };
  }

  // ---------------------------------------------------------------- reading

  /** Recent chats: the bridge's own by default, every interactive Codex chat with all=true. */
  async list(opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 15, 1), 100);
    const found = [];
    let cursor = null;
    for (let page = 0; page < 12 && found.length < limit; page++) {
      const res = await this._call('thread/list', { limit: 50, sortKey: 'updated_at', cursor, useStateDbOnly: true }, 60000);
      for (const t of res.data || []) {
        if (opts.all || t.originator === ORIGINATOR) found.push(t);
        if (found.length >= limit) break;
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    this._releaseServerWhenIdle();
    if (!found.length) return { text: opts.all ? 'No Codex chats found.' : 'No chats made through the bridge yet.', threads: [] };
    const lines = found.map(t => {
      const when = new Date((t.updatedAt || t.createdAt) * 1000).toLocaleString('sv-SE').slice(0, 16);
      const live = this.threads.get(t.id);
      const running = live && live.turn && live.turn.running ? '  [Codex is answering]' : '';
      const title = t.name || trim(String(t.preview || '').replace(/\s+/g, ' '), 70) || '(untitled)';
      return `${t.id}  ${when}  ${title}${running}\n    cwd ${plainPath(t.cwd)}${opts.all ? `, by ${t.originator || t.source}` : ''}`;
    });
    return { text: lines.join('\n'), threads: found.map(t => t.id) };
  }

  /** Last turns of a chat as text: what was asked and what Codex answered. */
  async read(opts) {
    const threadId = String(opts.threadId || '');
    if (!threadId) throw new Error('thread_id is required');
    const turns = Math.min(Math.max(Number(opts.turns) || 3, 1), 30);
    const meta = await this._call('thread/read', { threadId, includeTurns: false }, 60000);
    const res = await this._call('thread/turns/list', { threadId, limit: turns, sortDirection: 'desc', itemsView: 'full' }, 120000);
    this._releaseServerWhenIdle();
    const t = meta.thread || {};
    const out = [`Chat «${t.name || '(untitled)'}»  thread_id=${threadId}`, `cwd ${plainPath(t.cwd)}, model ${t.model || '?'}, by ${t.originator || '?'}`];
    const list = (res.data || []).slice().reverse();
    if (!list.length) out.push('(no turns yet)');
    for (const turn of list) {
      const running = turn.status === 'interrupted' && turn.completedAt == null;
      out.push('', `── turn ${turn.id} · ${running ? 'running or cut off' : turn.status}${turn.error ? ' · ' + turn.error.message : ''}`);
      const finals = (turn.items || []).filter(i => i.type === 'agentMessage' && i.phase === 'final_answer');
      for (const item of turn.items || []) {
        if (item.type === 'userMessage') {
          const parts = (item.content || []).map(c => c.type === 'text' ? c.text : `[${c.type}${c.path ? ' ' + c.path : ''}]`);
          out.push('USER: ' + trim(parts.join('\n'), 4000));
        } else if (item.type === 'agentMessage') {
          if (finals.length && item.phase !== 'final_answer') continue;
          if (item.text && item.text.trim()) out.push('CODEX: ' + trim(item.text, 6000));
        } else if (item.type === 'imageGeneration') {
          out.push(`IMAGE (${item.status}): ${item.savedPath || 'not saved'}`);
        }
      }
    }
    return { text: out.join('\n') };
  }

  // ---------------------------------------------------------------- images

  /**
   * Ask Codex for a picture with its built-in image generation, then copy the file where it is needed.
   *
   * The picture is drawn by a separate image model that has no "modes"; the Codex agent only hands
   * it the spec. Measured on 2026-11-22 with one spec (a neon sign with two lines of Cyrillic text):
   *   - "direct": one generation, the spec passed through word for word — 26–30 s, lettering correct;
   *   - the agent told to "check against the spec and fix what misses", at High and at Ultra effort —
   *     75 s and 90 s, lettering equally correct, but it "fixed" things that were not wrong (dropped
   *     the sign's frame and cable) and the frame came out plainer. Ultra did not differ from High;
   *   - "checked" as worded now (default): same pass-through, then Codex looks for real faults only
   *     and regenerates only on those — 34 s, "no errors, the first generation is final". The check
   *     costs next to nothing and is done at full resolution, so it is on unless the caller turns it
   *     off for bulk drafts.
   * The lever for quality is the spec, plus the caller looking at the result.
   *
   * Timing: the image model takes ~16–22 s for an opaque picture and ~29 s for a transparent one.
   * Telling Codex to skip its imagegen skill (19 KB of advice for vague prompts) saves ~5 s.
   */
  async image(opts) {
    const prompt = String(opts.prompt || '').trim();
    if (!prompt) throw new Error('prompt is empty');
    const refs = opts.references || [];
    const draft = opts.mode === 'direct';

    const about = [];
    if (opts.size) about.push('Формат кадра: ' + String(opts.size) + '.');
    if (opts.transparent) about.push('Фон: настоящая прозрачность (альфа-канал) — без подложки, ореолов и теней на фоне.');
    if (refs.length) {
      const all = refs.length === 1 ? 'Изображение 1' : `Изображения 1–${refs.length}`;
      about.push(`Вложения (${all}, по порядку) уже видны тебе, отдельно открывать их не нужно.`);
      if (opts.edit) {
        about.push('Изображение 1 — исходник для правки: измени только то, что названо в задании; всё остальное (персонаж, стиль, цвета, композиция) оставь как есть.' +
          (refs.length > 1 ? ' Остальные изображения — референсы.' : ''));
      } else {
        about.push('Это референсы: если их роли не расписаны в задании, сохрани с них узнаваемость персонажа и стиль.');
      }
    }

    const lines = draft
      ? [
        'Вызови встроенный инструмент image_gen один раз и сразу. Навык imagegen и его справочные файлы читать не нужно, план и пояснения до вызова не нужны. Не рисуй кодом, не делай SVG, не ищи готовые картинки.',
        'Текст между линиями — готовое техзадание: передай его в image_gen полностью по смыслу, не добавляя и не убирая творческих деталей.',
        '---', prompt, '---',
        ...about,
        'После генерации файл не копируй и не изменяй. Ответь одной короткой строкой.',
      ]
      : [
        'Нужна картинка, в которой важна точность. Навык imagegen читать не нужно. Техзадание — между линиями: передай его в image_gen полностью по смыслу, не добавляя и не убирая творческих деталей.',
        '---', prompt, '---',
        ...about,
        '',
        'Как работать:',
        '1. Сгенерируй встроенным инструментом image_gen (не кодом, не SVG, не готовые картинки из сети).',
        '2. Посмотри на результат и проверь только настоящие ошибки: неверная, пропущенная или искажённая буква в тексте; нет обязательного элемента; нарушен прямой запрет из задания; брак (слитые или лишние части тела, обрезанный главный объект); не тот формат кадра или фон.',
        '3. Ошибкой не считаются: детали, которых задание не запрещает (не убирай их и не «упрощай» кадр), и мелкие отличия от исходника или референса в контуре и оттенках — модель перерисовывает картинку целиком, попиксельного совпадения не бывает. Если настоящих ошибок нет — первая генерация и есть итог.',
        `4. Если ошибка есть — сделай прицельную повторную генерацию, повторив всё задание и назвав, что исправить, и проверь снова. Не больше ${CHECK_ATTEMPTS} попыток.`,
        '5. Файлы не копируй, не переименовывай и не изменяй.',
        '',
        'В ответе коротко: были ли ошибки и что исправлено. Последней строкой, без кавычек и разметки: FINAL: <полный путь итогового файла>',
      ];

    return this.send({
      message: lines.join('\n'),
      threadId: opts.threadId,
      title: opts.title || ('картинка: ' + defaultTitle(prompt)),
      cwd: opts.cwd,
      images: refs,
      model: opts.model || IMAGE_MODEL || undefined,
      serviceTier: opts.serviceTier || IMAGE_TIER || undefined,
      effort: opts.effort || (draft ? 'low' : CHECK_EFFORT),
      waitSeconds: opts.waitSeconds === undefined ? (draft ? 480 : 900) : opts.waitSeconds,
      imageJob: {
        saveTo: opts.saveTo ? String(opts.saveTo) : null,
        transparent: !!opts.transparent,
        clean: opts.clean !== false,
        trim: !!opts.trim,
        pickFinal: !draft,
      },
    });
  }

  /**
   * Check what the image turn produced and deliver it: verify the alpha channel, tidy it, crop if
   * asked, write the file(s) to save_to and render a preview that shows transparency as a checkerboard.
   * Codex's own file in ~/.codex/generated_images is never touched.
   */
  _deliverImages(st, turn) {
    if (turn.delivery) return turn.delivery;
    const job = st.imageJob;
    if (!job || turn.running) return null;
    st.imageJob = null;
    const delivery = { lines: [], previews: [], saved: [] };
    turn.delivery = delivery;
    let ready = turn.images.filter(i => i.path && fs.existsSync(i.path));
    if (job.pickFinal) {
      // "best" mode: Codex may have made several attempts (or let a sub-agent make them, whose
      // files are not in this turn's items); it names the one it settled on.
      const attempts = ready.length;
      const named = finalPathFrom(turn);
      if (named && fs.existsSync(named)) ready = [{ path: named, status: 'completed' }];
      else if (ready.length) ready = [ready[ready.length - 1]];
      if (attempts > 1 || !named) {
        delivery.lines.push(`attempts: ${attempts}; ` + (named && fs.existsSync(named) ? 'delivered the one Codex named as final' : 'Codex named no final file, delivered the last attempt'));
      }
    }
    if (!ready.length) return delivery;

    let target = null;
    let asFolder = false;
    if (job.saveTo) {
      target = path.resolve(job.saveTo);
      asFolder = /[\\/]$/.test(job.saveTo) || (fs.existsSync(target) && fs.statSync(target).isDirectory());
    }

    ready.forEach((img, index) => {
      const srcExt = path.extname(img.path) || '.png';
      let dest = null;
      if (target) {
        if (asFolder) {
          dest = path.join(target, path.basename(img.path));
        } else {
          const ext = path.extname(target);
          const base = ext ? target.slice(0, -ext.length) : target;
          dest = base + (index ? '_' + (index + 1) : '') + srcExt;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
      }

      let decoded = null;
      try {
        decoded = png.decode(fs.readFileSync(img.path));
      } catch (err) {
        this.log('png decode failed: ' + err.message);
      }
      if (!decoded) {
        if (dest) { fs.copyFileSync(img.path, dest); delivery.saved.push(dest); }
        delivery.lines.push(`${dest || img.path}: copied as it came (not an 8-bit PNG, so it was not inspected)`);
        return;
      }

      const notes = [];
      const before = png.alphaStats(decoded);
      const transparentPct = Math.round(before.transparentShare * 100);
      let out = decoded;
      let changed = false;
      if (decoded.hasAlpha && before.transparentShare > 0.005) {
        notes.push(`transparent background, ${transparentPct}% of the canvas`);
        if (job.clean && (before.dust || before.nearOpaque)) {
          const done = png.cleanAlpha(decoded);
          changed = true;
          notes.push(`alpha cleaned (${done.dust} invisible dust px removed, ${done.solidified} almost-solid px made solid)`);
        } else if (before.dust || before.nearOpaque) {
          notes.push(`alpha left as generated (${before.dust} dust px, ${before.nearOpaque} almost-solid px)`);
        }
        if (job.trim) {
          const cropped = png.trim(decoded);
          if (cropped !== decoded) { out = cropped; changed = true; notes.push('cropped to the subject'); }
        }
      } else {
        notes.push(decoded.hasAlpha ? 'alpha channel present but nothing is transparent' : 'opaque image, no alpha channel');
        if (job.transparent) notes.push('WARNING: a transparent background was asked for and did not come — ask Codex again in this chat');
        if (job.trim) notes.push('not cropped (nothing transparent to crop to)');
      }

      if (dest) {
        if (changed) fs.writeFileSync(dest, png.encode(out)); else fs.copyFileSync(img.path, dest);
        delivery.saved.push(dest);
      }
      delivery.lines.push(`${dest || img.path}: ${out.width}x${out.height} PNG, ${notes.join('; ')}`);

      try {
        fs.mkdirSync(PREVIEW_DIR, { recursive: true });
        const file = path.join(PREVIEW_DIR, `${st.id.slice(-12)}_${Date.now().toString(36)}_${index + 1}.png`);
        const data = png.preview(out);
        fs.writeFileSync(file, data);
        delivery.previews.push({ file, data });
      } catch (err) {
        this.log('preview failed: ' + err.message);
      }
    });
    prunePreviews();
    return delivery;
  }

  // ---------------------------------------------------------------- report

  _report(st, turn, extra) {
    const seconds = Math.round(((turn.finishedAt || Date.now()) - turn.startedAt) / 1000);
    const out = [`Codex chat «${st.title || '(untitled)'}»  thread_id=${st.id}${extra.created ? '  (new chat)' : ''}`];
    const where = turn.viaApp ? ', sent through the Codex app where the chat is open' : '';
    if (turn.running) {
      out.push(`status: STILL RUNNING after ${seconds} s${where} — call codex_wait with this thread_id to get the answer`);
    } else {
      out.push(`status: ${turn.status} in ${seconds} s${where}${turn.error ? ' — ' + turn.error : ''}`);
    }

    const finals = turn.messages.filter(m => m.phase === 'final_answer');
    const answer = finals.length ? finals : turn.messages.slice(-1);
    if (!turn.running && answer.length) {
      out.push('--- answer ---', answer.map(m => m.text.trim()).join('\n\n'));
    } else if (turn.running && turn.messages.length) {
      out.push('--- latest note from Codex ---', trim(turn.messages[turn.messages.length - 1].text.trim(), 1500));
    } else if (!turn.running) {
      out.push('(Codex gave no text answer)');
    }

    if (turn.images.length) {
      out.push('--- generated images ---');
      for (const img of turn.images) {
        if (img.path) out.push(img.path);
        else out.push(`(no file: status ${img.status}${img.failure ? ', ' + JSON.stringify(img.failure) : ''})`);
      }
    }
    const more = [];
    if (turn.files.size) more.push('files changed: ' + [...turn.files].join(', '));
    if (turn.commands.length) {
      const last = turn.commands[turn.commands.length - 1];
      more.push(`commands run: ${turn.commands.length} (last: ${trim(last.command, 160)} → exit ${last.exitCode})`);
    }
    if (turn.searches.length) more.push('web searches: ' + turn.searches.slice(0, 5).map(q => trim(q, 80)).join(' | '));
    if (turn.tools.length) more.push('tools used: ' + [...new Set(turn.tools)].join(', '));
    if (turn.questions.length) more.push('Codex asked (told to decide alone): ' + turn.questions.map(q => trim(q, 200)).join(' | '));
    if (turn.declined.length) more.push('declined requests: ' + turn.declined.join(' | '));
    if (turn.errors.length) more.push('errors: ' + [...new Set(turn.errors)].slice(-3).join(' | '));
    if (more.length) out.push('--- also ---', ...more);

    let delivery = null;
    try {
      delivery = this._deliverImages(st, turn);
    } catch (err) {
      out.push('--- image delivery failed ---', err.message);
    }
    if (delivery && delivery.lines.length) {
      out.push(delivery.saved.length ? '--- saved ---' : '--- images checked (not copied: no save_to) ---', ...delivery.lines);
      if (delivery.previews.length) {
        out.push('previews for looking at (flattened on a checkerboard, do not use as assets): ' + delivery.previews.map(p => p.file).join(', '));
      }
    }
    const usage = usageLine(turn);
    if (usage) out.push(usage);
    out.push(`open in Codex: codex://threads/${st.id}`);

    return {
      text: out.join('\n'),
      threadId: st.id,
      turnId: turn.id,
      status: turn.status,
      running: turn.running,
      images: turn.images.slice(),
      saved: delivery ? delivery.saved : [],
      previews: delivery ? delivery.previews : [],
    };
  }

  async shutdown() {
    clearTimeout(this.idleTimer);
    this.ipc.close();
    const srv = this.srv;
    this.srv = null;
    if (srv) await srv.stop(1500);
  }
}

module.exports = { CodexBridge, ORIGINATOR };
