import './helpers/require-fenced-data-dir.js';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
const APP = 'native_birth_restart';
const roots: string[] = []; const children = new Set<ChildProcess>();
const childExits = new Map<ChildProcess, Promise<unknown>>();
function root() { const d = mkdtempSync(join(tmpdir(), 'native-birth-restart-')); roots.push(d); return d; }
function launch(phase: string, data: string) {
  const child = spawnTsScript(join(process.cwd(), 'test/helpers/execution-capacity-native-birth-child.ts'), [phase, data], {
    cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child); let stdout = ''; let stderr = '';
  child.stdout!.on('data', b => { stdout += b; }); child.stderr!.on('data', b => { stderr += b; });
  const exited = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject); child.once('exit', (code, signal) => { children.delete(child); resolve({ code, signal, stdout, stderr }); });
  });
  childExits.set(child, exited);
  return { child, exited };
}
function sql(data: string) {
  const db = openDatabaseSyncOrThrow(join(data, 'session-stores', APP, 'sessions.db'), { readOnly: true });
  try {
    return { birth: db.prepare('SELECT * FROM execution_creator_births ORDER BY birth_id').all(),
      authorization: db.prepare('SELECT * FROM execution_birth_authorizations ORDER BY nonce').all() };
  } finally { db.close(); }
}
async function crashAfterCommit(data: string) {
  const p = launch('crash', data);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { p.child.kill('SIGKILL'); reject(new Error('commit-before-materialization cut not reached')); }, 10_000);
    p.child.once('message', message => { clearTimeout(timer); expect(message).toEqual({ phase: 'committed-before-materialization', runId: 'native-restart' }); resolve(); });
    p.exited.then(result => { clearTimeout(timer); if (result.code !== null) reject(new Error(`child exited before cut: ${result.stdout} ${result.stderr}`)); });
  });
  const before = sql(data); expect(before.birth).toHaveLength(1); expect(before.authorization).toHaveLength(1);
  expect(existsSync(join(data, 'runs/native-restart/run.json'))).toBe(false);
  // Only the explicit owned issuer child is crashed; no name matching or production process is touched.
  p.child.kill('SIGKILL'); const exit = await p.exited; expect(exit.signal).toBe('SIGKILL');
  return before;
}
function parsed(stdout: string) { return JSON.parse(stdout.trim().split('\n').at(-1)!); }
afterEach(async () => {
  for (const child of children) child.kill('SIGKILL');
  await Promise.all([...childExits.values()]); childExits.clear();
  children.clear(); for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});
it('revalidates a native saved action in a fresh process after SQL commit before materialization and reuses the original authorization', async () => {
  const data = root(); const before = await crashAfterCommit(data);
  const result = await launch('resume', data).exited;
  expect(result.code, `${result.stdout} ${result.stderr}`).toBe(0);
  const out = parsed(result.stdout); expect(out.ok).toBe(true); expect(out.birth).toMatchObject({ kind: 'person', stableId: 'ou_current_person' });
  expect(out.record.creatorBirth).toEqual(out.birth); expect(out.record.initiator).toBe(JSON.stringify([APP, 'person', 'ou_current_person']));
  expect(sql(data)).toEqual(before); expect(existsSync(join(data, 'runs/native-restart/run.json'))).toBe(true);
}, 25_000);
it('does not correlate a different fresh-process binding to the prior consumed native action', async () => {
  const data = root(); const before = await crashAfterCommit(data); const result = await launch('deny-root', data).exited;
  expect(result.code).toBe(2); expect(parsed(result.stdout).ok).toBe(false); expect(sql(data)).toEqual(before);
  expect(existsSync(join(data, 'runs/native-restart/run.json'))).toBe(false);
}, 25_000);
it('materializes a current native saved action without a crash and allocates only its authenticated person bucket', async () => {
  const data = root(); const result = await launch('nocut', data).exited;
  expect(result.code, `${result.stdout} ${result.stderr}`).toBe(0); const out = parsed(result.stdout);
  expect(out.ok).toBe(true); expect(out.record.creatorBirth).toMatchObject({ kind: 'person', stableId: 'ou_current_person' });
  const rows = sql(data); expect(rows.birth).toHaveLength(1); expect(rows.authorization).toHaveLength(1);
}, 25_000);
