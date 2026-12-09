import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { glob, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { abortFile, config } from './store.mjs';

const maxLine = 2 * 1024 * 1024;
const threadPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Split on byte 0x0a before decoding. An oversized record never enters JSON.parse.
function jsonLines(onEvent, onOversize) {
  const decoder = new StringDecoder('utf8');
  let line = '', bytes = 0, discard = false;
  function end() {
    if (!discard) {
      line += decoder.end();
      let event;
      try { event = JSON.parse(line); } catch { /* Blank or incomplete record. */ }
      if (event && typeof event === 'object') onEvent(event);
    }
    line = '';
    bytes = 0;
    discard = false;
  }
  function push(chunk) {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start);
      const stop = lf < 0 ? chunk.length : lf;
      bytes += stop - start;
      if (!discard && bytes > maxLine) {
        decoder.end();
        line = '';
        discard = true;
        onOversize();
      }
      if (!discard) line += decoder.write(chunk.subarray(start, stop));
      if (lf < 0) break;
      end();
      start = lf + 1;
    }
  }
  return { push, end };
}

function rolloutMonitor() {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  let path, stamp, baseline = 0, nextSearch = 0;
  async function sample(threadId, { initial = false, force = false } = {}) {
    if (!threadId || !threadPattern.test(threadId)) return false;
    try {
      if (!path) {
        if (!force && performance.now() < nextSearch) return false;
        nextSearch = performance.now() + 1000;
        for await (const file of glob(`????/??/??/rollout-*-${threadId}.jsonl`, { cwd: root })) {
          path = join(root, file);
          break;
        }
        if (!path) return false;
      }
      const info = await stat(path, { bigint: true });
      const next = info.size + '/' + info.mtimeNs;
      const different = stamp !== next;
      stamp = next;
      if (initial) baseline = Number(info.size);
      return different;
    } catch (err) {
      if (err.code === 'ENOENT') path = undefined;
      return false;
    }
  }
  async function compacted(threadId) {
    await sample(threadId, { force: true });
    if (!path) return 0;
    let records = 0, notices = 0;
    const parser = jsonLines(e => {
      if (e.type === 'compacted') records++;
      if (e.type === 'event_msg' && e.payload?.type === 'context_compacted') notices++;
    }, () => {});
    try {
      for await (const chunk of createReadStream(path, { start: baseline })) parser.push(chunk);
      parser.end();
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return Math.max(records, notices);
  }
  return { sample, compacted };
}

function signalGroup(pid, signal) {
  if (!pid) return false;
  try { process.kill(-pid, signal); return true; }
  catch (err) {
    if (err.code === 'ESRCH') return false;
    // macOS Darwin can transiently return EPERM while a SIGKILLed process group is tearing down.
    if (err.code === 'EPERM' && process.platform === 'darwin') return false;
    throw err;
  }
}

// A sandbox can mount /proc from its parent PID namespace. Resolve our child's
// procfs PID while it is still our child. setsid makes that PID its procfs PGID.
function procGroup(pid) {
  if (!pid) return null;
  try {
    if (Number(readFileSync('/proc/self/stat', 'utf8').split(' ')[0]) === process.pid) return pid;
    for (const outer of readFileSync('/proc/thread-self/children', 'utf8').trim().split(/\s+/)) {
      if (!outer) continue;
      try {
        const info = readFileSync(`/proc/${outer}/status`, 'utf8');
        if (Number(info.match(/^NSpid:(.*)$/m)?.[1].trim().split(/\s+/).at(-1)) === pid) return Number(outer);
      } catch (err) { if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err; }
    }
  } catch { /* Non-Linux or restricted /proc falls back to signalGroup(pid, 0). */ }
  return null;
}

// A zombie can keep kill(-pgid, 0) successful until its parent reaps it.
function hasLiveMember(pgid, procPgid) {
  if (!signalGroup(pgid, 0)) return false;
  if (procPgid) {
    try {
      for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        try {
          const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
          const [status, , group] = s.slice(s.lastIndexOf(')') + 2).split(' ');
          if (Number(group) === procPgid && status !== 'Z' && status !== 'X') return true;
        } catch (err) { if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err; }
      }
      return false;
    } catch { /* Fall through to ps on restricted /proc. */ }
  }
  const r = spawnSync('ps', ['-ax', '-o', 'pgid=,stat='], { encoding: 'utf8' });
  if (r.status !== 0) return false;
  return r.stdout.split(/\r?\n/).some(line => {
    const [g, st] = line.trim().split(/\s+/);
    return Number(g) === pgid && Boolean(st) && !st.startsWith('Z') && !st.startsWith('X');
  });
}

const codexKeyPattern = /^[A-Za-z0-9_.-]+$/;
function tomlValue(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (Array.isArray(v)) return '[' + v.map(tomlValue).join(', ') + ']';
  throw new Error('Unsupported codexConfig value type');
}

function extraCodexArgs() {
  const entries = config.codexConfig && typeof config.codexConfig === 'object' && !Array.isArray(config.codexConfig)
    ? Object.entries(config.codexConfig) : [];
  const out = [];
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    if (!codexKeyPattern.test(k)) throw new Error('Invalid codexConfig key: ' + k);
    out.push('-c', `${k}=${tomlValue(v)}`);
  }
  return out;
}

export async function execute(state, prompt, timeoutMs, signal, onUpdate) {
  const { model, reasoningEffort, permission, cwd, codexThreadId: threadId } = state;
  const common = ['--json', '--skip-git-repo-check',
    ...extraCodexArgs(),
    ...(model ? ['-m', model] : []),
    ...(reasoningEffort ? ['-c', `model_reasoning_effort="${reasoningEffort}"`] : []),
    '-c', `sandbox_mode="${permission}"`, '-c', 'approval_policy="never"',
    ...(Number.isSafeInteger(config.modelContextWindow) && config.modelContextWindow > 0
      ? ['-c', `model_context_window=${config.modelContextWindow}`] : []),
    ...(Number.isSafeInteger(config.autoCompactTokenLimit) && config.autoCompactTokenLimit > 0
      ? ['-c', `model_auto_compact_token_limit=${config.autoCompactTokenLimit}`,
         ...(config.autoCompactTokenLimitScope ? ['-c', `model_auto_compact_token_limit_scope="${config.autoCompactTokenLimitScope}"`] : [])]
      : []),
    '-o', state.outputPath + '.partial'];
  const args = threadId ? ['exec', 'resume', ...common, threadId, '-'] : ['exec', ...common, '-'];
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;

  const rollout = rolloutMonitor();
  const started = performance.now();
  if (threadId) await rollout.sample(threadId, { initial: true }); // Baseline the previous turn before spawning.
  if (signal.aborted) return { status: 'cancelled', error: 'cancelled', lastText: '' };
  writeFileSync(state.outputPath + '.partial', '', { flag: 'wx', mode: 0o600 });
  const child = spawn('codex', args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let activity = performance.now(), lastSave = 0, pendingSave = null, checking = false, ended = false;
  let completed = false, failure = '', lastText = '', stderr = '', reason = '', killing;
  state.pid = child.pid || null;
  const procPgid = procGroup(child.pid);

  function stop(why) {
    if (!reason) reason = why;
    if (killing) return killing;
    killing = (async () => {
      if (!signalGroup(child.pid, 'SIGTERM')) return;
      const deadline = performance.now() + 2000;
      while (signalGroup(child.pid, 0) && performance.now() < deadline) await delay(40);
      if (signalGroup(child.pid, 'SIGKILL')) {
        const killDeadline = performance.now() + 3000;
        while (hasLiveMember(child.pid, procPgid) && performance.now() < killDeadline) await delay(40);
      }
    })();
    return killing;
  }
  function update(force = false) {
    if (ended) return;
    const gap = performance.now() - lastSave;
    if (!force && gap < 200) {
      pendingSave ??= setTimeout(() => { pendingSave = null; update(true); }, Math.max(1, 200 - gap));
      return;
    }
    if (pendingSave) { clearTimeout(pendingSave); pendingSave = null; }
    lastSave = performance.now();
    try { onUpdate(); } catch (err) { stop(err.message); }
  }
  function warning(message) {
    state.warnings.push(String(message).slice(0, 160));
    if (state.warnings.length > 3) state.warnings.shift();
  }
  function observe(e) {
    const item = e.item || {};
    if (e.type === 'thread.started' && typeof e.thread_id === 'string' && threadPattern.test(e.thread_id)) {
      state.codexThreadId = e.thread_id;
      state.resumable = true;
      return update(true);
    }
    if (e.type === 'turn.started') state.phase = 'thinking';
    if (e.type === 'item.started') {
      state.step++;
      state.phase = item.type === 'reasoning' ? 'thinking' : String(item.type || 'working').slice(0, 40);
    }
    if (e.type === 'item.completed') {
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text) {
        lastText = item.text;
        state.preview = lastText.slice(0, 240);
      }
      if (['file_change', 'command_execution', 'mcp_tool_call', 'web_search', 'collab_tool_call'].includes(item.type)) {
        state.toolCalls++;
      }
      if (item.type === 'file_change') {
        for (const change of Array.isArray(item.changes) ? item.changes : [item]) {
          const path = change?.path;
          if (typeof path !== 'string' || !path || state.patchedFiles.includes(path)) continue;
          if (state.patchedFiles.length < 16 && state.patchedFiles.join('').length + path.length <= 700) {
            state.patchedFiles.push(path);
          } else state.patchedFilesTruncated = true;
        }
      }
      if (item.type === 'error') warning(item.message || 'item error');
    }
    if (e.type === 'thread.compacted' || e.type === 'context_compacted' ||
        (e.type === 'item.completed' && item.type === 'context_compaction')) state.compactedCount++;
    if (e.type === 'error') warning(e.message || e.error?.message || 'Codex warning');
    if (e.type === 'turn.failed') failure = String(e.error?.message || e.message || 'turn.failed').slice(0, 400);
    if (e.type === 'turn.completed') {
      completed = true;
      for (const [key, value] of Object.entries(e.usage || {})) {
        if (/^[a-z_]{1,40}$/.test(key) && Number.isSafeInteger(value) &&
            Object.keys(state.usage).length < 12) state.usage[key] = value;
      }
    }
    update();
  }

  const parser = jsonLines(observe, () => state.oversizedLines++);
  child.stdout.on('data', chunk => { activity = performance.now(); parser.push(chunk); });
  child.stdout.once('end', parser.end);
  child.stderr.on('data', chunk => {
    activity = performance.now();
    stderr = (stderr + chunk.toString('utf8').slice(-400)).slice(-400);
  });
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', err => { failure = err.message; resolve(null); });
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.once('error', err => { if (err.code !== 'EPIPE') stop(err.message); });
  child.stdin.end(prompt);
  update(true);
  const abort = () => { if (!ended) stop('cancelled'); };
  signal.addEventListener('abort', abort, { once: true });
  const wall = setTimeout(() => stop('wall-timeout'), Math.max(1, timeoutMs - (performance.now() - started)));
  const poll = setInterval(async () => {
    if (reason || ended) return;
    if (existsSync(abortFile(state.runId))) return abort();
    if (checking) return;
    checking = true;
    try {
      if (await rollout.sample(state.codexThreadId)) activity = performance.now();
      if (!ended && performance.now() - activity >= config.idleTimeoutMs) stop('idle-timeout');
    } finally { checking = false; }
  }, Math.min(250, config.idleTimeoutMs));
  try {
    const code = await exited;
    if (signalGroup(child.pid, 0) && !killing) stop(''); // Includes descendants that closed their pipes.
    await killing;
    await Promise.race([closed, delay(500, null, { ref: false })]);
    if (killing) await killing;
    ended = true;
    clearTimeout(wall);
    clearTimeout(pendingSave);
    clearInterval(poll);
    parser.end();
    try { state.compactedCount = Math.max(state.compactedCount, await rollout.compacted(state.codexThreadId)); }
    catch (err) { warning('Rollout telemetry: ' + err.message); }
    if (reason === 'wall-timeout' || reason === 'idle-timeout') {
      state.timeoutKind = reason;
      return { status: 'timeout', error: reason, lastText };
    }
    if (reason === 'cancelled') return { status: 'cancelled', error: reason, lastText };
    const ok = code === 0 && completed && !failure && !reason;
    const error = reason || failure || stderr.trim() || state.warnings.at(-1) || `exit ${code}, turn.completed=${completed}`;
    return { status: ok ? 'completed' : 'failed', error: ok ? '' : error.slice(0, 400), lastText };
  } finally {
    clearTimeout(wall);
    clearTimeout(pendingSave);
    clearInterval(poll);
    signal.removeEventListener('abort', abort);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
