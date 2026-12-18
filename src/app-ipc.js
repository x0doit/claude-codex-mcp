'use strict';
/*
 * claude-codex-mcp — by Daniel Chepela (x0doit). Apache-2.0, see NOTICE. Original: https://github.com/x0doit/claude-codex-mcp
 *
 * Link to the running Codex desktop app over its local pipe (\\.\pipe\codex-ipc on Windows,
 * a Unix socket on macOS and Linux).
 *
 * This is the channel the app's own windows use to stay in sync. It is not a public
 * API, so everything here is best effort: when the app is closed or a new version
 * changes the messages, calls fail softly and the bridge works without them.
 *
 * Wire format: 4-byte little-endian length, then one JSON message.
 *   request   {type, requestId, sourceClientId, version, method, params, targetClientId?, timeoutMs?}
 *   response  {type, requestId, resultType: success|error, result?, error?, handledByClientId?}
 *   broadcast {type, method, sourceClientId, version, params}
 */
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Where the app listens. Windows: a named pipe. macOS and Linux: a Unix socket in CODEX_HOME/ipc,
 * or, when that path is too long for a socket, a link to that folder under /tmp/codex-ipc-<uid>
 * named by the sha256 of its real path (same rule as the app).
 */
function ipcPaths() {
  if (process.platform === 'win32') return ['\\\\.\\pipe\\codex-ipc'];
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const dir = path.join(home, 'ipc');
  const out = [path.join(dir, 'ipc.sock')];
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  try {
    const real = fs.realpathSync(dir);
    out.push(path.join('/tmp', `codex-ipc-${uid}`, crypto.createHash('sha256').update(real).digest('hex'), 'ipc.sock'));
  } catch { /* no ipc folder: the app has not run */ }
  out.push(path.join(os.tmpdir(), 'codex-ipc', uid !== null ? `ipc-${uid}.sock` : 'ipc.sock'));
  return out;
}

function ipcPath() {
  const all = ipcPaths();
  if (process.platform === 'win32') return all[0];
  return all.find(p => { try { return fs.statSync(p).isSocket(); } catch { return false; } }) || all[0];
}
const MAX_FRAME = 0x10000000;

// Message versions the app checks before it handles a request (app build 26.1111).
const VERSIONS = {
  'thread-owner-discovery': 1,
  'thread-follower-start-turn': 2,
  'thread-follower-interrupt-turn': 4,
  'thread-unarchived': 1,
};

class CodexAppIpc {
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this.socket = null;
    this.clientId = null;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.connecting = null;
  }

  get connected() {
    return !!this.socket && !!this.clientId;
  }

  /** Connect and register. Resolves false when the app is not running. */
  async connect(timeoutMs = 2500) {
    if (this.connected) return true;
    if (!this.connecting) {
      this.connecting = this._connect(timeoutMs).finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  _connect(timeoutMs) {
    return new Promise(resolve => {
      let settled = false;
      const finish = ok => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
      const socket = net.connect(ipcPath());
      const timer = setTimeout(() => { socket.destroy(); finish(false); }, timeoutMs);
      socket.on('error', err => { this.log('app ipc: ' + err.message); finish(false); });
      socket.on('close', () => {
        if (this.socket === socket) {
          this.socket = null;
          this.clientId = null;
        }
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('connection-closed')); }
        this.pending.clear();
        finish(false);
      });
      socket.on('data', chunk => this._onData(chunk));
      socket.on('connect', () => {
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this._request('initialize', { clientType: 'claude-codex-bridge' }, { timeoutMs })
          .then(res => {
            if (res.resultType === 'success' && res.result && res.result.clientId) {
              this.clientId = res.result.clientId;
              finish(true);
            } else {
              socket.destroy();
              finish(false);
            }
          })
          .catch(() => { socket.destroy(); finish(false); });
      });
    });
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32LE(0);
      if (len === 0 || len > MAX_FRAME) { this.close(); return; }
      if (this.buffer.length < 4 + len) return;
      const body = this.buffer.subarray(4, 4 + len);
      this.buffer = this.buffer.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(body.toString('utf8')); } catch { continue; }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    switch (msg.type) {
      case 'response': {
        const p = this.pending.get(msg.requestId);
        if (!p) return;
        this.pending.delete(msg.requestId);
        clearTimeout(p.timer);
        p.resolve(msg);
        return;
      }
      case 'client-discovery-request':
        // The app asks every client whether it can serve a request. This one serves none.
        this._send({ type: 'client-discovery-response', requestId: msg.requestId, response: { canHandle: false } });
        return;
      case 'request':
        this._send({ type: 'response', requestId: msg.requestId, resultType: 'error', error: 'no-handler-for-request' });
        return;
      default:
        return; // broadcasts from the app's windows are not needed here
    }
  }

  _send(obj) {
    if (!this.socket || !this.socket.writable) throw new Error('not-connected');
    const json = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32LE(json.length, 0);
    this.socket.write(Buffer.concat([head, json]));
  }

  _request(method, params, { timeoutMs = 5000, targetClientId } = {}) {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('timeout')); }, timeoutMs + 500);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this._send({
          type: 'request', requestId, sourceClientId: this.clientId || 'initializing-client',
          version: VERSIONS[method] || 0, method, params, targetClientId, timeoutMs,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err);
      }
    });
  }

  /** Request to whichever app window can serve it. Returns the raw response message. */
  async request(method, params, opts) {
    if (!(await this.connect())) throw new Error('codex-app-not-running');
    return this._request(method, params, opts);
  }

  async broadcast(method, params) {
    if (!(await this.connect())) return false;
    this._send({ type: 'broadcast', method, sourceClientId: this.clientId, params, version: VERSIONS[method] || 0 });
    return true;
  }

  /**
   * Put a chat that was made outside of the app into its sidebar.
   * The app has no "new chat appeared" message between windows; the one it sends when a chat
   * returns from the archive does the same thing on the receiving side: it reads the chat from
   * the store and adds it to the list. Nothing is changed in the store.
   */
  async showThread(threadId) {
    try {
      const sent = await this.broadcast('thread-unarchived', { hostId: 'local', conversationId: threadId });
      if (sent) await this.broadcast('query-cache-invalidate', { queryKey: ['recent-conversations-meta'] });
      return sent;
    } catch (err) {
      this.log('app ipc showThread failed: ' + err.message);
      return false;
    }
  }

  /** Id of the app window that has this chat loaded, or null. */
  async findThreadOwner(threadId) {
    try {
      const res = await this.request('thread-owner-discovery', { hostId: 'local', conversationId: threadId }, { timeoutMs: 4000 });
      return res.resultType === 'success' ? (res.handledByClientId || null) : null;
    } catch {
      return null;
    }
  }

  close() {
    if (this.socket) {
      try { this.socket.destroy(); } catch { /* already closed */ }
    }
    this.socket = null;
    this.clientId = null;
  }
}

/**
 * The app's own tool API ("app tools"): what its bundled codex_app MCP plugin calls to manage chats,
 * projects and the sidebar. Pipe \\.\pipe\codex-app-tools-<uuid> (the uuid changes with every app
 * launch), same 4-byte framing, plain JSON-RPC 2.0 with two methods: tools/list and tools/call.
 * Used here for the one thing another process cannot do itself: a chat the app has loaded can only
 * be archived by the app (Codex answers "already has an active writer" to anyone else).
 */
class CodexAppTools {
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
  }

  static pipePath() {
    try {
      if (process.platform === 'win32') {
        const names = fs.readdirSync('\\\\.\\pipe\\').filter(n => n.startsWith('codex-app-tools-') && !n.endsWith('.mcp'));
        return names.length ? '\\\\.\\pipe\\' + names[0] : null;
      }
      // macOS / Linux: /tmp/codex-app-tools-<uid>/<uuid>.sock, the newest one is the running app.
      const uid = typeof process.getuid === 'function' ? process.getuid() : '';
      const dir = path.join('/tmp', `codex-app-tools-${uid}`);
      let best = null;
      for (const n of fs.readdirSync(dir)) {
        if (!n.endsWith('.sock')) continue;
        const p = path.join(dir, n);
        const st = fs.statSync(p);
        if (st.isSocket() && (!best || st.mtimeMs > best.m)) best = { p, m: st.mtimeMs };
      }
      return best ? best.p : null;
    } catch {
      return null;
    }
  }

  get available() {
    return !!CodexAppTools.pipePath();
  }

  /**
   * Call one tool. `callerThreadId` is the chat the call is made on behalf of (the app requires one).
   * @returns {{success: boolean, text: string}}
   */
  call(tool, args, callerThreadId, timeoutMs = 60000) {
    const pipe = CodexAppTools.pipePath();
    if (!pipe) return Promise.reject(new Error('codex-app-not-running'));
    return new Promise((resolve, reject) => {
      const socket = net.connect(pipe);
      let buffer = Buffer.alloc(0);
      let nextId = 1;
      const waiting = new Map();
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, timeoutMs);
      const finish = (fn, value) => { clearTimeout(timer); socket.destroy(); fn(value); };
      const send = (method, params) => new Promise((res, rej) => {
        const id = nextId++;
        waiting.set(id, { res, rej });
        const body = Buffer.from(JSON.stringify({ id, jsonrpc: '2.0', method, params }), 'utf8');
        const head = Buffer.alloc(4);
        head.writeUInt32LE(body.length, 0);
        socket.write(Buffer.concat([head, body]));
      });
      socket.on('error', err => finish(reject, err));
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
          const len = buffer.readUInt32LE(0);
          let msg = null;
          try { msg = JSON.parse(buffer.subarray(4, 4 + len).toString('utf8')); } catch { /* skip a broken frame */ }
          buffer = buffer.subarray(4 + len);
          const w = msg && waiting.get(Number(msg.id));
          if (!w) continue;
          waiting.delete(Number(msg.id));
          if (msg.error) w.rej(new Error(msg.error.message || 'app tools error')); else w.res(msg.result);
        }
      });
      socket.on('connect', async () => {
        try {
          const listed = await send('tools/list', { threadStartKind: 'all' });
          const def = (listed.tools || []).find(t => t.name === tool);
          if (!def) throw new Error(`the Codex app has no tool named ${tool}`);
          const res = await send('tools/call', {
            arguments: args || {}, callerSource: 'codex', callId: 'mcp-call-' + crypto.randomUUID(),
            namespace: def.namespace, threadId: callerThreadId, tool, turnId: 'mcp-turn-' + crypto.randomUUID(),
          });
          const text = (res.contentItems || []).filter(i => i.type === 'inputText').map(i => i.text).join('\n');
          finish(resolve, { success: !!res.success, text });
        } catch (err) {
          finish(reject, err);
        }
      });
    });
  }
}

module.exports = { CodexAppIpc, CodexAppTools };
