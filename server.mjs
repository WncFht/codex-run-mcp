#!/usr/bin/env node
import { fstatSync, realpathSync, statSync } from 'node:fs';
import { Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import * as store from './store.mjs';
import { runIdPattern, sessionIdPattern, sinceUpdateSec } from './run-reader.mjs';
import { execute } from './runner.mjs';

const { config: c } = store;
const sid = { type: 'string', pattern: sessionIdPattern.source };
const ids = { type: 'array', items: sid, uniqueItems: true };
const integer = (minimum, maximum, value) => ({ type: 'integer', minimum, maximum, default: value });
const choice = (values, value) => values.length
  ? { type: 'string', enum: values, ...(value ? { default: value } : {}) }
  : { type: 'string', minLength: 1, maxLength: 120, ...(value ? { default: value } : {}) };
function tool(name, description, properties, required = [], constraints = {}) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false, ...constraints } };
}
const cwdDescription = store.allowedRoots.length
  ? `Absolute existing directory within configured allowedRoots (${store.allowedRoots.join(', ')}). Required on fresh runs.`
  : 'Absolute existing workspace directory. Required on fresh runs.';
const tools = [
  tool('codex_run', 'Start a local Codex turn. By default waitMs=0 returns immediately with sessionId, runId, resolved settings and slot usage. Launch parallel workers or do other work while Codex runs in the background. When ready to wait, either run one background `codex-run-wait --mode any <sessionId>:<runId> [...]` per batch (in hosts with background shell wakeup) and collect via codex_wait({ targets, waitMs: 0 }), or call codex_wait({ targets }). Resume a finished, resumable session with its sessionId and a new prompt. Omitted settings inherit on resume. session-busy identifies the active run. On capacity-full, wait for a slot and retry.', {
    prompt: { type: 'string', minLength: 1, description: 'Complete task for this turn, sent verbatim on stdin.' },
    cwd: { type: 'string', description: cwdDescription },
    model: choice(c.models, c.defaultModel), reasoningEffort: choice(c.efforts, c.defaultEffort),
    permission: { ...choice(c.permissions, c.defaultPermission), description: `Maximum allowed: ${c.permissionCeiling}. Inherited permissions are clamped to this ceiling.` },
    sessionId: { ...sid, description: 'Stable session to resume. Set model to switch models on this turn.' },
    label: { type: 'string', maxLength: 80 }, waitMs: integer(0, c.maxWaitMs, 0),
    timeoutMs: { ...integer(1, c.maxTimeoutMs, c.timeoutMs), description: 'Wall-clock limit for this worker in milliseconds.' },
  }, ['prompt']),
  tool('codex_wait', `Snapshot target turns and collect their status in items alongside current slots. Use targets for exact (sessionId, runId) pairs across resumes. An unknown pair returns immediately with a not-found item in either mode. Omit targets and sessionIds for all active turns (optionally add recent to include recently finished sessions). any returns on the first terminal item, all waits for every item. Set waitMs=0 to poll. waitExpired means the waiting deadline elapsed; workers continue. Terminal output shares a ${c.maxBatchInlineChars}-character batch budget (up to ${c.maxInlineOutputChars} each). Read outputPath for the complete answer when truncated.`, {
    targets: { type: 'array', minItems: 1, uniqueItems: true, items: {
      type: 'object', properties: { sessionId: sid, runId: { type: 'string', pattern: runIdPattern.source } },
      required: ['sessionId', 'runId'], additionalProperties: false,
    } },
    sessionIds: ids, mode: choice(['any', 'all'], 'any'), waitMs: integer(0, c.maxWaitMs, c.defaultWaitMs),
    includeOutput: { type: 'boolean', default: true },
    recent: { ...integer(0, 20, 0), description: 'When sessionIds is omitted, also include up to N most recently finished sessions.' },
  }, [], { not: { anyOf: [{ required: ['targets', 'sessionIds'] }, { required: ['targets', 'recent'] }] } }),
  tool('codex_cancel', `Cancel the current runs of the specified sessions. After up to ${c.cancelWaitMs} ms, items report cancelled (finalized), cancelling (still stopping), already-terminal or not-found. Poll codex_wait to confirm pending cancellations.`, {
    sessionIds: { ...ids, minItems: 1 },
  }, ['sessionIds']),
];

const sessionIdsHint = 'sessionIds: ["codex_..."]';
const targetsHint = 'targets: [{ sessionId, runId }]';
const waitHint = sessionIdsHint + ' or ' + targetsHint;
const aliasHints = {
  codex_run: { sandbox: 'permission' },
  codex_wait: { jobId: waitHint, sessionId: waitHint, runId: targetsHint },
  codex_cancel: { jobId: sessionIdsHint, sessionId: sessionIdsHint },
};

function validate(value, schema, key) {
  const fail = msg => { throw new Error(`${key}: ${msg}`); };
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('expected object');
      const missing = schema.required.filter(prop => !Object.hasOwn(value, prop));
      const unknown = Object.keys(value).filter(prop => !Object.hasOwn(schema.properties, prop));
      if (missing.length || unknown.length) {
        const messages = [];
        if (missing.length) messages.push('missing required fields: ' + missing.join(', '));
        if (unknown.length) messages.push('unknown fields: ' + unknown.join(', '));
        messages.push('allowed fields: ' + Object.keys(schema.properties).join(', '));
        const hints = aliasHints[key] ?? {};
        for (const prop of unknown) {
          if (Object.hasOwn(hints, prop)) messages.push('for ' + prop + ' use ' + hints[prop]);
        }
        fail(messages.join('. '));
      }
      for (const { required } of schema.not?.anyOf ?? []) {
        if (required.every(prop => Object.hasOwn(value, prop))) fail(required.join(' and ') + ' are mutually exclusive');
      }
      for (const [prop, v] of Object.entries(value)) validate(v, schema.properties[prop], prop);
      break;
    }
    case 'array': {
      if (!Array.isArray(value)) fail('expected array');
      if (value.length < (schema.minItems || 0)) fail('expected at least ' + schema.minItems + ' item(s)');
      for (const v of value) validate(v, schema.items, key);
      if (schema.uniqueItems) {
        const values = key === 'targets' ? value.map(t => t.sessionId + ':' + t.runId) : value;
        if (new Set(values).size !== values.length) fail('duplicate item');
      }
      break;
    }
    case 'integer':
      if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum) {
        fail(`expected integer in [${schema.minimum}, ${schema.maximum}]`);
      }
      break;
    case 'string':
      if (typeof value !== 'string' || value.length < (schema.minLength || 0) ||
          value.length > (schema.maxLength ?? Infinity)) fail('invalid string');
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail('invalid ID');
      if (schema.enum && !schema.enum.includes(value)) fail('expected one of ' + schema.enum.join(', '));
      break;
    case 'boolean':
      if (typeof value !== 'boolean') fail('expected boolean');
  }
}

const workers = new Map();
const listeners = new Set();
let closing = false;
function wake() { for (const listener of listeners) listener(); }
function tick(ms, signal) {
  return new Promise(resolve => {
    function done() {
      clearTimeout(timer);
      listeners.delete(done);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, Math.min(ms, 250));
    listeners.add(done);
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}
const errorResult = (code, error, details) => ({ ok: false, code, error, ...details });
function settings(a, previous) {
  const path = a.cwd ?? previous?.cwd;
  if (!path || !isAbsolute(path)) throw new Error('An absolute cwd is required on a fresh run.');
  const cwd = realpathSync(path);
  if (!statSync(cwd).isDirectory() || !store.isAllowedCwd(cwd)) {
    const scope = store.allowedRoots.length ? ' within ' + store.allowedRoots.join(', ') : '';
    throw new Error('cwd must be an existing directory' + scope);
  }
  const ceiling = c.permissions.indexOf(c.permissionCeiling);
  if (a.permission && c.permissions.indexOf(a.permission) > ceiling) throw new Error('Permission exceeds permissionCeiling');
  const inherited = a.permission ?? previous?.permission ?? c.defaultPermission;
  const permission = c.permissions[Math.min(c.permissions.indexOf(inherited), ceiling)];
  const model = a.model ?? previous?.model ?? c.defaultModel ?? '';
  const reasoningEffort = a.reasoningEffort ?? previous?.reasoningEffort ?? c.defaultEffort ?? '';
  if (!permission || (c.models.length && !c.models.includes(model)) || (c.efforts.length && reasoningEffort && !c.efforts.includes(reasoningEffort))) {
    throw new Error('Resolved settings are unavailable in config.json. Supply current values.');
  }
  return { model, reasoningEffort, permission, cwd };
}

// Water-filling fair budget: short outputs take what they need; remaining chars split evenly across long ones.
function allocateBudgets(states, includeOutput) {
  const budgets = new Map();
  if (!includeOutput) return budgets;
  const finished = states.filter(s => s.finishedAt);
  const sorted = [...finished].sort((a, b) => (a.totalChars || 0) - (b.totalChars || 0));
  let remaining = c.maxBatchInlineChars;
  for (let i = 0; i < sorted.length; i++) {
    const left = sorted.length - i;
    const share = Math.min(c.maxInlineOutputChars, Math.floor(remaining / left));
    const take = Math.min(sorted[i].totalChars || 0, share);
    budgets.set(sorted[i].runId, share);
    remaining -= take;
  }
  return budgets;
}

function projectItem(s, includeOutput, budget) {
  if (s.status === 'not-found') return s;
  const out = {
    sessionId: s.sessionId,
    runId: s.runId,
    status: s.status,
    ...(s.codexThreadId ? { codexThreadId: s.codexThreadId } : {}),
    ...(s.label ? { label: s.label } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
    permission: s.permission,
    cwd: s.cwd,
    phase: s.phase,
    step: s.step,
    toolCalls: s.toolCalls,
    turnCount: s.turnCount,
    resumable: s.resumable,
    ...(['running', 'cancelling'].includes(s.status) ? { sinceUpdateSec: sinceUpdateSec(s.updatedAt) } : {}),
    durationMs: s.status === 'running' ? Math.max(0, Date.now() - s.startedAt) : s.durationMs,
    ...(s.finishedAt ? { finishedAt: s.finishedAt, outputPath: s.outputPath, totalChars: s.totalChars } : {}),
    ...(s.preview && (s.status === 'running' || !includeOutput) ? { preview: s.preview } : {}),
    ...(s.patchedFiles?.length ? { patchedFiles: s.patchedFiles } : {}),
    ...(s.patchedFilesTruncated ? { patchedFilesTruncated: true } : {}),
    ...(s.compactedCount > 0 ? { compactedCount: s.compactedCount } : {}),
    ...(s.usage && Object.keys(s.usage).length ? { usage: s.usage } : {}),
    ...(s.oversizedLines > 0 ? { oversizedLines: s.oversizedLines } : {}),
    ...(s.warnings?.length ? { warnings: s.warnings } : {}),
    ...(s.timeoutKind ? { timeoutKind: s.timeoutKind } : {}),
    ...(s.error ? { error: s.error } : {}),
  };
  if (includeOutput && s.finishedAt) {
    Object.assign(out, store.inline(s, budget ?? c.maxInlineOutputChars));
  }
  return out;
}

async function run(a, signal) {
  const sessionId = a.sessionId ?? store.id('codex');
  let unlock, releaseSlot, transferred = false;
  try {
    let prev;
    if (a.sessionId) {
      if (!store.session(sessionId)) return errorResult('not-found', 'Unknown session.', { sessionId });
      unlock = store.sessionLock(sessionId);
      // Another admission can hold the lock briefly before publishing the new runId.
      while (!unlock) {
        const active = store.session(sessionId);
        if (active?.status === 'running') {
          return errorResult('session-busy', 'Session is already running.', { sessionId, activeRunId: active.runId });
        }
        if (closing) throw new Error('Server shutting down');
        await delay(10);
        unlock = store.sessionLock(sessionId);
      }
      prev = await store.recover(store.session(sessionId));
      if (!prev.resumable) return errorResult('not-resumable', 'No Codex thread ID was recorded.', { sessionId });
    }
    const resolved = settings(a, prev);
    if (closing) throw new Error('Server shutting down');
    releaseSlot = store.slotLock();
    if (!releaseSlot) {
      const running = store.runningSessions().map(({ sessionId, runId, label, model }) => ({
        sessionId, runId, ...(label ? { label } : {}), ...(model ? { model } : {}),
      }));
      return errorResult('capacity-full', 'All worker slots are occupied.', { slots: { active: c.maxConcurrent, limit: c.maxConcurrent }, running });
    }
    unlock ??= store.sessionLock(sessionId);
    if (!unlock) throw new Error('Fresh session ID collision. Please retry.');
    const runId = store.id('run'), now = Date.now();
    const state = { sessionId, runId, codexThreadId: prev?.codexThreadId || '', label: a.label ?? prev?.label ?? '',
      ...resolved, status: 'running', timeoutKind: '', phase: 'starting', step: 0, toolCalls: 0, patchedFiles: [], patchedFilesTruncated: false,
      compactedCount: 0, usage: {}, oversizedLines: 0, warnings: [], outputPath: store.outputFile(runId),
      preview: '', totalChars: 0, resumable: Boolean(prev?.codexThreadId), error: '', pid: null,
      startedAt: now, updatedAt: now, finishedAt: null, durationMs: 0, turnCount: (prev?.turnCount || 0) + 1 };
    if (prev) store.remember(prev); // Waiters may still be collecting the previous run.
    store.save(state);
    const controller = new AbortController();
    workers.set(runId, controller);
    transferred = true;
    void (async () => {
      let result;
      try {
        result = await execute(state, a.prompt, a.timeoutMs ?? c.timeoutMs, controller.signal, () => {
          state.updatedAt = Date.now();
          state.durationMs = state.updatedAt - now;
          store.save(state);
        });
      } catch (err) { result = { status: 'failed', error: err.message }; }
      let retryMs = 250;
      for (;;) {
        try {
          await store.finish(state, result.status, result.error, result.lastText);
          break;
        } catch (err) {
          console.error('Retrying terminal commit', runId, err.message);
          await delay(retryMs);
          retryMs = Math.min(retryMs * 2, 5000);
        }
      }
      releaseSlot();
      unlock();
      workers.delete(runId);
      wake();
    })();
    if (a.waitMs) {
      const response = await collect([state], 'all', a.waitMs, true, 0, signal);
      if (!response.waitExpired) return { ok: true, slots: response.slots, ...response.items[0] };
    }
    return {
      ok: true,
      status: 'running',
      sessionId,
      runId,
      resolved: {
        ...resolved,
        ...(c.modelContextWindow ? { modelContextWindow: c.modelContextWindow } : {}),
        ...(c.autoCompactTokenLimit ? { autoCompactTokenLimit: c.autoCompactTokenLimit } : {}),
      },
      slots: store.slotSummary(),
      next: 'Continue other work or launch more tasks. When waiting for completion, run one background watcher per batch: `codex-run-wait --mode any <sessionId>:<runId> [...]` (if background shell wakeup is available) then collect via codex_wait({ targets, waitMs: 0 }); otherwise call codex_wait({ targets }).',
    };
  } finally {
    if (!transferred) { releaseSlot?.(); unlock?.(); }
  }
}

const missing = sessionId => ({ sessionId, status: 'not-found' });
function snapshot(explicit) {
  const states = (explicit ?? store.sessionIds()).map(id => store.session(id) || missing(id));
  return explicit ? states : states.filter(s => s.status === 'running');
}
async function inspect(target) {
  if (!target.runId) return target;
  const { sessionId, runId } = target;
  const state = await store.current(sessionId, runId);
  if (state?.sessionId === sessionId && state.runId === runId) return state;
  return { sessionId, runId, status: 'not-found' };
}
async function collect(targets, mode, waitMs, includeOutput, recent, signal) {
  const deadline = performance.now() + waitMs;
  let states, ready;
  for (;;) {
    signal?.throwIfAborted();
    states = await Promise.all(targets.map(inspect));
    // Missing exact pairs stop either mode immediately. Legacy session-only misses keep their readiness semantics.
    const missingPair = states.some(s => s.runId && s.status === 'not-found');
    const terminal = s => s.status !== 'running' && s.status !== 'cancelling' && !(s.runId && s.status === 'not-found');
    ready = missingPair || !states.length || (mode === 'all' ? states.every(terminal) : states.some(terminal));
    const remaining = deadline - performance.now();
    if (ready || remaining <= 0) break;
    await tick(remaining, signal);
  }
  if (recent > 0) {
    const seen = new Set(states.map(s => s.sessionId));
    for (const r of store.recentSessions(recent)) {
      if (!seen.has(r.sessionId)) states.push(r);
    }
  }
  const budgets = allocateBudgets(states, includeOutput);
  const items = states.map(s => projectItem(s, includeOutput, budgets.get(s.runId)));
  return { ok: true, waitExpired: !ready, slots: store.slotSummary(), items };
}

async function cancel(a) {
  const targets = snapshot(a.sessionIds);
  for (const s of targets.filter(s => s.status === 'running')) {
    store.requestAbort(s.runId);
    workers.get(s.runId)?.abort();
  }
  const deadline = performance.now() + c.cancelWaitMs;
  const items = await Promise.all(targets.map(async target => {
    const { sessionId, runId } = target;
    const result = status => ({ sessionId, runId, status });
    if (!runId) return result('not-found');
    if (target.status !== 'running') return result('already-terminal');
    for (;;) {
      const s = await inspect(target);
      if (s.status !== 'running') {
        // Seeing the commit alone is insufficient: the owner might still hold both locks.
        if (store.session(sessionId)?.runId !== runId) return result(s.status === 'cancelled' ? 'cancelled' : 'already-terminal');
        const unlock = store.sessionLock(sessionId);
        if (unlock) { unlock(); return result(s.status === 'cancelled' ? 'cancelled' : 'already-terminal'); }
      }
      const left = deadline - performance.now();
      if (left <= 0) return { ...result('cancelling'), sinceUpdateSec: sinceUpdateSec(s.updatedAt) };
      await tick(left);
    }
  }));
  return { ok: true, slots: store.slotSummary(), items };
}

store.initializeStore();
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const requests = new Map();
// Restricted getsockname can make Node 25 expose a dummy stream for a socketpair.
// Use the same libuv pipe handle as Node stdio, including interruptible reads on shutdown.
function stdio(fd, stream) {
  if (stream instanceof Socket || !fstatSync(fd).isSocket()) return stream;
  try {
    const { Pipe, constants } = process.binding('pipe_wrap');
    const handle = new Pipe(constants.SOCKET);
    if (handle.open(fd) !== 0) return stream;
    return new Socket({ handle, readable: fd === 0, writable: fd === 1 });
  } catch {
    return stream;
  }
}
const input = stdio(0, process.stdin);
const output = stdio(1, process.stdout);
const lines = createInterface({ input, crlfDelay: Infinity });
let writes = Promise.resolve();
function send(frame) {
  writes = writes.then(() => new Promise(resolve => {
    if (output.destroyed) return resolve();
    output.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n', resolve);
  }));
  return writes;
}
async function dispatch(message, signal) {
  const { method, params = {} } = message;
  if (method === 'initialize') return { protocolVersion: versions.includes(params.protocolVersion)
    ? params.protocolVersion : '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'codex-run-mcp', version: '1.0.0' },
    instructions: 'Launch parallel tasks with codex_run (default waitMs=0) and retain each (sessionId, runId) pair. '
      + 'In hosts with background shell wakeup, prefer one background command per logical batch instead of timer polling: '
      + '`codex-run-wait --mode any <sessionId>:<runId> [...]` (use --mode all to wait for all), then collect output with codex_wait({ targets: [{ sessionId, runId }], waitMs: 0 }). '
      + 'In MCP-only hosts, use codex_wait({ targets: [{ sessionId, runId }], waitMs: ... }) to collect exact turns across resumes; '
      + 'use sessionIds for current turns or omit arguments for an active overview.' };
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools };
  if (method !== 'tools/call') throw Object.assign(new Error('Method not found'), { code: -32601 });
  const spec = tools.find(t => t.name === params.name);
  if (!spec) throw Object.assign(new Error('Unknown tool'), { code: -32602 });
  let payload;
  try {
    const a = params.arguments === undefined ? {} : params.arguments;
    validate(a, spec.inputSchema, spec.name);
    if (spec.name === 'codex_run') payload = await run(a, signal);
    if (spec.name === 'codex_cancel') payload = await cancel(a);
    if (spec.name === 'codex_wait') payload = await collect(a.targets ?? snapshot(a.sessionIds), a.mode ?? 'any',
      a.waitMs ?? c.defaultWaitMs, a.includeOutput ?? true, a.sessionIds ? 0 : (a.recent ?? 0), signal);
  } catch (err) {
    if (signal.aborted) throw Object.assign(new Error('Request cancelled'), { code: -32800 });
    payload = errorResult('tool-error', err.message);
  }
  return { isError: !payload.ok, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

lines.on('line', async line => {
  let message;
  try { message = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (closing) return;
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return send({ id: null, error: { code: -32600, message: 'Invalid request' } });
  }
  const { id, method } = message;
  if (id === undefined) {
    if (method === 'notifications/cancelled') requests.get(message.params?.requestId)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(id, controller);
  try { await send({ id, result: await dispatch(message, controller.signal) }); }
  catch (err) { await send({ id, error: { code: err.code || -32603, message: err.message } }); }
  finally { requests.delete(id); }
});
function shutdown() {
  if (closing) return;
  closing = true;
  lines.close();
  input.destroy();
  for (const request of requests.values()) request.abort();
  for (const worker of workers.values()) worker.abort();
  wake();
}
lines.on('close', shutdown);
output.on('error', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
