'use strict';
/*
 * claude-codex-mcp — by Daniel Chepela (x0doit). Apache-2.0, see NOTICE. Original: https://github.com/x0doit/claude-codex-mcp
 *
 * Client for `codex app-server`: JSON-RPC over stdio, one JSON object per line.
 *
 * It starts the same codex binary the Codex desktop app runs (Windows, macOS, Linux), so both work
 * on the same store in ~/.codex and the chats made here show up in the app.
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

/**
 * The binary must be the one the desktop app uses: an older or newer build
 * working on the same SQLite store could run migrations under the app.
 */
let cachedBinary = null; // { exe, at }: the lookup below costs about a second, and a server is started per turn

function findCodexBinary() {
  const fromEnv = process.env.CODEX_BRIDGE_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (cachedBinary && Date.now() - cachedBinary.at < 10 * 60 * 1000 && fs.existsSync(cachedBinary.exe)) return cachedBinary.exe;
  const exe = locateCodexBinary();
  cachedBinary = { exe, at: Date.now() };
  return exe;
}

function locateCodexBinary() {
  const found = process.platform === 'win32' ? locateOnWindows()
    : process.platform === 'darwin' ? locateOnMac()
      : locateOnLinux();
  if (found) return found;
  // No desktop app: a Codex CLI on PATH (npm i -g @openai/codex) works too, the chats just are not in an app.
  const onPath = whichCodex();
  if (onPath) return onPath;
  throw new Error('Codex was not found. Install the Codex desktop app (or the Codex CLI: npm i -g @openai/codex), '
    + 'or set CODEX_BRIDGE_BIN to the full path of the codex binary.');
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function locateOnWindows() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='codex.exe'\" | " +
      "Where-Object { $_.CommandLine -match ' app-server' -and $_.ExecutablePath -match 'OpenAI' } | " +
      'Select-Object -First 1 -ExpandProperty ExecutablePath',
    ], { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch { /* the app is not running, fall through */ }

  const root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
  let best = null;
  try {
    for (const dir of fs.readdirSync(root)) {
      const exe = path.join(root, dir, 'codex.exe');
      try {
        const m = fs.statSync(exe).mtimeMs;
        if (!best || m > best.m) best = { exe, m };
      } catch { /* no codex.exe in this folder */ }
    }
  } catch { /* the desktop app is not installed */ }
  return best ? best.exe : null;
}

/** The codex binary of a running desktop app: the process started with `app-server` from inside the app. */
function runningAppServer(insideApp) {
  try {
    const out = execFileSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf8', timeout: 10000 });
    for (const line of out.split('\n')) {
      const m = line.match(/^(\/\S.*?\/codex)\s(?:.*\s)?app-server(?:\s|$)/);
      if (m && insideApp(m[1]) && isFile(m[1])) return m[1];
    }
  } catch { /* no ps or nothing running */ }
  return null;
}

function locateOnMac() {
  const inApp = p => /\.app\//.test(p);
  const running = runningAppServer(inApp);
  if (running) return running;
  for (const apps of ['/Applications', path.join(os.homedir(), 'Applications')]) {
    for (const name of ['Codex.app', 'ChatGPT.app']) {
      const res = path.join(apps, name, 'Contents', 'Resources');
      for (const p of [path.join(res, 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'), path.join(res, 'codex')]) {
        if (isFile(p)) return p;
      }
    }
  }
  return null;
}

function locateOnLinux() {
  const inApp = p => /\/resources\/(?:codex-cli\/)?codex$/.test(p) || /codex-desktop|\/Codex\//i.test(p);
  const running = runningAppServer(inApp);
  if (running) return running;
  const roots = ['/opt/Codex', '/opt/codex', '/opt/OpenAI/Codex', '/usr/lib/codex', '/usr/lib/codex-desktop',
    path.join(os.homedir(), '.local', 'share', 'codex-desktop')];
  for (const root of roots) {
    for (const p of [path.join(root, 'resources', 'codex'), path.join(root, 'resources', 'codex-cli', 'codex')]) {
      if (isFile(p)) return p;
    }
  }
  return null;
}

function whichCodex() {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    if (process.platform !== 'win32') {
      if (isFile(path.join(dir, 'codex'))) return path.join(dir, 'codex');
      continue;
    }
    if (isFile(path.join(dir, 'codex.exe'))) return path.join(dir, 'codex.exe');
    // npm on Windows puts a codex.cmd shim on PATH; the real codex.exe sits inside the package.
    if (isFile(path.join(dir, 'codex.cmd'))) {
      const exe = findFile(path.join(dir, 'node_modules', '@openai'), 'codex.exe', 7);
      if (exe) return exe;
    }
  }
  return null;
}

function findFile(root, name, depth) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name) return path.join(root, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = findFile(path.join(root, e.name), name, depth - 1);
    if (hit) return hit;
  }
  return null;
}

/** Names of the MCP servers the user has set up for Codex in config.toml. */
function configuredMcpServers() {
  try {
    const text = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf8');
    const names = new Set();
    for (const m of text.matchAll(/^[ \t]*\[mcp_servers\.([A-Za-z0-9_-]+)\][ \t]*\r?$/gm)) names.add(m[1]);
    return [...names];
  } catch {
    return [];
  }
}

class CodexAppServer extends EventEmitter {
  /**
   * @param {object} opts
   * @param {(line: string) => void} [opts.log]
   * @param {string[]} [opts.keepMcp] names of Codex MCP servers to leave on
   * @param {(method: string, params: any) => any} [opts.onServerRequest]
   */
  constructor(opts = {}) {
    super();
    this.log = opts.log || (() => {});
    this.keepMcp = new Set(opts.keepMcp || []);
    this.onServerRequest = opts.onServerRequest || null;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.chunks = [];
    this.stderrTail = [];
    this.exited = false;
    this.binary = null;
    this.serverInfo = null;
  }

  async start() {
    this.binary = findCodexBinary();
    // A fresh install has no ~/.codex yet, and codex refuses to start when CODEX_HOME does not exist.
    try { fs.mkdirSync(CODEX_HOME, { recursive: true }); } catch { /* codex reports it */ }
    const args = [];
    // Codex's own MCP servers (Blender, Unity, Playwright...) stay off here:
    // each chat would start a second copy of them next to the ones already in use.
    for (const name of configuredMcpServers()) {
      if (!this.keepMcp.has(name)) args.push('-c', `mcp_servers.${name}.enabled=false`);
    }
    args.push('app-server');
    this.log(`spawn ${this.binary} ${args.join(' ')}`);

    this.child = spawn(this.binary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, CODEX_HOME },
    });
    this.child.on('error', err => this._fail(new Error('could not start codex app-server: ' + err.message)));
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this._fail(new Error(`codex app-server exited (code ${code}, signal ${signal}). ${this.stderrTail.slice(-5).join(' | ')}`));
      this.emit('exit', code, signal);
    });
    this.child.stdout.on('data', buf => this._onData(buf));
    this.child.stderr.on('data', buf => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
        this.log('[stderr] ' + line);
      }
    });
    this.child.stdin.on('error', err => this.log('stdin error: ' + err.message));

    const init = await this.request('initialize', {
      clientInfo: { name: 'claude_codex_bridge', title: 'Claude ↔ Codex bridge', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    }, 60000);
    this.serverInfo = init;
    this.notify('initialized');
    return init;
  }

  get alive() {
    return !!this.child && !this.exited;
  }

  _fail(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  _onData(buf) {
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl === -1) break;
      this.chunks.push(buf.subarray(start, nl));
      const line = Buffer.concat(this.chunks).toString('utf8');
      this.chunks = [];
      start = nl + 1;
      if (line.trim()) this._onLine(line);
    }
    if (start < buf.length) this.chunks.push(buf.subarray(start));
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log('unparsable line from app-server: ' + line.slice(0, 300));
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`);
        e.code = msg.error.code;
        e.data = msg.error.data;
        p.reject(e);
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (hasId && msg.method) {
      this._answerServerRequest(msg);
      return;
    }
    if (msg.method) this.emit('notification', msg.method, msg.params || {});
  }

  async _answerServerRequest(msg) {
    try {
      const result = this.onServerRequest ? await this.onServerRequest(msg.method, msg.params || {}) : undefined;
      if (result === undefined) {
        this._write({ id: msg.id, error: { code: -32601, message: `${msg.method} is not supported by this client` } });
      } else {
        this._write({ id: msg.id, result });
      }
    } catch (err) {
      this._write({ id: msg.id, error: { code: -32000, message: String(err && err.message || err) } });
    }
  }

  _write(obj) {
    if (!this.alive) throw new Error('codex app-server is not running');
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer from codex app-server in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._write(params === undefined ? { method, id } : { method, id, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    this._write(params === undefined ? { method } : { method, params });
  }

  /**
   * Shut the server down and wait until the process is gone.
   * Codex keeps a writer lock on every chat a process has loaded and frees it only
   * when the process exits, so this is how a chat is handed back to the desktop app.
   */
  stop(graceMs = 2500) {
    if (!this.child || this.exited) return Promise.resolve();
    const child = this.child;
    return new Promise(resolve => {
      const kill = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, graceMs);
      child.once('exit', () => { clearTimeout(kill); resolve(); });
      try { child.stdin.end(); } catch { /* already closed */ }
    });
  }
}

module.exports = { CodexAppServer, findCodexBinary, configuredMcpServers, CODEX_HOME };
