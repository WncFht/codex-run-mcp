import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const defaults = {
  allowedRoots: [],
  models: [],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  permissions: ['read-only', 'workspace-write'],
  defaultModel: '',
  defaultEffort: 'medium',
  defaultPermission: 'workspace-write',
  permissionCeiling: 'workspace-write',
  maxConcurrent: 5,
  defaultWaitMs: 120000,
  maxWaitMs: 150000,
  timeoutMs: 7200000,
  maxTimeoutMs: 7200000,
  idleTimeoutMs: 900000,
  modelContextWindow: null,
  autoCompactTokenLimit: null,
  autoCompactTokenLimitScope: '',
  maxInlineOutputChars: 12000,
  maxBatchInlineChars: 24000,
  cancelWaitMs: 3000,
};

function loadConfig() {
  const custom = process.env.CODEX_MCP_CONFIG?.trim();
  const path = custom ? resolve(custom) : new URL('./config.json', import.meta.url);
  if (!custom && !existsSync(path)) return { ...defaults };
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return { ...defaults, ...raw };
}

export const config = loadConfig();

function resolveRoots() {
  const fromEnv = process.env.CODEX_MCP_ALLOWED_ROOTS;
  const raw = fromEnv !== undefined
    ? fromEnv.split(delimiter).map(s => s.trim()).filter(Boolean)
    : (Array.isArray(config.allowedRoots) ? config.allowedRoots.filter(Boolean) : []);
  return raw.map(r => {
    try { return realpathSync(r); } catch { return resolve(r); }
  });
}

export const allowedRoots = resolveRoots();
export function isAllowedCwd(canonicalCwd) {
  if (!allowedRoots.length) return true;
  return allowedRoots.some(r => canonicalCwd === r || canonicalCwd.startsWith(r + '/'));
}

const defaultDataDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'codex-mcp');
export const dataDir = resolve(process.env.CODEX_MCP_DATA_DIR || defaultDataDir);
export const id = prefix => prefix + '_' + randomBytes(8).toString('hex');
const sessionFile = sid => join(dataDir, 'sessions', sid + '.json');
const historyFile = rid => join(dataDir, 'outputs', rid + '.json');
export const outputFile = rid => join(dataDir, 'outputs', rid + '.md');
export const abortFile = rid => join(dataDir, 'abort', rid + '.json');
const slots = Array.from({ length: config.maxConcurrent }, (_, i) => join(dataDir, 'slots', `slot-${i}.lock`));

export function initializeStore() {
  for (const dir of ['slots', 'sessions', 'outputs', 'abort']) {
    mkdirSync(join(dataDir, dir), { recursive: true, mode: 0o700 });
  }
  for (const path of slots) closeSync(openSync(path, 'a', 0o600));
}

const perlLock = 'use Fcntl ":flock"; use Errno; open(my $f, "<&=", 3) or exit 2; flock($f, LOCK_EX|LOCK_NB) ? exit 0 : ($!{EWOULDBLOCK} || $!{EAGAIN} ? exit 1 : exit 2);';

function lock(path) {
  const fd = openSync(path, 'a+', 0o600);
  // fd 3 shares our open file description. Closing the parent's fd unlocks it.
  const r = process.platform === 'linux'
    ? spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] })
    : spawnSync('/usr/bin/perl', ['-e', perlLock], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (r.status === 0) return () => closeSync(fd);
  closeSync(fd);
  if (r.status === 1) return null;
  throw r.error || new Error('flock failed: ' + r.stderr);
}

export const sessionLock = sid => lock(join(dataDir, 'sessions', sid + '.lock'));
export function slotLock() {
  for (const path of slots) {
    const release = lock(path);
    if (release) return release;
  }
  return null;
}

function atomic(path, data) {
  const tmp = path + '.' + id('tmp');
  try {
    writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}
export const session = sid => read(sessionFile(sid));
export const save = state => atomic(sessionFile(state.sessionId), state);
export const remember = state => atomic(historyFile(state.runId), state);
export const requestAbort = rid => atomic(abortFile(rid), { runId: rid });
export const sessionIds = () => readdirSync(join(dataDir, 'sessions'))
  .filter(name => /^codex_[0-9a-f]{16}\.json$/.test(name)).map(name => name.slice(0, -5));

export function runningSessions() {
  return sessionIds().map(session).filter(s => s?.status === 'running');
}

export function slotSummary() {
  return { active: Math.min(config.maxConcurrent, runningSessions().length), limit: config.maxConcurrent };
}

export function recentSessions(limit) {
  if (!limit || limit <= 0) return [];
  return sessionIds()
    .map(session)
    .filter(s => s && s.status !== 'running')
    .sort((a, b) => (b.finishedAt || b.updatedAt || 0) - (a.finishedAt || a.updatedAt || 0))
    .slice(0, limit);
}

// Caller holds the session lock through output publication and the metadata rename.
export async function finish(state, status, error, lastText = '') {
  const path = state.outputPath;
  const draft = path + '.partial';
  if (!existsSync(path)) {
    if (!statSync(draft, { throwIfNoEntry: false })?.size) {
      writeFileSync(draft, lastText, { mode: 0o600 });
    }
    if (status === 'stale') {
      // An orphan might still have the draft inode open after its MCP owner crashed.
      const snapshot = draft + '.snapshot';
      copyFileSync(draft, snapshot);
      renameSync(snapshot, path);
      rmSync(draft, { force: true });
    } else renameSync(draft, path);
  }
  let totalChars = 0;
  let preview = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    totalChars += chunk.length;
    if (preview.length < 240) preview += chunk.slice(0, 240 - preview.length);
  }
  const now = Date.now();
  const terminal = { ...state, status, error, preview, totalChars, phase: status, finishedAt: now,
    updatedAt: now, durationMs: now - state.startedAt, resumable: Boolean(state.codexThreadId) };
  save(terminal);
  return terminal;
}

export async function recover(state) {
  if (state?.status === 'running') {
    return finish(state, 'stale', 'The owner lost its session lock.', state.preview);
  }
  return state;
}

export async function current(sid, rid) {
  let state = session(sid);
  if (state?.status === 'running' && (!rid || state.runId === rid)) {
    const unlock = sessionLock(sid);
    if (unlock) {
      try { state = await recover(session(sid)); }
      finally { unlock(); }
    }
  }
  return rid && state?.runId !== rid ? read(historyFile(rid)) : state;
}

// Read only the ends even when the full answer is many megabytes.
export function inline(state, budget) {
  const { totalChars, outputPath } = state;
  if (totalChars <= budget) return { output: readFileSync(outputPath, 'utf8'), truncated: false };
  if (!budget) return { output: '', truncated: true };
  const marker = '\n…\n'.slice(0, budget);
  const tail = Math.floor((budget - marker.length) / 2);
  const head = budget - marker.length - tail;
  const size = statSync(outputPath).size;
  const fd = openSync(outputPath, 'r');
  function edge(chars, fromEnd) {
    if (!chars) return '';
    const bytes = Buffer.alloc(Math.min(size, chars * 4 + 4));
    const n = readSync(fd, bytes, 0, bytes.length, fromEnd ? size - bytes.length : 0);
    const text = bytes.toString('utf8', 0, n);
    return fromEnd ? text.slice(-chars).replace(/^[\uDC00-\uDFFF]/, '')
      : text.slice(0, chars).replace(/[\uD800-\uDBFF]$/, '');
  }
  try { return { output: edge(head, false) + marker + edge(tail, true), truncated: true }; }
  finally { closeSync(fd); }
}
