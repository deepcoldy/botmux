/**
 * CLI boundary regression for a SessionStart hook running inside file/read
 * isolation, where dashboard-daemons is deliberately masked. The hook must use
 * BOTMUX_DAEMON_IPC_PORT and carry the rotating relay capability.
 */
import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import {
  consumeLocalSessionReadySignal,
  createLocalSessionReadyChannel,
} from '../src/utils/session-ready-local-signal.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const STANDALONE_PATH = join(__dirname, '..', 'src', 'standalone-entry.ts');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runSessionReady(
  dataDir: string,
  relayDir: string,
  port: number,
  command = 'session-ready',
  envOverrides: Record<string, string | undefined> = {},
  entryPath = CLI_PATH,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sess_ready_test',
      BOTMUX_LARK_APP_ID: 'cli_ready_test',
      BOTMUX_SEND_RELAY: relayDir,
      BOTMUX_DAEMON_IPC_PORT: String(port),
    };
    delete env.BOTMUX_TURN_ID;
    delete env.BOTMUX_DISPATCH_ATTEMPT;
    delete env.BOTMUX_WORKFLOW;
    delete env.BOTMUX_RIFF_HOST_TOOLS;
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }

    const child = spawnTsScript(
      entryPath,
      [command],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    ) as ChildProcessWithoutNullStreams;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(command === 'session-ready' ? { source: 'startup' } : { hook_event_name: 'PreCompact', trigger: 'auto' }));
  });
}

async function startCapturingDaemon(): Promise<{
  port: number;
  received: { url: string; body: string };
  close: () => Promise<void>;
}> {
  const received = { url: '', body: '' };
  const server = createServer((req, res) => {
    // Host agents (e.g. moshi-hook on developer machines) probe every freshly
    // bound loopback port with a bare `GET /`. Botmux's hook signals are all
    // POST with a JSON body; ignore unrelated probe traffic so it cannot
    // overwrite the request this test is asserting on.
    if (req.method !== 'POST') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    received.url = req.url ?? '';
    req.setEncoding('utf8');
    req.on('data', chunk => { received.body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
    }),
  };
}

describe('botmux session-ready — isolated CLI fallback', () => {
  it.each([
    { command: 'session-ready', entry: 'CLI', path: CLI_PATH },
    { command: 'session-ready', entry: 'standalone', path: STANDALONE_PATH },
    { command: '__claude-compaction-v1', entry: 'CLI', path: CLI_PATH },
  ])('uses authenticated isolated IPC for $command via $entry without the discovery directory', async ({ command, path }) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-data-'));
    const relayDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-relay-'));
    tempDirs.push(dataDir, relayDir);
    const capability = 'a'.repeat(64);
    mkdirSync(relayDir, { recursive: true });
    writeFileSync(
      join(relayDir, RELAY_ORIGIN_CAPABILITY_BASENAME),
      JSON.stringify({ token: capability }),
      { mode: 0o600 },
    );

    const daemon = await startCapturingDaemon();
    try {
      const result = await runSessionReady(dataDir, relayDir, daemon.port, command, {}, path);
      expect(result).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(daemon.received.url).toBe(command === 'session-ready' ? '/api/session-ready' : '/api/claude-compaction-start-v1');
      expect(JSON.parse(daemon.received.body)).toMatchObject({
        sessionId: 'sess_ready_test',
        originCapability: capability,
      });
      if (command === 'session-ready') expect(JSON.parse(daemon.received.body).source).toBe('startup');
      else {
        expect(JSON.parse(daemon.received.body).startedAtMs).toEqual(expect.any(Number));
        expect(JSON.parse(daemon.received.body).startedAtMs).toBeLessThanOrEqual(Date.now());
      }
    } finally {
      await daemon.close();
    }
  });
});

// Claude treats a PreCompact hook's exit-0 stdout as custom compaction
// instructions and its exit 2 as "block compaction".
describe('botmux __claude-compaction-v1 — never steers or blocks compaction', () => {
  it('still reaches the daemon from a workflow subagent, with exit 0 and no output', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-compaction-data-'));
    const relayDir = mkdtempSync(join(tmpdir(), 'botmux-compaction-relay-'));
    tempDirs.push(dataDir, relayDir);
    const daemon = await startCapturingDaemon();
    try {
      const result = await runSessionReady(dataDir, relayDir, daemon.port, '__claude-compaction-v1', { BOTMUX_WORKFLOW: '1' });
      expect(result).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(daemon.received.url).toBe('/api/claude-compaction-start-v1');
    } finally {
      await daemon.close();
    }
  });

  it('outside a botmux session exits 0 without output or IPC', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-compaction-data-'));
    const relayDir = mkdtempSync(join(tmpdir(), 'botmux-compaction-relay-'));
    tempDirs.push(dataDir, relayDir);
    const daemon = await startCapturingDaemon();
    try {
      const result = await runSessionReady(dataDir, relayDir, daemon.port, '__claude-compaction-v1', {
        BOTMUX_SESSION_ID: undefined,
        BOTMUX_LARK_APP_ID: undefined,
      });
      expect(result).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(daemon.received.url).toBe('');
    } finally {
      await daemon.close();
    }
  });
});

describe('botmux session-ready — workflow worker local channel', () => {
  it.each([CLI_PATH, STANDALONE_PATH])('hands the signal to the worker channel through %s and does not call the daemon', async (entryPath) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-data-'));
    const relayDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-relay-'));
    const channelRoot = mkdtempSync(join(tmpdir(), 'botmux-session-ready-channel-'));
    tempDirs.push(dataDir, relayDir, channelRoot);
    const channel = createLocalSessionReadyChannel(channelRoot);
    const daemon = await startCapturingDaemon();
    try {
      const result = await runSessionReady(dataDir, relayDir, daemon.port, 'session-ready', { ...channel.env(), BOTMUX_WORKFLOW: '1' }, entryPath);
      expect(result).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(consumeLocalSessionReadySignal(channel)).toMatchObject({ kind: 'signal', source: 'startup' });
      expect(daemon.received.url).toBe('');
    } finally {
      await daemon.close();
      channel.dispose();
    }
  });

  it('falls back to the daemon route when the channel is not usable', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-data-'));
    const relayDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-relay-'));
    const channelRoot = mkdtempSync(join(tmpdir(), 'botmux-session-ready-channel-'));
    tempDirs.push(dataDir, relayDir, channelRoot);
    const channel = createLocalSessionReadyChannel(channelRoot);
    // No longer private: the hook must not write here.
    chmodSync(dirname(channel.filePath), 0o755);
    const daemon = await startCapturingDaemon();
    try {
      const result = await runSessionReady(dataDir, relayDir, daemon.port, 'session-ready', channel.env());
      expect(result).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(daemon.received.url).toBe('/api/session-ready');
      chmodSync(dirname(channel.filePath), 0o700);
      expect(consumeLocalSessionReadySignal(channel)).toEqual({ kind: 'none' });
    } finally {
      await daemon.close();
      channel.dispose();
    }
  });
});

describe('botmux session-ready — standalone dispatcher', () => {
  it('still uses the Riff host-tool dispatcher when that transport is configured', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-session-ready-data-'));
    tempDirs.push(dataDir);
    const daemon = await startCapturingDaemon();
    try {
      const result = await runSessionReady(dataDir, dataDir, daemon.port, 'session-ready', {
        BOTMUX_RIFF_HOST_TOOLS: '1',
        BOTMUX_RIFF_HOST_BINDING: join(dataDir, 'missing-riff-binding.json'),
        BOTMUX_HOST_RELAY_AUTHORIZED: undefined,
      }, STANDALONE_PATH);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('riff_host_binding_missing');
      expect(daemon.received.url).toBe('');
    } finally {
      await daemon.close();
    }
  });
});

describe('botmux session-ready — standalone fast-path wiring guard', () => {
  // 源码结构护栏(K3)：本 PR 的核心收益是编译版入口在 SessionStart 钩子上直连叶子模块、
  // 跳过 cli.js 整张模块图；行为用例在直连臂被禁用时会经 cli.ts 回退得到完全相同的结果
  // （复审变异：把直连条件改成永不命中后行为用例仍 9/9 绿），只有结构扫描能钉住这条性能
  // 边界不被悄悄拆掉。守的不变量：standalone-entry 的 session-ready 臂位于 cli.js 兜底
  // else 之前，臂体动态导入并调用 services/session-ready-command 的 runSessionReady。
  it('keeps the session-ready leaf arm wired ahead of the cli.js fallback', () => {
    const entry = readFileSync(STANDALONE_PATH, 'utf8');
    const armMatch = entry.match(
      /else if \(process\.argv\[2\] === 'session-ready' && process\.env\.BOTMUX_RIFF_HOST_TOOLS !== '1'\)/,
    );
    expect(armMatch, 'session-ready leaf arm must exist with the Riff exclusion condition').not.toBeNull();
    const armAt = armMatch!.index!;
    const nextBranch = entry.indexOf('} else if', armAt + armMatch![0].length);
    const armBody = entry.slice(armAt, nextBranch === -1 ? entry.length : nextBranch);
    expect(armBody).toContain("import('./services/session-ready-command.js')");
    expect(armBody).toContain('runSessionReady()');
    expect(armBody).toContain('process.exit(0)');
    // The generic full-dispatcher fallback stays the final else, after this arm.
    const fallbackAt = entry.lastIndexOf("await import('./cli.js')");
    expect(fallbackAt).toBeGreaterThan(armAt);
    // The Riff transport boundary stays explicit in the arm condition.
    expect(armMatch![0]).toContain("BOTMUX_RIFF_HOST_TOOLS !== '1'");
  });
});
