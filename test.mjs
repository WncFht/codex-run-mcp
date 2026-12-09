import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { config, readRunReadOnly } from './store.mjs';

function connect({ command, args = [], env = process.env } = {}) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let nextId = 0;
  function fail(err) {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise(resolve => child.once('close', code => {
    fail(new Error(`MCP exited (${code})`));
    resolve(code);
  }));
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line);
    const entry = pending.get(m.id);
    if (!entry) return;
    if (m.error) entry.reject(new Error(m.error.message));
    else entry.resolve(m.result);
  });
  const write = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  function rpc(method, params) {
    const id = ++nextId;
    let timer;
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      timer = setTimeout(() => reject(new Error('MCP request timed out: ' + method)), 150_000);
      write({ id, method, params });
    }).finally(() => { clearTimeout(timer); pending.delete(id); });
    return Object.assign(promise, { id });
  }
  async function call(name, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), !payload.ok);
    return payload;
  }
  return { rpc, call, notify: (method, params) => write({ method, params }), child, closed,
    close() { child.stdin.end(); return closed; } };
}

const selfDir = import.meta.dirname;
const tmp = mkdtempSync(join(tmpdir(), 'codex-mcp-tests-'));
const ws = join(tmp, 'ws');
mkdirSync(ws);
const cwd = ws;
const data = join(tmp, 'data');
const liveClients = new Set();
const cfgFile = join(tmp, 'config.json');
const baseConfig = {
  ...config,
  allowedRoots: [ws],
  models: ['model-a', 'model-b', 'model-c'],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  permissions: ['read-only', 'workspace-write'],
  defaultModel: 'model-a',
  defaultEffort: 'medium',
  defaultPermission: 'workspace-write',
  permissionCeiling: 'workspace-write',
  maxConcurrent: 5,
  defaultWaitMs: 120000,
  maxWaitMs: 150000,
  timeoutMs: 7200000,
  maxTimeoutMs: 7200000,
  idleTimeoutMs: 900000,
  modelContextWindow: 262000,
  autoCompactTokenLimit: 235800,
  autoCompactTokenLimitScope: 'total',
  maxInlineOutputChars: 12000,
  maxBatchInlineChars: 24000,
  cancelWaitMs: 3000,
};
function configure(overrides) {
  writeFileSync(cfgFile, JSON.stringify({ ...baseConfig, ...overrides }));
}
configure({});
const env = { ...process.env, PATH: tmp + ':' + process.env.PATH, CODEX_MCP_DATA_DIR: data,
  CODEX_MCP_CONFIG: cfgFile, CODEX_HOME: tmp, CODEX_SQLITE_HOME: tmp, FAKE_DIR: tmp,
  CODEX_THREAD_ID: 'outer', CODEX_SESSION_ID: 'outer' };
const fixture = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const dir = process.env.FAKE_DIR, args = process.argv.slice(2);
const spec = JSON.parse(readFileSync(0, 'utf8'));
const thread = args[1] === 'resume' ? args.at(-2) : randomUUID();
const out = args[args.indexOf('-o') + 1];
writeFileSync(out + '.argv', JSON.stringify({ args, cwd: process.cwd(), color: process.env.NO_COLOR,
  thread: process.env.CODEX_THREAD_ID, session: process.env.CODEX_SESSION_ID }));
function emit(event) { writeSync(1, JSON.stringify(event) + '\r\n'); }
if (spec.stubborn) process.on('SIGTERM', () => {});
if (spec.descendant) {
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM',()=>{});const fs=require('fs');let p=String(process.pid);try{p=fs.readFileSync('/proc/self/stat','utf8').split(' ')[0]}catch{}fs.writeFileSync(process.argv[1],p);setInterval(()=>{},60000)",
    join(dir, 'descendant')], { stdio: ['ignore', 1, 2] });
  child.unref();
  while (!existsSync(join(dir, 'descendant'))) await delay(10);
}
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'partial ' + thread } });
if (spec.large) {
  writeSync(1, 'x'.repeat(3 * 1024 * 1024) + '\n');
  writeFileSync(out, 'HEAD' + '界🦊'.repeat(800000) + 'TAIL');
}
if (spec.telemetry) {
  emit({ type: 'error', message: 'startup warning' });
  emit({ type: 'item.completed', item: { type: 'error', message: 'recoverable item' } });
  emit({ type: 'item.started', item: { type: 'command_execution' } });
  emit({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'HIDDEN_STDOUT' } });
  emit({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'real.txt', diff: 'HIDDEN_DIFF' }] } });
  emit({ type: 'item.completed', item: { type: 'context_compaction' } });
}
const rollDir = join(dir, 'sessions/2026/12/07');
mkdirSync(rollDir, { recursive: true });
const rollout = join(rollDir, 'rollout-example-' + thread + '.jsonl');
if (!existsSync(rollout)) writeFileSync(rollout, '');
if (spec.compactRollout) {
  appendFileSync(rollout, '{"type":"compacted","payload":{}}\n');
  appendFileSync(rollout, '{"type":"event_msg","payload":{"type":"context_compacted"}}\n');
}
if (spec.otherRollout) setInterval(() => appendFileSync(join(rollDir, 'rollout-other.jsonl'), 'x'), 80).unref();
if (spec.activity) setInterval(() => appendFileSync(rollout, '{}\n'), 80).unref();
if (spec.stderr) setInterval(() => writeSync(2, '.'), 80).unref();
if (spec.gate) while (!existsSync(join(dir, spec.gate))) await delay(25);
if (spec.fail) emit({ type: 'turn.failed', error: { message: 'terminal evidence' } });
const final = Buffer.from(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '完整🦊' } }));
const split = final.indexOf(Buffer.from('🦊')) + 2;
writeSync(1, final.subarray(0, split));
await delay(10);
writeSync(1, final.subarray(split));
writeSync(1, '\r\n');
if (!spec.incomplete) writeSync(1, JSON.stringify({ type: 'turn.completed', usage: { output_tokens: 4 } }));
process.exitCode = spec.exitCode || 0;
`;
writeFileSync(join(tmp, 'codex'), fixture, { mode: 0o700 });
function client(extraEnv = {}) {
  const c = connect({ command: process.execPath, args: [join(selfDir, 'server.mjs')], env: { ...env, ...extraEnv } });
  liveClients.add(c);
  return c;
}
const a = client(), b = client();
after(async () => {
  await Promise.all([...liveClients].map(c => c.close()));
  rmSync(tmp, { recursive: true, force: true });
});
async function until(fn, message = 'condition') {
  const deadline = performance.now() + 10000;
  for (;;) {
    const value = await fn();
    if (value) return value;
    assert.ok(performance.now() < deadline, 'timed out waiting for ' + message);
    await delay(20);
  }
}
const launch = (client, spec = {}, options = {}) => client.call('codex_run', { cwd, prompt: JSON.stringify(spec), ...options });
const poll = (client, ids, options = {}) => client.call('codex_wait', { sessionIds: ids, waitMs: 0, ...options });
async function finished(client, id) {
  const r = await poll(client, [id], { waitMs: 10000 });
  assert.equal(r.waitExpired, false);
  return r.items[0];
}
const disk = id => JSON.parse(readFileSync(join(data, 'sessions', id + '.json')));
const started = id => until(() => disk(id).codexThreadId, 'thread.started');
const release = gate => writeFileSync(join(tmp, gate), '');
const cancel = (client, ids) => client.call('codex_cancel', { sessionIds: ids });

test('six admissions across two servers hold exactly five permanent slots', async () => {
  const attempts = await Promise.all(Array.from({ length: 6 }, (_, i) => launch(i % 2 ? a : b, { gate: 'capacity' })));
  const admitted = attempts.filter(x => x.ok);
  assert.equal(admitted.length, 5);
  const denied = attempts.find(x => !x.ok);
  assert.equal(denied.code, 'capacity-full');
  assert.deepEqual(denied.slots, { active: 5, limit: 5 });
  assert.ok(Array.isArray(denied.running));
  assert.equal(admitted[0].slots.limit, 5);
  for (const r of admitted) assert.equal(disk(r.sessionId).runId, r.runId);
  const slotsDir = join(data, 'slots');
  const inodes = () => readdirSync(slotsDir).sort().map(f => statSync(join(slotsDir, f)).ino);
  const locked = inodes();
  assert.equal(locked.length, 5);
  release('capacity');
  const result = await poll(b, admitted.map(x => x.sessionId), { mode: 'all', waitMs: 10000 });
  assert.ok(result.items.every(s => s.status === 'completed'));
  assert.deepEqual(inodes(), locked);
});

test('resume race, old abort marker isolation, explicit CLI flags and permission inheritance', async () => {
  const first = await launch(a, {}, { permission: 'read-only', reasoningEffort: 'high', waitMs: 10000 });
  assert.equal(first.status, 'completed');
  const { sessionId } = first;
  const options = { sessionId, prompt: JSON.stringify({ gate: 'resume' }), model: baseConfig.models[2] };
  const both = await Promise.all([a, b].map(c => c.call('codex_run', options)));
  const winner = both.find(x => x.ok), loser = both.find(x => !x.ok);
  assert.equal(loser.code, 'session-busy');
  assert.equal(loser.activeRunId, winner.runId);
  writeFileSync(join(data, 'abort', first.runId + '.json'), '{}');
  await delay(350);
  assert.equal(disk(sessionId).status, 'running');
  release('resume');
  const second = await finished(a, sessionId);
  assert.equal(second.status, 'completed');
  assert.equal(second.turnCount, 2);
  assert.equal(second.codexThreadId, first.codexThreadId);
  for (const [i, s] of [first, second].entries()) {
    const { args, ...metadata } = JSON.parse(readFileSync(s.outputPath + '.partial.argv'));
    assert.deepEqual(metadata, { cwd, color: '1' });
    const model = baseConfig.models[i ? 2 : 0];
    assert.deepEqual(args, ['exec', ...(i ? ['resume'] : []), '--json', '--skip-git-repo-check', '-m', model,
      '-c', 'model_reasoning_effort="high"', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"',
      '-c', 'model_context_window=' + baseConfig.modelContextWindow, '-c', 'model_auto_compact_token_limit=' + baseConfig.autoCompactTokenLimit,
      '-c', 'model_auto_compact_token_limit_scope="total"', '-o', s.outputPath + '.partial',
      ...(i ? [first.codexThreadId] : []), '-']);
    assert.equal(readFileSync(s.outputPath, 'utf8'), '完整🦊');
  }
});

test('wait any wakes for local and disk-only turns while all, ping and polls stay concurrent', async () => {
  for (const [i, owner] of [a, b].entries()) {
    const fast = await launch(owner, { gate: 'fast' + i });
    const slow = await launch(b, { gate: 'slow' + i });
    const ids = [slow.sessionId, fast.sessionId];
    const all = poll(a, ids, { mode: 'all', waitMs: 10000 });
    const any = a.call('codex_wait', { waitMs: 10000 });
    assert.deepEqual(await a.rpc('ping'), {});
    assert.equal((await poll(a, ids)).waitExpired, true);
    release('fast' + i);
    const r = await any;
    assert.deepEqual(r.items.map(s => s.status).sort(), ['completed', 'running']);
    assert.equal(r.waitExpired, false);
    // Move the fast session on to its next run before the original all snapshot resolves.
    const next = await launch(b, {}, { sessionId: fast.sessionId, waitMs: 10000 });
    assert.notEqual(next.runId, fast.runId);
    release('slow' + i);
    const done = await all;
    assert.deepEqual(done.items.map(s => s.runId), [slow.runId, fast.runId]);
    assert.ok(done.items.every(s => s.status === 'completed'));
  }
});

test('protocol wait cancellation leaves worker alive and cross-process cancel confirms lock release', async () => {
  const r = await launch(a, { gate: 'never' });
  await started(r.sessionId);
  const wait = b.rpc('tools/call', { name: 'codex_wait', arguments: { sessionIds: [r.sessionId] } });
  b.notify('notifications/cancelled', { requestId: wait.id });
  await assert.rejects(wait, /cancelled/);
  assert.equal(disk(r.sessionId).status, 'running');
  const unknown = 'codex_0000000000000000';
  const confirmation = await cancel(b, [r.sessionId, unknown]);
  assert.deepEqual(confirmation.items.map(s => s.status), ['cancelled', 'not-found']);
  assert.equal(disk(r.sessionId).status, 'cancelled');
  const lockPath = join(data, 'sessions', r.sessionId + '.lock');
  const unlocked = process.platform === 'linux'
    ? spawnSync('flock', ['-n', lockPath, 'true']).status === 0
    : spawnSync('/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $f,"+<",$ARGV[0]) or exit 2; exit(flock($f,LOCK_EX()|LOCK_NB()) ? 0 : 1)', lockPath]).status === 0;
  assert.equal(unlocked, true);
  assert.equal((await cancel(a, [r.sessionId])).items[0].status, 'already-terminal');
});

test('TERM-resistant descendant outlives its leader and cancelling stays honest until KILL', async () => {
  configure({ cancelWaitMs: 100 });
  const c = client();
  const r = await launch(c, { gate: 'never', descendant: true });
  await started(r.sessionId);
  const pid = Number(readFileSync(join(tmp, 'descendant')));
  const [item] = (await cancel(c, [r.sessionId])).items;
  assert.equal(item.status, 'cancelling');
  assert.ok(Number.isInteger(item.sinceUpdateSec) && item.sinceUpdateSec >= 0);
  assert.equal((await launch(b, {}, { sessionId: r.sessionId })).code, 'session-busy');
  assert.equal((await finished(b, r.sessionId)).status, 'cancelled');
  if (process.platform === 'linux') {
    const proc = '/proc/' + pid + '/stat';
    assert.ok(!existsSync(proc) || readFileSync(proc, 'utf8').includes(') Z '));
  } else {
    const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    assert.ok(ps.status !== 0 || !ps.stdout.trim() || ps.stdout.trim().startsWith('Z'));
  }
  configure({});
});

test('bounded JSONL, complete -o archives, UTF-8 framing and shared inline budget', async () => {
  const runs = await Promise.all([a, a, b].map(c => launch(c, { large: true, telemetry: true })));
  const ids = runs.map(s => s.sessionId);
  const result = await poll(a, ids, { mode: 'all', waitMs: 10000 });
  let inlineChars = 0;
  for (const s of result.items) {
    assert.equal(s.status, 'completed');
    assert.equal(s.oversizedLines, 1);
    assert.equal(s.toolCalls, 2);
    assert.deepEqual(s.patchedFiles, ['real.txt']);
    assert.equal(s.compactedCount, 1);
    assert.equal(s.usage.output_tokens, 4);
    assert.equal(s.warnings.length, 2);
    assert.equal(s.truncated, true);
    assert.ok(s.output.length <= baseConfig.maxInlineOutputChars);
    // Water-filling fair budget gives every oversized item an equal slice (never starved to "").
    assert.ok(s.output.length >= 7000 && s.output.startsWith('HEAD') && s.output.endsWith('TAIL'));
    inlineChars += s.output.length;
    assert.ok(!('pid' in s) && !('error' in s) && !('timeoutKind' in s));
    const full = readFileSync(s.outputPath, 'utf8');
    assert.equal(full, 'HEAD' + '界🦊'.repeat(800000) + 'TAIL');
    assert.equal(s.totalChars, full.length);
    const path = join(data, 'sessions', s.sessionId + '.json');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(statSync(path).size < 2500);
    assert.doesNotMatch(readFileSync(path, 'utf8'), /HIDDEN_/);
  }
  assert.ok(inlineChars > baseConfig.maxInlineOutputChars && inlineChars <= baseConfig.maxBatchInlineChars);
  assert.ok((await poll(b, ids, { includeOutput: false })).items.every(s => !('output' in s)));
});

test('rollout compaction records and notices count once, scoped to the current turn', async () => {
  const first = await launch(a, { compactRollout: true }, { waitMs: 10000 });
  assert.equal(first.compactedCount, 1);
  const second = await launch(a, {}, { sessionId: first.sessionId, waitMs: 10000 });
  assert.equal(second.compactedCount ?? 0, 0);
  const third = await launch(a, { compactRollout: true }, { sessionId: first.sessionId, waitMs: 10000 });
  assert.equal(third.compactedCount, 1);
});

test('exit zero needs turn.completed and turn.failed is sticky', async () => {
  for (const spec of [{ incomplete: true }, { fail: true }, { exitCode: 9 }]) {
    const s = await launch(a, spec, { waitMs: 10000 });
    assert.equal(s.status, 'failed');
    assert.equal(s.output, '完整🦊');
    assert.equal(s.resumable, true);
    assert.ok(s.error);
  }
});

test('independent wall and idle limits retain partial text and thread identity', async () => {
  configure({ idleTimeoutMs: 1200 });
  const c = client();
  for (const [spec, timeoutMs, kind] of [[{ stderr: true }, 1800, 'wall-timeout'],
    [{ otherRollout: true }, 4500, 'idle-timeout']]) {
    const s = await launch(c, { ...spec, gate: 'never' }, { timeoutMs, waitMs: 10000 });
    assert.equal(s.status, 'timeout');
    assert.equal(s.timeoutKind, kind);
    assert.equal(s.resumable, true);
    assert.equal(s.output, 'partial ' + s.codexThreadId);
  }
  const base = await launch(c, {}, { waitMs: 10000 });
  const resumed = await launch(c, { gate: 'never', activity: true },
    { sessionId: base.sessionId, timeoutMs: 3200, waitMs: 10000 });
  assert.equal(resumed.timeoutKind, 'wall-timeout');
  configure({});
});

test('configuration drives schemas, admission, canonical cwd and resume ceiling', async () => {
  const base = await launch(a, {}, { waitMs: 10000 });
  configure({ permissionCeiling: 'read-only', models: ['test-model'], defaultModel: 'test-model', maxWaitMs: 1234 });
  const c = client();
  const { tools } = await c.rpc('tools/list');
  assert.deepEqual(tools[0].inputSchema.properties.model.enum, ['test-model']);
  for (const args of [{ model: baseConfig.defaultModel }, { permission: 'workspace-write' }, { cwd: '/tmp' },
    { cwd: join(selfDir, 'test.mjs') }, { cwd: 'relative' }, { cwd: tmp + '/missing' },
    { waitMs: 1235 }, { waitMs: 1.1 }, { timeoutMs: 0 }, { sessionId: '../x' }, { arbitrary: true }]) {
    assert.equal((await launch(c, {}, args)).ok, false, JSON.stringify(args));
  }
  symlinkSync('/tmp', join(ws, 'escape'));
  assert.equal((await launch(c, {}, { cwd: join(ws, 'escape') })).ok, false);
  const resumed = await launch(c, {}, { sessionId: base.sessionId, model: 'test-model', waitMs: 1234 });
  assert.equal(resumed.permission, 'read-only');
  assert.equal(resumed.status, 'completed');
  assert.equal((await c.call('codex_cancel', { sessionIds: [] })).ok, false);
  assert.equal((await c.call('codex_wait', { includeOutput: 1 })).ok, false);
  assert.deepEqual((await c.call('codex_wait', {})).items, []);
  configure({});
});

test('EOF, SIGTERM and SIGINT finalize owned workers and release locks', async () => {
  for (const signal of ['EOF', 'SIGTERM', 'SIGINT']) {
    const c = client();
    const r = await launch(c, { gate: 'never' });
    await started(r.sessionId);
    const { pid } = disk(r.sessionId);
    if (signal === 'EOF') c.child.stdin.end();
    else c.child.kill(signal);
    assert.equal(await c.closed, 0);
    assert.equal(disk(r.sessionId).status, 'cancelled');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal((await launch(a, {}, { sessionId: r.sessionId, waitMs: 10000 })).status, 'completed');
  }
});

test('SIGKILL of lock owner makes the interrupted session recoverable as stale', async () => {
  const c = client();
  const r = await launch(c, { gate: 'after-crash' });
  await started(r.sessionId);
  const { pid } = disk(r.sessionId);
  c.child.kill('SIGKILL');
  await c.closed;
  process.kill(pid, 'SIGKILL'); // The detached fake is outside the dead server's process group.
  const state = (await a.call('codex_wait', { targets: [pair(r)], waitMs: 0 })).items[0];
  assert.equal(state.status, 'stale');
  assert.ok(existsSync(state.outputPath));
  assert.equal((await launch(b, {}, { sessionId: r.sessionId, waitMs: 10000 })).status, 'completed');
});

test('running preview, slots summary, recent lookup and portable open-source config mode', async () => {
  const running = await launch(a, { gate: 'preview-gate' }, { label: 'preview-check' });
  await started(running.sessionId);
  await until(() => disk(running.sessionId).preview, 'running preview');
  const active = await a.call('codex_wait', { waitMs: 0, includeOutput: false });
  assert.equal(active.slots.limit, baseConfig.maxConcurrent);
  assert.ok(active.slots.active >= 1);
  const item = active.items.find(x => x.sessionId === running.sessionId);
  assert.ok(item.preview.startsWith('partial '));
  assert.equal(item.label, 'preview-check');
  assert.ok(Number.isInteger(item.sinceUpdateSec) && item.sinceUpdateSec >= 0);
  assert.ok(!('pid' in item) && !('error' in item));
  release('preview-gate');
  await finished(a, running.sessionId);

  const rec = await a.call('codex_wait', { waitMs: 0, recent: 3, includeOutput: false });
  assert.ok(rec.items.length >= 1 && rec.items.length <= 3);
  assert.ok(rec.items.some(x => x.sessionId === running.sessionId && x.status === 'completed'));

  // Open-source neutral config: unrestricted models/roots, default danger-full-access, optional codexConfig passthrough.
  const openCfg = join(tmp, 'open-config.json');
  writeFileSync(openCfg, JSON.stringify({
    allowedRoots: [], models: [], defaultModel: '', defaultEffort: '',
    modelContextWindow: null, autoCompactTokenLimit: null, autoCompactTokenLimitScope: '',
    codexConfig: { web_search: 'live', 'sandbox_workspace_write.network_access': true, sandbox_mode: 'read-only' },
  }));
  const open = client({ CODEX_MCP_CONFIG: openCfg });
  const { tools } = await open.rpc('tools/list');
  assert.equal(tools[0].inputSchema.properties.model.enum, undefined);
  assert.equal(tools[0].inputSchema.properties.permission.default, 'danger-full-access');
  const free = await open.call('codex_run', { cwd: '/tmp', prompt: JSON.stringify({}), waitMs: 10000 });
  assert.equal(free.ok, true);
  assert.equal(free.status, 'completed');
  assert.equal(free.permission, 'danger-full-access');
  const { args } = JSON.parse(readFileSync(free.outputPath + '.partial.argv'));
  assert.ok(!args.includes('-m') && !args.some(x => x.includes('model_context_window') || x.includes('auto_compact')));
  assert.ok(args.includes('web_search="live"') && args.includes('sandbox_workspace_write.network_access=true'));
  assert.ok(args.lastIndexOf('sandbox_mode="danger-full-access"') > args.indexOf('sandbox_mode="read-only"'));
});

function pair({ sessionId, runId }) { return { sessionId, runId }; }
const pairArg = ({ sessionId, runId }) => sessionId + ':' + runId;
const fixtureA = { sessionId: 'codex_000000000000000a', runId: 'run_000000000000000a' };
const fixtureB = { sessionId: 'codex_000000000000000b', runId: 'run_000000000000000b' };

test('initialize explains exact waits and validation reports fields and tool-specific aliases', async () => {
  const { instructions } = await a.rpc('initialize');
  for (const term of ['codex_run', 'waitMs=0', 'sessionId', 'runId', 'targets', 'sessionIds', 'codex-run-wait',
    'per logical batch', 'waitMs: 0']) assert.ok(instructions.includes(term), term);
  for (const [name, field, hints] of [
    ['codex_run', 'sandbox', ['missing required fields: prompt', 'permission']],
    ...['jobId', 'sessionId'].map(k => ['codex_cancel', k, ['missing required fields: sessionIds', 'sessionIds: ["codex_..."]']]),
    ...['jobId', 'sessionId'].map(k => ['codex_wait', k, ['sessionIds: ["codex_..."]', 'targets: [{ sessionId, runId }]']]),
    ['codex_wait', 'runId', ['targets: [{ sessionId, runId }]']],
  ]) {
    const r = await a.call(name, { [field]: 'x' });
    assert.equal(r.code, 'tool-error');
    for (const term of ['allowed fields:', 'unknown fields: ' + field, 'for ' + field + ' use', ...hints]) {
      assert.ok(r.error.includes(term), r.error);
    }
  }
  for (const extra of [{ recent: 0 }, { sessionIds: [] }]) {
    assert.match((await a.call('codex_wait', { targets: [fixtureA], ...extra })).error, /mutually exclusive/);
  }
  for (const targets of [[], {}, [null], [fixtureA, { runId: fixtureA.runId, sessionId: fixtureA.sessionId }],
    [{ ...fixtureA, extra: true }], [{ sessionId: fixtureA.sessionId }], [{ ...fixtureA, runId: 'run_a' }],
    [{ ...fixtureA, sessionId: fixtureA.sessionId.toUpperCase() }]]) {
    assert.equal((await a.call('codex_wait', { targets })).code, 'tool-error');
  }
});

test('exact waits and a late watcher collect the archived turn while its resume runs', async () => {
  const first = await launch(a, {}, { waitMs: 10000 });
  assert.equal(first.status, 'completed');
  const next = await launch(b, { gate: 'exact-resume' }, { sessionId: first.sessionId });
  assert.equal(next.status, 'running');
  assert.ok(!('waitCommand' in next));
  try {
    const targets = [pair(first), pair(next)];
    const result = await b.call('codex_wait', { targets, waitMs: 0 });
    assert.deepEqual(result.items.map(pair), targets);
    assert.deepEqual(result.items.map(r => r.status), ['completed', 'running']);
    assert.equal(result.items[0].output, first.output);
    const cli = await runWatcher([pairArg(first)]);
    assert.deepEqual(cli.ready, [{ ...pair(first), status: 'completed', durationMs: first.durationMs }]);

    // Neither a foreign archive nor a record filed under the wrong run ID belongs to this pair.
    const wrongSession = { ...pair(first), sessionId: fixtureA.sessionId };
    const wrongRun = { ...pair(first), runId: fixtureB.runId };
    writeFileSync(join(data, 'outputs', wrongRun.runId + '.json'), JSON.stringify(first));
    for (const missing of [wrongSession, wrongRun]) {
      const r = await b.call('codex_wait', { targets: [pair(next), missing], mode: 'all', waitMs: 2000 });
      assert.equal(r.waitExpired, false);
      assert.equal(r.items[0].status, 'running');
      assert.deepEqual(r.items[1], { ...missing, status: 'not-found' });
      assert.equal(readRunReadOnly(data, missing.sessionId, missing.runId), null);
    }
  } finally {
    release('exact-resume');
    await finished(b, first.sessionId);
  }
});

function watcher(args, extraEnv = {}, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, join(selfDir, 'wait.mjs'), ...args],
    { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}
async function runWatcher(args, extraEnv, expected = 0, nodeArgs) {
  const { stdout, stderr, code } = await watcher(args, extraEnv, nodeArgs).done;
  assert.equal(code, expected, stderr || stdout);
  assert.equal(expected === 2 ? stdout : stderr, '');
  const line = (expected === 2 ? stderr : stdout).trimEnd();
  assert.ok(!line.includes('\n'));
  return JSON.parse(line);
}

function watcherDir() {
  const dir = mkdtempSync(join(tmp, 'watch-'));
  mkdirSync(join(dir, 'sessions'));
  return dir;
}
function publish(dir, target, status, extra = {}) {
  const file = join(dir, 'sessions', target.sessionId + '.json');
  const record = { ...target, status, durationMs: 42, updatedAt: Date.now() - 2000, ...extra };
  writeFileSync(file + '.tmp', JSON.stringify(record));
  renameSync(file + '.tmp', file);
}

test('watcher any reports single and simultaneous completions, all waits for remaining targets', async () => {
  const dir = watcherDir();
  const args = ['--data-dir', dir, '--timeout-sec', '4', pairArg(fixtureA), pairArg(fixtureB)];
  publish(dir, fixtureA, 'running');
  publish(dir, fixtureB, 'running');
  const any = runWatcher(['--mode', 'any', ...args]);
  const all = runWatcher(['--mode', 'all', ...args]);
  await delay(150);
  publish(dir, fixtureA, 'completed', { output: 'private output body' });
  const first = await any;
  assert.deepEqual(first.ready, [{ ...fixtureA, status: 'completed', durationMs: 42 }]);
  assert.equal(first.reason, 'ready');
  assert.equal(first.waitExpired, false);
  assert.equal(first.mode, 'any');
  assert.deepEqual(first.pending.map(pair), [fixtureB]);
  assert.ok(first.pending[0].sinceUpdateSec >= 2);
  publish(dir, fixtureB, 'failed', { error: 'x'.repeat(5000) });
  for (const result of [await all, await runWatcher(args)]) {
    assert.equal(result.reason, 'ready');
    assert.deepEqual(result.ready.map(pair), [fixtureA, fixtureB]);
    assert.deepEqual(result.pending, []);
    assert.equal(result.ready[1].error.length, 400);
  }
});

test('read-only watcher times out on an abandoned run without touching locks or recovering it', async () => {
  const dir = watcherDir();
  publish(dir, fixtureA, 'running');
  publish(dir, fixtureB, 'cancelling', { updatedAt: Date.now() + 30000 });
  const lock = join(dir, 'sessions', fixtureB.sessionId + '.lock');
  writeFileSync(lock, 'sentinel');
  const before = statSync(lock, { bigint: true });
  const tree = () => readdirSync(dir, { recursive: true }).sort();
  const entries = tree();
  const r = await runWatcher(['--data-dir', dir, '--timeout-ms', '100', pairArg(fixtureA), pairArg(fixtureB)]);
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'timeout');
  assert.equal(r.waitExpired, true);
  assert.match(r.next, /codex_wait with targets/);
  assert.deepEqual(r.ready, []);
  assert.deepEqual(r.pending.map(item => item.status), ['running', 'cancelling']);
  assert.equal(r.pending[1].sinceUpdateSec, 0);
  assert.deepEqual(tree(), entries);
  const after = statSync(lock, { bigint: true });
  for (const key of ['ino', 'size', 'mtimeNs', 'ctimeNs', 'atimeNs']) assert.equal(after[key], before[key]);
  assert.equal(readRunReadOnly(dir, fixtureA.sessionId, fixtureA.runId).status, 'running');
});

test('watcher exits 2 on invalid arguments and bad sessions directories, 3 on missing targets', async () => {
  const dir = watcherDir();
  const absent = join(dir, 'absent');
  for (const args of [[], ['--unknown'], ['--timeout-sec', '0'], ['--timeout-sec', '7201'], ['--timeout-sec', '1.5'],
    ['--mode', 'both'], ['--data-dir'], [pairArg(fixtureA) + ':extra'], ['../escape:' + fixtureA.runId]]) {
    assert.ok((await runWatcher(args, {}, 2)).error);
  }
  for (const path of [absent, join(dir, 'sessions')]) {
    assert.match((await runWatcher(['--data-dir', path, pairArg(fixtureA)], {}, 2)).error, /sessions/);
    assert.ok(!existsSync(join(path, 'sessions')));
  }
  assert.ok(!existsSync(absent));
  if (process.getuid() !== 0) {
    const sessions = join(dir, 'sessions');
    chmodSync(sessions, 0o000);
    try { assert.match((await runWatcher(['--data-dir', dir, pairArg(fixtureA)], {}, 2)).error, /EACCES/); }
    finally { chmodSync(sessions, 0o700); }
  }
  publish(dir, fixtureA, 'stale');
  const args = ['--data-dir', dir, pairArg(fixtureA), pairArg(fixtureB)];
  for (const mode of ['any', 'all']) {
    assert.deepEqual(await runWatcher(['--mode', mode, ...args], {}, 3),
      { ok: false, reason: 'not-found', missing: [fixtureB] });
  }
  assert.deepEqual(readdirSync(dir), ['sessions']);
  assert.deepEqual(readdirSync(join(dir, 'sessions')), [fixtureA.sessionId + '.json']);
});

test('watcher resolves flag, environment, explicit config and XDG in order', async () => {
  const dir = watcherDir(), absent = join(dir, 'absent');
  publish(dir, fixtureA, 'cancelled');
  const cfg = join(dir, 'watch-config.json');
  writeFileSync(cfg, JSON.stringify({ dataDir: dir }));
  const envCfg = { CODEX_MCP_DATA_DIR: '', CODEX_MCP_CONFIG: cfg, XDG_STATE_HOME: dir };
  const arg = pairArg(fixtureA);
  assert.equal((await runWatcher(['--data-dir', dir, arg], { ...envCfg, CODEX_MCP_DATA_DIR: absent })).reason, 'ready');
  assert.equal((await runWatcher([arg], { CODEX_MCP_DATA_DIR: dir, CODEX_MCP_CONFIG: absent })).reason, 'ready');
  assert.equal((await runWatcher([arg], envCfg)).reason, 'ready');
  const xdg = mkdtempSync(join(tmp, 'xdg-'));
  symlinkSync(dir, join(xdg, 'codex-run-mcp'));
  assert.equal((await runWatcher([arg], { ...envCfg, CODEX_MCP_CONFIG: absent, XDG_STATE_HOME: xdg })).reason, 'ready');
  const help = await watcher(['-h'], { CODEX_MCP_CONFIG: absent }).done;
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--timeout-sec/);
});

test('watcher polls through watch errors and handles SIGINT and SIGTERM', async () => {
  const dir = watcherDir();
  const preload = join(dir, 'watch.cjs'), marker = join(dir, 'watch-attempt');
  writeFileSync(preload, `
    const fs = require('node:fs');
    const watch = fs.watch;
    fs.watch = (...args) => {
      fs.writeFileSync(process.env.WATCH_MARKER, '');
      if (process.env.WATCH_FAILURE === 'open') throw new Error('watch unavailable');
      const handle = watch(...args);
      if (process.env.WATCH_FAILURE === 'event') setImmediate(() => handle.emit('error', new Error('watch failed')));
      return handle;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  for (const scenario of ['open', 'event', 'SIGINT', 'SIGTERM']) {
    publish(dir, fixtureA, 'running');
    const { child, done } = watcher(['--data-dir', dir, '--timeout-sec', '4', pairArg(fixtureA)],
      { WATCH_FAILURE: scenario, WATCH_MARKER: marker }, ['--require', preload]);
    await until(() => existsSync(marker), 'watch subscription');
    rmSync(marker);
    if (scenario.startsWith('SIG')) {
      child.kill(scenario);
      const { code, stdout } = await done;
      assert.equal(code, scenario === 'SIGINT' ? 130 : 143);
      assert.deepEqual(JSON.parse(stdout), { ok: false, reason: 'interrupted', signal: scenario });
    } else {
      // Allow the initial scan and asynchronous watcher error to finish before the only update.
      await delay(100);
      publish(dir, fixtureA, 'stale');
      const { code, stdout } = await done;
      assert.equal(code, 0);
      const result = JSON.parse(stdout);
      assert.equal(result.reason, 'ready');
      assert.equal(result.ready[0].status, 'stale');
      assert.ok(result.elapsedSec < 4, 'poll should discover the update before the deadline');
    }
  }
});
