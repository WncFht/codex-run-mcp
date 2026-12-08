import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const defaultDataDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'codex-run-mcp');
export const sessionIdPattern = /^codex_[0-9a-f]{16}$/;
export const runIdPattern = /^run_[0-9a-f]{16}$/;

export function readJsonIfExists(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}

export function assertReadableSessionsDir(dataDir) {
  const dir = join(dataDir, 'sessions');
  if (!statSync(dir).isDirectory()) throw new Error(dir + ' must be a directory');
  accessSync(dir, constants.R_OK | constants.X_OK);
  return dir;
}

export function readRunReadOnly(dataDir, sessionId, runId) {
  const dir = assertReadableSessionsDir(dataDir);
  if (!sessionIdPattern.test(sessionId) || !runIdPattern.test(runId)) throw new Error('Invalid sessionId or runId');
  const current = readJsonIfExists(join(dir, sessionId + '.json'));
  if (current?.runId === runId) return current;
  const archived = readJsonIfExists(join(dataDir, 'outputs', runId + '.json'));
  return archived?.sessionId === sessionId && archived.runId === runId ? archived : null;
}

export const sinceUpdateSec = updatedAt => Math.max(0, Math.floor((Date.now() - updatedAt) / 1000));
