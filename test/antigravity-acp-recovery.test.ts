import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runAntigravityAcp, type AntigravityAcpOptions } from '../src/services/antigravity-acp.js';
import { antigravityAcpStateDir } from '../src/services/antigravity-acp-state.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { spawnTsEvalWithRepoImports, tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function until(check: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for native persistence');
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
  }
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-new-recovery-')); roots.push(root);
  const executable = join(root, 'agy');
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  writeFileSync(executable, `#!/bin/sh\nexec ${[tsRunnerPrefix().command, resolve('test/fixtures/fake-antigravity-acp.mjs')].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  const log = join(root, 'calls.jsonl'); writeFileSync(log, '');
  const persisted = join(root, 'persisted');
  const sessions: string[] = [];
  const options: AntigravityAcpOptions = { executable, cwd: root, content: 'resume',
    env: { ...process.env, HOME: root, BOTMUX_SESSION_ID: 'recover-topic', AGY_TEST_LOG: log, AGY_TEST_MODE: 'new-before-response', AGY_TEST_PERSISTED_RECEIPT: persisted },
    onSession: id => sessions.push(id) };
  const store = antigravityAcpStateDir('recover-topic', root);
  const database = join(store, 'conversations', 'native-agy-test-session.db');
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) as Array<{ method: string; params: { sessionId?: string } }>;
  return { root, options, sessions, database, store, calls, persisted };
}

describe('Antigravity incomplete session/new recovery', () => {
  it('archives a creation interrupted before schema initialization, then creates and retains a usable conversation', async () => {
    const f = fixture(); const abort = new AbortController();
    const first = runAntigravityAcp({ ...f.options, env: { ...f.options.env, AGY_TEST_MODE: 'new-empty-before-response' } }, abort.signal).catch(error => error);
    try {
      await until(() => existsSync(f.persisted)); abort.abort(); expect(await first).toBeInstanceOf(Error);
      expect(f.sessions).toEqual([]);
      const retry = { ...f.options, env: { ...f.options.env, AGY_TEST_MODE: 'new-persist' } };
      expect(await runAntigravityAcp(retry, new AbortController().signal)).toBe('中文 complete answer');
      expect(await runAntigravityAcp(retry, new AbortController().signal)).toBe('中文 complete answer');
      const archives = readdirSync(f.store).filter(name => name.startsWith('.abandoned-new-'));
      expect(archives).toHaveLength(1);
      const archived = join(f.store, archives[0]!, 'conversations', 'native-agy-test-session.db');
      expect(existsSync(archived)).toBe(true);
      const db = openDatabaseSyncOrThrow(archived, { readOnly: true });
      try { expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]); }
      finally { db.close(); }
      expect(f.calls().filter(call => call.method === 'session/new')).toHaveLength(2);
      expect(f.calls().filter(call => call.method === 'session/load')).toHaveLength(1);
    } finally { abort.abort(); await first; }
  });

  it('retains native identity if the host callback fails after a successful session/new response', async () => {
    const f = fixture();
    const opts = { ...f.options, env: { ...f.options.env, AGY_TEST_MODE: 'new-persist' } };
    await expect(runAntigravityAcp({ ...opts, onSession() { throw new Error('host write failed'); } }, new AbortController().signal)).rejects.toThrow('host write failed');
    expect(await runAntigravityAcp(opts, new AbortController().signal)).toBe('中文 complete answer');
    expect(f.calls().filter(call => call.method === 'session/new')).toHaveLength(1);
    expect(f.sessions).toEqual(['native-agy-test-session']);
  });

  it('loads the same durable conversation after cancellation before the new-session response, including repeated retries without a host ID', async () => {
    const f = fixture(); const abort = new AbortController();
    const first = runAntigravityAcp(f.options, abort.signal).catch(error => error);
    try {
      await until(() => existsSync(f.persisted));
      abort.abort(); expect(await first).toBeInstanceOf(Error);
      expect(f.sessions).toEqual([]);
      for (let i = 0; i < 2; i++) {
        expect(await runAntigravityAcp(f.options, new AbortController().signal)).toBe('中文 complete answer');
      }
      expect(f.sessions).toEqual(['native-agy-test-session', 'native-agy-test-session']);
      expect(f.calls().filter(call => call.method === 'session/new')).toHaveLength(1);
      expect(f.calls().filter(call => call.method === 'session/load').map(call => call.params.sessionId))
        .toEqual(['native-agy-test-session', 'native-agy-test-session']);
      const db = openDatabaseSyncOrThrow(f.database, { readOnly: true });
      try { expect(db.prepare('SELECT text FROM steps').all()).toEqual([{ text: 'saved before response' }]); }
      finally { db.close(); }
    } finally { abort.abort(); await first; }
  });

  it('recovers the exact conversation after its runner dies before receiving the native ID', async () => {
    const f = fixture();
    const { env: _env, onSession: _callback, ...options } = f.options;
    const owner = spawnTsEvalWithRepoImports(`import { runAntigravityAcp } from './src/services/antigravity-acp.js';
await runAntigravityAcp({ ...${JSON.stringify(options)}, env: process.env, onSession() {} }, new AbortController().signal);`,
    { cwd: resolve('.'), env: f.options.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = ''; owner.stderr?.on('data', data => { error += data; });
    try {
      await until(() => existsSync(f.persisted));
      const closed = new Promise<void>(done => owner.once('close', () => done()));
      owner.kill('SIGKILL'); await closed;
      expect(await runAntigravityAcp(f.options, new AbortController().signal)).toBe('中文 complete answer');
      expect(f.sessions).toEqual(['native-agy-test-session']);
      expect(f.calls().filter(call => call.method === 'session/new')).toHaveLength(1);
      expect(error).toBe('');
    } finally { owner.kill('SIGKILL'); }
  });

  it.each(['ambiguous', 'corrupt'])('keeps an interrupted store fail-closed when recovery is %s', async mode => {
    const f = fixture(); const abort = new AbortController();
    const first = runAntigravityAcp(f.options, abort.signal).catch(error => error);
    try {
      await until(() => existsSync(f.persisted)); abort.abort(); await first;
      if (mode === 'ambiguous') {
        const db = openDatabaseSyncOrThrow(join(f.store, 'conversations', 'other.db')); db.exec('CREATE TABLE steps (text TEXT)'); db.close();
      } else { rmSync(f.database); writeFileSync(f.database, 'corrupt'); }
      const count = f.calls().length;
      await expect(runAntigravityAcp(f.options, new AbortController().signal)).rejects.toThrow();
      expect(f.sessions).toEqual([]); expect(f.calls()).toHaveLength(count);
    } finally { abort.abort(); await first; }
  });

  it('does not infer ownership from a unique database without a pending creation receipt', async () => {
    const f = fixture(); mkdirSync(join(f.store, 'conversations'), { recursive: true });
    const db = openDatabaseSyncOrThrow(f.database); db.exec('CREATE TABLE steps (text TEXT)'); db.close();
    await expect(runAntigravityAcp(f.options, new AbortController().signal)).rejects.toThrow();
    expect(f.calls()).toEqual([]);
  });
});
