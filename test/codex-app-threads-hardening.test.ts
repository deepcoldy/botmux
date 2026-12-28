import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CodexAppServerProbe,
  CodexAppServerRequestError,
  generateCodexAppThreadTitle,
  isolatedCodexTitleEnv,
  listCodexAppThreads,
  readCodexAppThreadMetadata,
  readPrivateGuidanceMessages,
  setCodexAppThreadArchived,
  setCodexAppThreadName,
} from '../src/services/codex-app-threads.js';
import { waitForPidFile } from './helpers/pid-file.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 构造一个可执行的轻量级 Node 假 Codex app-server 脚本，用于纯行为验证。 */
function writeMockAppServer(dir: string, body: string): string {
  const scriptPath = join(dir, 'mock-codex-app-server.cjs');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (process.env.MOCK_SPAWN_LOG) {
  fs.appendFileSync(process.env.MOCK_SPAWN_LOG, JSON.stringify({ pid: process.pid, args, envKeys: Object.keys(process.env), pathSet: Boolean(process.env.PATH), codexHome: process.env.CODEX_HOME }) + '\\n');
}
if (process.env.MOCK_PID_PATH) {
  fs.writeFileSync(process.env.MOCK_PID_PATH, process.pid + '\\n');
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const log = (entry) => {
  if (process.env.MOCK_LOG_PATH) fs.appendFileSync(process.env.MOCK_LOG_PATH, JSON.stringify(entry) + '\\n');
};
const rl = readline.createInterface({ input: process.stdin });
${body}
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise(resolve => setTimeout(resolve, 20));
    } catch {
      return;
    }
  }
  throw new Error(`process ${pid} was not reaped within ${timeoutMs}ms`);
}

describe('isolatedCodexTitleEnv auth.json isolation', () => {
  it('copies a regular auth.json with 0600 permissions and strips gateway vars', () => {
    const dir = makeTempDir('botmux-auth-ok-');
    const sourceHome = join(dir, 'source');
    const scratch = join(dir, 'scratch');
    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(sourceHome, 'auth.json'), '{"token":"ok"}', { mode: 0o644 });

    const res = isolatedCodexTitleEnv(
      {
        PATH: process.env.PATH,
        CODEX_HOME: sourceHome,
        BOTMUX_MCP_GATEWAY_REQUIRED: '1',
        BOTMUX_MCP_GATEWAY_SOCKET: '/tmp/gw.sock',
      },
      scratch,
    );

    expect('env' in res).toBe(true);
    if (!('env' in res)) return;
    const copiedAuth = join(res.env.CODEX_HOME!, 'auth.json');
    expect(readFileSync(copiedAuth, 'utf8')).toBe('{"token":"ok"}');
    expect(statSync(copiedAuth).mode & 0o777).toBe(0o600);
    expect(res.env.BOTMUX_MCP_GATEWAY_REQUIRED).toBeUndefined();
    expect(res.env.BOTMUX_MCP_GATEWAY_SOCKET).toBeUndefined();
  });

  it('allows env-only authentication when source auth.json is absent', () => {
    const dir = makeTempDir('botmux-auth-missing-');
    const sourceHome = join(dir, 'source');
    const scratch = join(dir, 'scratch');
    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(scratch, { recursive: true });

    const res = isolatedCodexTitleEnv({ PATH: process.env.PATH, CODEX_HOME: sourceHome }, scratch);
    expect('env' in res).toBe(true);
    if (!('env' in res)) return;
    expect(existsSync(join(res.env.CODEX_HOME!, 'auth.json'))).toBe(false);
  });

  it('fails closed on symlinked, dangling-symlink, hard-linked, directory, and oversized auth.json', () => {
    const dir = makeTempDir('botmux-auth-unsafe-');
    const secret = join(dir, 'host-secret.txt');
    writeFileSync(secret, 'TOP_SECRET_DATA');

    // 1) symlink pointing to external file
    {
      const src = join(dir, 'src-symlink');
      const scratch = join(dir, 'scratch-symlink');
      mkdirSync(src, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      symlinkSync(secret, join(src, 'auth.json'));
      const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
      expect(res).toEqual({ failed: 'config_unsafe_file' });
      expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
    }

    // 2) dangling symlink
    {
      const src = join(dir, 'src-dangling');
      const scratch = join(dir, 'scratch-dangling');
      mkdirSync(src, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      symlinkSync(join(dir, 'nonexistent-secret'), join(src, 'auth.json'));
      const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
      expect(res).toEqual({ failed: 'config_unsafe_file' });
      expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
    }

    // 3) hard link (nlink > 1)
    {
      const src = join(dir, 'src-hardlink');
      const scratch = join(dir, 'scratch-hardlink');
      mkdirSync(src, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      linkSync(secret, join(src, 'auth.json'));
      const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
      expect(res).toEqual({ failed: 'config_unsafe_file' });
      expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
    }

    // 4) directory masquerading as auth.json
    {
      const src = join(dir, 'src-dir');
      const scratch = join(dir, 'scratch-dir');
      mkdirSync(join(src, 'auth.json'), { recursive: true });
      mkdirSync(scratch, { recursive: true });
      const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
      expect(res).toEqual({ failed: 'config_unsafe_file' });
      expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
    }

    // 5) oversized (> 256 KiB)
    {
      const src = join(dir, 'src-oversized');
      const scratch = join(dir, 'scratch-oversized');
      mkdirSync(src, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(src, 'auth.json'), 'x'.repeat(256 * 1024 + 1));
      const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
      expect(res).toEqual({ failed: 'config_too_large' });
      expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
    }

    // 6) pre-existing target auth.json symlink in scratch dir is refused by wx flag
    {
      const src = join(dir, 'src-wx');
      const scratch = join(dir, 'scratch-wx');
      const decoy = join(dir, 'decoy.txt');
      writeFileSync(decoy, 'KEEP_ME');
      mkdirSync(src, { recursive: true });
      mkdirSync(join(scratch, 'codex-home'), { recursive: true });
      writeFileSync(join(src, 'auth.json'), '{"new":true}');
      symlinkSync(decoy, join(scratch, 'codex-home', 'auth.json'));
      const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
      expect(res).toEqual({ failed: 'config_write_failed' });
      expect(readFileSync(decoy, 'utf8')).toBe('KEEP_ME');
    }
  });

  it('rejects a FIFO named pipe as auth.json without blocking the event loop', () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('botmux-auth-fifo-');
    const src = join(dir, 'src');
    const scratch = join(dir, 'scratch');
    mkdirSync(src, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    execFileSync('mkfifo', [join(src, 'auth.json')]);

    const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);
    expect(res).toEqual({ failed: 'config_unsafe_file' });
    expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
  });

  it('does not spawn Codex when generateCodexAppThreadTitle sees a symlinked auth.json', async () => {
    const dir = makeTempDir('botmux-title-auth-symlink-');
    const src = join(dir, 'src');
    const secret = join(dir, 'secret.json');
    const spawnLog = join(dir, 'spawn.jsonl');
    mkdirSync(src, { recursive: true });
    writeFileSync(secret, '{}');
    symlinkSync(secret, join(src, 'auth.json'));
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const title = await generateCodexAppThreadTitle({
      sourceText: '排查权限绕过',
      codexBin: bin,
      env: { ...process.env, CODEX_HOME: src, MOCK_SPAWN_LOG: spawnLog },
      timeoutMs: 3000,
    });
    expect(title).toBeUndefined();
    expect(existsSync(spawnLog)).toBe(false);
  });
});

describe('structured turn monotonic state machine and output bounds', () => {
  it('enforces maxOutputBytes on generateStructuredText delta streams (rejectTools=false)', async () => {
    const dir = makeTempDir('botmux-structured-oversized-delta-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'turn/start') {
          const threadId = msg.params.threadId;
          const turnId = 'turn-oversized';
          send({ id: msg.id, result: { turn: { id: turnId } } });
          for (let i = 0; i < 10; i++) {
            send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'a'.repeat(1024) } });
          }
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          return;
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, process.env);
    try {
      await probe.initialize(5000);
      await expect(probe.generateStructuredText('th-1', 'prompt', { type: 'object' }))
        .rejects.toThrow(/Oversized Codex structured output/);
    } finally {
      probe.close();
    }
  });

  it('enforces maxOutputBytes on item/completed text for generateStructuredText', async () => {
    const dir = makeTempDir('botmux-structured-oversized-item-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'turn/start') {
          const threadId = msg.params.threadId;
          const turnId = 'turn-oversized-item';
          send({ id: msg.id, result: { turn: { id: turnId } } });
          send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: 'b'.repeat(5000) } } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          return;
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, process.env);
    try {
      await probe.initialize(5000);
      await expect(probe.generateStructuredText('th-item', 'prompt', { type: 'object' }))
        .rejects.toThrow(/Oversized Codex structured output/);
    } finally {
      probe.close();
    }
  });

  it('ignores notifications missing turnId after turnId is bound', async () => {
    const dir = makeTempDir('botmux-structured-missing-turnid-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'turn/start') {
          const threadId = msg.params.threadId;
          const turnId = 'turn-bound-1';
          send({ id: msg.id, result: { turn: { id: turnId } } });
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: '{"title":"' } });
          // Dirty notifications without turnId must NOT pollute text or complete the turn prematurely
          send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'INJECTED' } });
          send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text: '{"title":"POISON"}' } } });
          send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } });
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'clean"}' } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          return;
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, process.env);
    try {
      await probe.initialize(5000);
      const out = await probe.generateStructuredText('th-bound', 'prompt', { type: 'object' });
      expect(out).toBe('{"title":"clean"}');
    } finally {
      probe.close();
    }
  });

  it('preserves monotonic settled/completed semantics and cleans up turn/start RPC rejections when rejectTools=true', async () => {
    const dir = makeTempDir('botmux-structured-monotonic-');
    const logPath = join(dir, 'log.jsonl');
    const bin = writeMockAppServer(dir, `
      let startCalls = 0;
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        log(msg);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'turn/start') {
          startCalls += 1;
          const threadId = msg.params.threadId;
          if (threadId === 'th-rpc-fail' && startCalls === 1) {
            return send({ id: msg.id, error: { code: -32602, message: 'rejected by server' } });
          }
          if (threadId === 'th-rpc-fail' && startCalls === 2) {
            const turnId = 'turn-retry-ok';
            send({ id: msg.id, result: { turn: { id: turnId } } });
            send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: '{"decision":"allow"}' } } });
            send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
            return;
          }
          if (threadId === 'th-settled-then-completed') {
            const turnId = 'turn-tool-1';
            send({ id: msg.id, result: { turn: { id: turnId } } });
            send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution' } } });
            // Late deltas after settled must be ignored, while turn/completed still marks server completion
            send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'late-delta' } });
            send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
            return;
          }
          if (threadId === 'th-settled-still-running') {
            const turnId = 'turn-tool-2';
            send({ id: msg.id, result: { turn: { id: turnId } } });
            send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution' } } });
            return;
          }
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, { ...process.env, MOCK_LOG_PATH: logPath });
    try {
      await probe.initialize(5000);

      // 1) turn/start RPC error cleans up structuredTurns even with rejectTools=true
      await expect(probe.generateStructuredTurn('th-rpc-fail', [{ type: 'text', text: 'x' }], undefined, 'low', true))
        .rejects.toBeInstanceOf(CodexAppServerRequestError);
      // strict cleanup must succeed without "unacknowledged turn" error
      await expect(probe.cleanupStructuredThread('th-rpc-fail', 1000, true)).resolves.toBeUndefined();
      // threadId can be immediately reused
      const retryOut = await probe.generateStructuredTurn('th-rpc-fail', [{ type: 'text', text: 'y' }], undefined, 'low', true);
      expect(retryOut).toBe('{"decision":"allow"}');
      await probe.cleanupStructuredThread('th-rpc-fail', 1000, true);

      // 2) settled via rejectTools + later turn/completed => cleanup skips turn/interrupt
      await expect(probe.generateStructuredTurn('th-settled-then-completed', [{ type: 'text', text: 'x' }], undefined, 'low', true))
        .rejects.toThrow(/Unexpected item/);
      await new Promise(resolve => setTimeout(resolve, 40));
      await probe.cleanupStructuredThread('th-settled-then-completed', 1000, true);

      // 3) settled via rejectTools without turn/completed => cleanup sends turn/interrupt
      await expect(probe.generateStructuredTurn('th-settled-still-running', [{ type: 'text', text: 'x' }], undefined, 'low', true))
        .rejects.toThrow(/Unexpected item/);
      await probe.cleanupStructuredThread('th-settled-still-running', 1000, true);

      const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const interrupts = entries.filter(e => e.method === 'turn/interrupt');
      expect(interrupts.map(e => e.params.threadId)).toEqual(['th-settled-still-running']);
    } finally {
      probe.close();
    }
  });
});

describe('setCodexAppThreadArchived symlink, path-type, and env hardening', () => {
  function setupArchiveMock(dir: string) {
    return writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        log(msg);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, path: process.env.MOCK_THREAD_PATH } } });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);
  }

  it('rejects intra-home leaf symlinks, cross-bucket dir symlinks, intermediate dir symlinks, external symlinks, relative paths, and directories', async () => {
    const dir = makeTempDir('botmux-archive-hardening-');
    const bin = setupArchiveMock(dir);
    const home = join(dir, 'home');
    mkdirSync(join(home, 'sessions', 'nested-dir'), { recursive: true });
    mkdirSync(join(home, 'archived_sessions', 'sub'), { recursive: true });
    const archivedFile = join(home, 'archived_sessions', 'real.jsonl');
    const archivedSubFile = join(home, 'archived_sessions', 'sub', 'item.jsonl');
    const sessionFile = join(home, 'sessions', 'real-session.jsonl');
    writeFileSync(archivedFile, '{}');
    writeFileSync(archivedSubFile, '{}');
    writeFileSync(sessionFile, '{}');

    // Case 1: intra-home leaf symlink sessions/link.jsonl -> ../archived_sessions/real.jsonl
    const intraLeaf = join(home, 'sessions', 'link.jsonl');
    symlinkSync(join('..', 'archived_sessions', 'real.jsonl'), intraLeaf);

    // Case 2: intermediate dir symlink sessions/sub -> ../archived_sessions/sub
    const intraSubDir = join(home, 'sessions', 'sub');
    symlinkSync(join('..', 'archived_sessions', 'sub'), intraSubDir, 'dir');

    // Case 3: external leaf symlink pointing inside home
    const externalLeaf = join(dir, 'outside-link.jsonl');
    symlinkSync(sessionFile, externalLeaf);

    // Case 4: external dir symlink pointing to home/sessions
    const externalDir = join(dir, 'outside-dir');
    symlinkSync(join(home, 'sessions'), externalDir, 'dir');

    // Case 5: home with sessions symlinked directly to archived_sessions
    const homeBucketLink = join(dir, 'home-bucket-link');
    mkdirSync(join(homeBucketLink, 'archived_sessions'), { recursive: true });
    writeFileSync(join(homeBucketLink, 'archived_sessions', 'x.jsonl'), '{}');
    symlinkSync(join(homeBucketLink, 'archived_sessions'), join(homeBucketLink, 'sessions'), 'dir');

    const badCases: Array<{ label: string; codexHome: string; threadPath: string }> = [
      { label: 'intra-home leaf symlink', codexHome: home, threadPath: intraLeaf },
      { label: 'intermediate dir symlink', codexHome: home, threadPath: join(intraSubDir, 'item.jsonl') },
      { label: 'external leaf symlink into home', codexHome: home, threadPath: externalLeaf },
      { label: 'external dir symlink into home', codexHome: home, threadPath: join(externalDir, 'real-session.jsonl') },
      { label: 'sessions -> archived_sessions symlink', codexHome: homeBucketLink, threadPath: join(homeBucketLink, 'sessions', 'x.jsonl') },
      { label: 'directory path inside sessions', codexHome: home, threadPath: join(home, 'sessions', 'nested-dir') },
      { label: 'relative path', codexHome: home, threadPath: 'sessions/real-session.jsonl' },
    ];

    for (const testCase of badCases) {
      const logPath = join(dir, `log-${testCase.label.replace(/[^a-z0-9]/gi, '_')}.jsonl`);
      await expect(
        setCodexAppThreadArchived({
          threadId: 'th-arch',
          codexHome: testCase.codexHome,
          codexBin: bin,
          archived: true,
          env: { ...process.env, MOCK_LOG_PATH: logPath, MOCK_THREAD_PATH: testCase.threadPath },
          timeoutMs: 5000,
        }),
        testCase.label,
      ).rejects.toThrow('outside the frozen session home');

      const logContent = readFileSync(logPath, 'utf8');
      expect(logContent).not.toContain('thread/archive');
      expect(logContent).not.toContain('thread/unarchive');
    }
  });

  it('inherits process.env when opts.env is omitted and accepts valid nested regular rollout files', async () => {
    const dir = makeTempDir('botmux-archive-env-inherit-');
    const home = join(dir, 'home');
    const nestedFile = join(home, 'sessions', '2026', '12', 'rollout.jsonl');
    const spawnLog = join(dir, 'spawn.jsonl');
    mkdirSync(join(home, 'sessions', '2026', '12'), { recursive: true });
    writeFileSync(nestedFile, '{}');

    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, path: ${JSON.stringify(nestedFile)} } } });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const prevSpawnLog = process.env.MOCK_SPAWN_LOG;
    process.env.MOCK_SPAWN_LOG = spawnLog;
    try {
      await setCodexAppThreadArchived({
        threadId: 'th-nested',
        codexHome: home,
        codexBin: bin,
        archived: true,
        timeoutMs: 5000,
      });
    } finally {
      if (prevSpawnLog === undefined) delete process.env.MOCK_SPAWN_LOG;
      else process.env.MOCK_SPAWN_LOG = prevSpawnLog;
    }

    const spawned = JSON.parse(readFileSync(spawnLog, 'utf8').trim().split('\n')[0]!);
    expect(spawned.pathSet).toBe(true);
    expect(realpathSync(spawned.codexHome)).toBe(realpathSync(home));
  });
});

describe('listCodexAppThreads bounds, dirty data sanitization, timeout normalization, and clock rollback', () => {
  it('fails closed when paginated thread/list exceeds maximum page limit', async () => {
    const dir = makeTempDir('botmux-list-max-pages-');
    let pageCounterLog = join(dir, 'pages.jsonl');
    const bin = writeMockAppServer(dir, `
      let page = 0;
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/list') {
          page += 1;
          log({ page, limit: msg.params.limit });
          return send({
            id: msg.id,
            result: {
              data: [{ id: 'th-' + page, cwd: msg.params.cwd, name: 't' }],
              nextCursor: 'cursor-' + page,
            },
          });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const prevLog = process.env.MOCK_LOG_PATH;
    process.env.MOCK_LOG_PATH = pageCounterLog;
    try {
      await expect(listCodexAppThreads({
        codexBin: bin,
        cwd: dir,
        projectCwd: dir,
        limit: 99999,
        timeoutMs: 15_000,
      })).rejects.toThrow(/exceeded maximum page limit/);
    } finally {
      if (prevLog === undefined) delete process.env.MOCK_LOG_PATH;
      else process.env.MOCK_LOG_PATH = prevLog;
    }

    const pages = readFileSync(pageCounterLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(pages.length).toBe(200);
    expect(pages[0].limit).toBe(200);
  });

  it('fails closed when thread/list exceeds maximum result limit', async () => {
    const dir = makeTempDir('botmux-list-max-results-');
    const bin = writeMockAppServer(dir, `
      let seq = 0;
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/list') {
          const data = [];
          for (let i = 0; i < 2000; i++) {
            seq += 1;
            data.push({ id: 'th-' + seq, cwd: msg.params.cwd });
          }
          return send({ id: msg.id, result: { data, nextCursor: 'next-' + seq } });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    await expect(listCodexAppThreads({
      codexBin: bin,
      cwd: dir,
      projectCwd: dir,
      timeoutMs: 15_000,
    })).rejects.toThrow(/exceeded maximum result limit/);
  });

  it('sanitizes malformed thread rows and non-finite timestamps in listCodexAppThreads and readCodexAppThreadMetadata', async () => {
    const dir = makeTempDir('botmux-dirty-rows-');
    const logPath = join(dir, 'requests.jsonl');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        log(msg);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/list') {
          return send({
            id: msg.id,
            result: {
              data: [
                null,
                'bad-primitive',
                ['array-row'],
                { id: '', cwd: '/tmp' },
                { id: 'th-valid', cwd: '/tmp/proj', name: 'ok', updatedAt: 'not-a-number', createdAt: 1700000000 },
                { id: 'th-nonfinite', cwd: '/tmp/proj', updatedAt: 1e309, createdAt: -1e309 },
              ],
            },
          });
        }
        if (msg.method === 'thread/read') {
          // JSON serializes Infinity/NaN as null, so also test finite vs non-number
          return send({
            id: msg.id,
            result: { thread: { id: msg.params.threadId, name: 'meta', updatedAt: 'bad' } },
          });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const prevLog = process.env.MOCK_LOG_PATH;
    process.env.MOCK_LOG_PATH = logPath;
    try {
      const threads = await listCodexAppThreads({
        codexBin: bin,
        cwd: dir,
        limit: Number.NaN,
        timeoutMs: Number.NaN,
      });
      expect(threads.map(t => t.threadId)).toEqual(['th-valid', 'th-nonfinite']);
      expect(threads[0]!.updatedAtMs).toBeUndefined();
      expect(threads[0]!.createdAtMs).toBe(1700000000 * 1000);
      expect(threads[1]!.updatedAtMs).toBeUndefined();
    } finally {
      if (prevLog === undefined) delete process.env.MOCK_LOG_PATH;
      else process.env.MOCK_LOG_PATH = prevLog;
    }

    const reqs = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const listReq = reqs.find(r => r.method === 'thread/list');
    expect(listReq.params.limit).toBe(30);

    const meta = await readCodexAppThreadMetadata({
      threadId: 'th-meta',
      codexBin: bin,
      cwd: dir,
      timeoutMs: Number.POSITIVE_INFINITY,
    });
    expect(meta).toEqual({ name: 'meta' });
  });

  it('normalizes extreme timeoutMs values without 32-bit timer overflow and handles waitBudgetMs=0', async () => {
    const dir = makeTempDir('botmux-timeout-norm-');
    const logPath = join(dir, 'log.jsonl');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        log(msg);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/name/set') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, name: 'final-title' } } });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, process.env);
    try {
      // > 2^31-1 ms would overflow Node's 32-bit timer to 1ms if unclamped
      const value = await probe.withTimeout(
        new Promise<string>(resolve => setTimeout(() => resolve('completed-cleanly'), 60)),
        1e15,
        'huge-timeout',
      );
      expect(value).toBe('completed-cleanly');

      // NaN timeoutMs in waitForThreadPreview must return immediately without infinite loop
      await probe.initialize(5000);
      expect(await probe.waitForThreadPreview('th-nan', Number.NaN)).toBeUndefined();
    } finally {
      probe.close();
    }

    // waitBudgetMs=0 skips preview polling entirely (sub-floor zero requests)
    await setCodexAppThreadName({
      threadId: 'th-zero-budget',
      name: 'final-title',
      codexBin: bin,
      cwd: dir,
      env: { ...process.env, MOCK_LOG_PATH: logPath },
      waitBudgetMs: 0,
      timeoutMs: 1e15,
      waitForExistingPreview: true,
    });
    const methods = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l).method);
    const setIdx = methods.indexOf('thread/name/set');
    expect(setIdx).toBeGreaterThan(-1);
    expect(methods.slice(0, setIdx).filter(m => m === 'thread/read')).toHaveLength(0);
  });

  it('clamps remaining budget monotonically when wall clock rolls backward', async () => {
    const dir = makeTempDir('botmux-clock-rollback-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, preview: '' } } });
        }
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, process.env);
    const origDateNow = Date.now;
    let calls = 0;
    let fakeWall = 1_700_000_000_000;
    try {
      await probe.initialize(5000);
      Date.now = () => {
        calls += 1;
        // Repeatedly jump wall clock backwards by 60 seconds after the first call
        if (calls > 1) fakeWall -= 60_000;
        return fakeWall;
      };
      const start = performance.now();
      const preview = await probe.waitForThreadPreview('th-rollback', 180);
      const elapsed = performance.now() - start;
      expect(preview).toBeUndefined();
      // Must finish promptly around the 180ms budget, never stretched by wall-clock rollback
      expect(elapsed).toBeLessThan(1500);
    } finally {
      Date.now = origDateNow;
      probe.close();
    }
  });
});

describe('readPrivateGuidanceMessages lifecycle, threadId check, and bounded sanitization', () => {
  it('propagates signal abort and force-close to reap the child process', async () => {
    const dir = makeTempDir('botmux-guidance-abort-');
    const pidPath = join(dir, 'pid');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        // Hang on thread/read forever
      });
    `);

    const controller = new AbortController();
    let registeredForceClose: (() => void) | undefined;
    const pending = readPrivateGuidanceMessages({
      threadId: 'th-hang',
      codexBin: bin,
      cwd: dir,
      env: { ...process.env, MOCK_PID_PATH: pidPath },
      timeoutMs: 10_000,
      signal: controller.signal,
      detached: true,
      registerForceClose: fn => {
        registeredForceClose = fn;
        return () => { registeredForceClose = undefined; };
      },
    });

    const pid = await waitForPidFile(pidPath);
    expect(typeof registeredForceClose).toBe('function');
    controller.abort();
    await expect(pending).rejects.toThrow(/closed/);
    await waitForPidExit(pid);
  });

  it('rejects mismatched thread.id responses to prevent cross-thread leakage', async () => {
    const dir = makeTempDir('botmux-guidance-mismatch-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          return send({
            id: msg.id,
            result: {
              thread: {
                id: 'other-users-thread',
                turns: [{ items: [{ type: 'agentMessage', text: 'secret' }] }],
              },
            },
          });
        }
      });
    `);

    await expect(readPrivateGuidanceMessages({
      threadId: 'expected-thread',
      codexBin: bin,
      cwd: dir,
      timeoutMs: 5000,
    })).rejects.toThrow(/mismatched thread id/);
  });

  it('tolerates malformed transcript structures and bounds each message text', async () => {
    const dir = makeTempDir('botmux-guidance-bounds-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          const validItems = [];
          for (let i = 0; i < 10; i++) {
            validItems.push({ type: 'agentMessage', text: 'reply-' + i });
          }
          return send({
            id: msg.id,
            result: {
              thread: {
                id: msg.params.threadId,
                turns: [
                  null,
                  42,
                  { items: 'not-an-array' },
                  {
                    items: [
                      null,
                      'bad-item',
                      { type: 'userMessage', content: 'not-an-array' },
                      {
                        type: 'userMessage',
                        content: [
                          null,
                          { type: 'image', url: 'x' },
                          { type: 'text', text: 12345 },
                          { type: 'text', text: '   ' },
                          { type: 'text', text: 'first-line' },
                          { type: 'text', text: 'x'.repeat(5000) },
                        ],
                      },
                      { type: 'agentMessage', text: 999 },
                      { type: 'agentMessage', text: '   ' },
                      { type: 'agentMessage', text: 'y'.repeat(5000) },
                    ],
                  },
                  { items: validItems },
                ],
              },
            },
          });
        }
      });
    `);

    const messages = await readPrivateGuidanceMessages({
      threadId: 'th-dirty',
      codexBin: bin,
      cwd: dir,
      timeoutMs: 5000,
    });

    expect(messages.length).toBe(12);
    expect(messages[0]!.role).toBe('user');
    expect(messages[0]!.text.startsWith('first-line\n')).toBe(true);
    expect(messages[0]!.text.length).toBeLessThanOrEqual(4000);
    expect(messages[1]).toEqual({ role: 'assistant', text: 'y'.repeat(4000) });
    expect(messages.at(-1)).toEqual({ role: 'assistant', text: 'reply-9' });
  });

  it('keeps the latest messages when the total exceeds the message cap', async () => {
    const dir = makeTempDir('botmux-guidance-latest-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          const items = [];
          for (let i = 0; i < 250; i++) items.push({ type: 'agentMessage', text: 'reply-' + i });
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, turns: [{ items }] } } });
        }
      });
    `);

    const messages = await readPrivateGuidanceMessages({
      threadId: 'th-many',
      codexBin: bin,
      cwd: dir,
      timeoutMs: 5000,
    });

    expect(messages.length).toBe(200);
    expect(messages[0]!.text).toBe('reply-50');
    expect(messages.at(-1)!.text).toBe('reply-249');
  });

  it('keeps the final agentMessage after many non-message items in a long tool turn', async () => {
    const dir = makeTempDir('botmux-guidance-tool-turn-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          const items = [{ type: 'userMessage', content: [{ type: 'text', text: 'USER_Q' }] }];
          for (let i = 0; i < 250; i++) {
            items.push({ type: 'reasoning', text: 'reasoning-' + i });
            items.push({ type: 'item/completed', item: { type: 'commandExecution' } });
          }
          items.push({ type: 'agentMessage', text: 'FINAL_REPLY_MARKER' });
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, turns: [{ items }] } } });
        }
      });
    `);

    const messages = await readPrivateGuidanceMessages({
      threadId: 'th-long-tool',
      codexBin: bin,
      cwd: dir,
      timeoutMs: 5000,
    });

    expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1]!.text).toBe('FINAL_REPLY_MARKER');
  });
});

describe('CodexAppServerProbe lifecycle, string server-request IDs, and safe stdin writes', () => {
  it('skips spawning when constructed with an already-aborted AbortSignal', async () => {
    const dir = makeTempDir('botmux-preaborted-');
    const spawnLog = join(dir, 'spawn.jsonl');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
      });
    `);

    const controller = new AbortController();
    controller.abort();

    const probe = new CodexAppServerProbe(bin, dir, { ...process.env, MOCK_SPAWN_LOG: spawnLog }, controller.signal);
    expect(probe.isClosed).toBe(true);
    await expect(probe.request('initialize', {})).rejects.toThrow(/closed/);
    probe.close();
    probe.forceClose();

    await expect(readCodexAppThreadMetadata({
      threadId: 'th-preaborted',
      codexBin: bin,
      cwd: dir,
      env: { ...process.env, MOCK_SPAWN_LOG: spawnLog },
      signal: controller.signal,
    })).rejects.toThrow(/closed/);

    // Give any accidental child a moment to write if spawn had happened
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(existsSync(spawnLog)).toBe(false);
  });

  it('fails closed in waitForThreadUpdatedAfter when probe is already closed or closes during backoff sleep', async () => {
    const dir = makeTempDir('botmux-updatedafter-close-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'thread/read') {
          return send({ id: msg.id, result: { thread: { id: msg.params.threadId, updatedAt: 100 } } });
        }
      });
    `);

    // 1) Already closed probe must throw instead of silently resolving
    const closedController = new AbortController();
    closedController.abort();
    const closedProbe = new CodexAppServerProbe(bin, dir, process.env, closedController.signal);
    await expect(closedProbe.waitForThreadUpdatedAfter('th-1', 100, 5000)).rejects.toThrow(/closed/);

    // 2) Closing during the 250ms backoff sleep immediately rejects without waiting out the sleep
    const probe = new CodexAppServerProbe(bin, dir, process.env);
    try {
      await probe.initialize(5000);
      const start = performance.now();
      const waiting = probe.waitForThreadUpdatedAfter('th-1', 100, 10_000);
      setTimeout(() => probe.close(), 40);
      await expect(waiting).rejects.toThrow(/closed/);
      expect(performance.now() - start).toBeLessThan(220);
    } finally {
      probe.close();
    }
  });

  it('responds to JSON-RPC 2.0 string-ID server requests without deadlocking', async () => {
    const dir = makeTempDir('botmux-string-id-srvreq-');
    const logPath = join(dir, 'log.jsonl');
    const bin = writeMockAppServer(dir, `
      let pendingTurn;
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        log(msg);
        if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
        if (msg.method === 'turn/start') {
          pendingTurn = { threadId: msg.params.threadId, turnId: 'turn-str-id' };
          send({ id: msg.id, result: { turn: { id: pendingTurn.turnId } } });
          // Send a string-ID server request and ONLY complete the turn after client replies to it
          send({ id: 'srv-call-42', method: 'item/tool/call', params: { tool: 'forbidden' } });
          return;
        }
        if (msg.id === 'srv-call-42' && msg.result && pendingTurn) {
          send({
            method: 'item/completed',
            params: {
              threadId: pendingTurn.threadId,
              turnId: pendingTurn.turnId,
              item: { type: 'agentMessage', text: '{"title":"ok"}' },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId: pendingTurn.threadId, turn: { id: pendingTurn.turnId, status: 'completed' } },
          });
        }
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, { ...process.env, MOCK_LOG_PATH: logPath });
    try {
      await probe.initialize(5000);
      const out = await probe.withTimeout(
        probe.generateStructuredText('th-str', 'prompt', { type: 'object' }),
        3000,
        'string-id-turn',
      );
      expect(out).toBe('{"title":"ok"}');
      const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(entries).toContainEqual(expect.objectContaining({
        id: 'srv-call-42',
        result: { contentItems: [], success: false },
      }));
    } finally {
      probe.close();
    }
  });

  it('rejects cleanly when request params cannot be serialized instead of throwing synchronously', async () => {
    const dir = makeTempDir('botmux-bad-json-write-');
    const bin = writeMockAppServer(dir, `
      rl.on('line', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.id !== undefined) send({ id: msg.id, result: { ok: true } });
      });
    `);

    const probe = new CodexAppServerProbe(bin, dir, process.env);
    try {
      await probe.initialize(5000);
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      await expect(probe.request('thread/read', cyclic)).rejects.toThrow(/serialization failed/);
      // Probe remains healthy for subsequent valid requests
      await expect(probe.request('ping', {})).resolves.toEqual({ ok: true });
    } finally {
      probe.close();
    }
  });
});
