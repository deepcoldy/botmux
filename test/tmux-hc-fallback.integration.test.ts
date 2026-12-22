import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { hcControlEnv, hcCorePaths } from '../src/adapters/backend/hc/core.js';
import { spawnBunScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const realHc = process.env.BOTMUX_HC_TEST_BIN;

function fakeCursor(root: string): string {
  const bin = join(root, 'cursor-agent');
  writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo '2026.12.02-8b70b6c'; exit 0; fi
printf '→ Add a follow-up\\r\\n'
sleep 30
`, { mode: 0o755 });
  return bin;
}

function brokenTmux(root: string, envDenied: boolean): string {
  const dir = join(root, 'broken-tmux-bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'tmux'), envDenied
    ? '#!/bin/sh\necho "tmux new-session 启动失败：clone3 返回 EPERM / Operation not permitted（容器 seccomp/沙箱）" >&2\nexit 1\n'
    : '#!/bin/sh\nexit 127\n', { mode: 0o755 });
  return dir;
}

describe.skipIf(!realHc)('worker tmux failure → real herdr-core fallback', () => {
  it.each([false, true])('falls back and freezes hc after a tmux failure (env-denied=%s)', async envDenied => {
    const root = mkdtempSync('/tmp/bmx-tmux-hc-fallback-');
    const workingDir = join(root, 'work');
    const data = join(root, '.botmux', 'data');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(data, { recursive: true });
    const bots = join(root, '.botmux', 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: 'app_fixture', larkAppSecret: '', apiOnly: true, cliId: 'cursor' }]));
    const tmuxDir = brokenTmux(root, envDenied);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${tmuxDir}${delimiter}${process.env.PATH ?? ''}`,
      HOME: root,
      SHELL: '/bin/sh',
      SESSION_DATA_DIR: data,
      BOTS_CONFIG: bots,
      BOTMUX_NO_CLAIM: '1',
      BOTMUX_HC_BIN: realHc,
    };
    const core = hcCorePaths(env);
    const sessionId = randomUUID();
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnBunScript(resolve('src/worker.ts'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'persistent_backend_target' && message.persistId) {
        child.send({ type: 'persistent_backend_target_ack', persistId: message.persistId });
      }
    });
    child.stderr?.on('data', chunk => logs.push(String(chunk)));
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    try {
      child.send({
        type: 'init', sessionId, chatId: 'oc_fixture', rootMessageId: 'om_fixture',
        workingDir, cliId: 'cursor', cliPathOverride: fakeCursor(workingDir), backendType: 'tmux',
        sandbox: false, apiOnly: true, promptInjection: 'none', loadedBotsConfigPath: bots,
        loadedBotsConfigProvenance: 'loaded', prompt: '', larkAppId: 'app_fixture', larkAppSecret: '',
      } satisfies DaemonToWorker);
      await vi.waitFor(() => expect(messages, logs.join('')).toContainEqual(expect.objectContaining({
        type: 'persistent_backend_target',
      })), { timeout: 25_000, interval: 100 });
      const target = messages.find((message): message is Extract<WorkerToDaemon, { type: 'persistent_backend_target' }> =>
        message.type === 'persistent_backend_target')!.target;
      expect(target).toMatchObject({
        backendType: 'hc', sessionName: `bmx-${sessionId.slice(0, 8)}`,
        hcSession: core.session, socket: core.socket,
      });
      let terminal = spawnSync(realHc!, ['--json', 'get', target!.sessionName], {
        env: hcControlEnv(env, core), encoding: 'utf8', timeout: 10_000,
      });
      await vi.waitFor(() => {
        terminal = spawnSync(realHc!, ['--json', 'get', target!.sessionName], {
          env: hcControlEnv(env, core), encoding: 'utf8', timeout: 10_000,
        });
        expect(terminal.status, terminal.stderr).toBe(0);
      }, { timeout: 10_000, interval: 100 });
      expect(terminal.status, terminal.stderr).toBe(0);
      expect(JSON.parse(terminal.stdout)).toMatchObject({ state: 'live', labels: { botmux_sid: sessionId } });
    } finally {
      child.kill('SIGKILL');
      spawnSync(realHc!, ['server', 'stop'], { env: hcControlEnv(env, core), cwd: root, timeout: 8_000 });
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it('refuses to spawn when the daemon crashes before the target is durably acknowledged', async () => {
    const root = mkdtempSync('/tmp/bmx-target-ack-lost-');
    const workingDir = join(root, 'work');
    const data = join(root, '.botmux', 'data');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(data, { recursive: true });
    const bots = join(root, '.botmux', 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: 'app_fixture', larkAppSecret: '', apiOnly: true, cliId: 'cursor' }]));
    const tmuxDir = brokenTmux(root, false);
    const sessionId = randomUUID();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${tmuxDir}${delimiter}${process.env.PATH ?? ''}`,
      HOME: root, SHELL: '/bin/sh', SESSION_DATA_DIR: data, BOTS_CONFIG: bots,
      BOTMUX_NO_CLAIM: '1', BOTMUX_HC_BIN: realHc,
    };
    const core = hcCorePaths(env);
    const child = spawnBunScript(resolve('src/worker.ts'), [], {
      env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], autoAcknowledgePersistentTarget: false,
    });
    const logs: string[] = [];
    child.stderr?.on('data', chunk => logs.push(String(chunk)));
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      if (message.type === 'persistent_backend_target') child.disconnect();
    });
    try {
      child.send({
        type: 'init', sessionId, chatId: 'oc_fixture', rootMessageId: 'om_fixture',
        workingDir, cliId: 'cursor', cliPathOverride: fakeCursor(workingDir), backendType: 'tmux',
        sandbox: false, apiOnly: true, promptInjection: 'none', loadedBotsConfigPath: bots,
        loadedBotsConfigProvenance: 'loaded', prompt: '', larkAppId: 'app_fixture', larkAppSecret: '',
      } satisfies DaemonToWorker);
      await new Promise<void>(resolveExit => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolveExit(); }, 20_000);
        child.once('exit', () => { clearTimeout(timer); resolveExit(); });
      });
      expect(logs.join('')).toContain('target');
      const terminal = spawnSync(realHc!, ['--json', 'get', `bmx-${sessionId.slice(0, 8)}`], {
        env: hcControlEnv(env, core), encoding: 'utf8', timeout: 10_000,
      });
      expect(terminal.status, terminal.stderr).not.toBe(0);
    } finally {
      if (child.connected) child.disconnect();
      spawnSync(realHc!, ['server', 'stop'], { env: hcControlEnv(env, core), cwd: root, timeout: 8_000 });
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 45_000);

  it('fails closed with both tmux and hc diagnoses when neither backend is usable', async () => {
    const root = mkdtempSync('/tmp/bmx-tmux-hc-unavailable-');
    const workingDir = join(root, 'work');
    mkdirSync(workingDir, { recursive: true });
    const data = join(root, '.botmux', 'data');
    mkdirSync(data, { recursive: true });
    const bots = join(root, '.botmux', 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: 'app_fixture', larkAppSecret: '', apiOnly: true, cliId: 'cursor' }]));
    const tmuxDir = brokenTmux(root, false);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${tmuxDir}${delimiter}${process.env.PATH ?? ''}`,
      HOME: root, SHELL: '/bin/sh', SESSION_DATA_DIR: data, BOTS_CONFIG: bots,
      BOTMUX_NO_CLAIM: '1', BOTMUX_HC_BIN: join(root, 'missing-hc'),
    };
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnBunScript(resolve('src/worker.ts'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'persistent_backend_target' && message.persistId) {
        child.send({ type: 'persistent_backend_target_ack', persistId: message.persistId });
      }
    });
    child.stderr?.on('data', chunk => logs.push(String(chunk)));
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    try {
      child.send({
        type: 'init', sessionId: randomUUID(), chatId: 'oc_fixture', rootMessageId: 'om_fixture',
        workingDir, cliId: 'cursor', cliPathOverride: fakeCursor(workingDir), backendType: 'tmux',
        sandbox: false, apiOnly: true, promptInjection: 'none', loadedBotsConfigPath: bots,
        loadedBotsConfigProvenance: 'loaded', prompt: '', larkAppId: 'app_fixture', larkAppSecret: '',
      } satisfies DaemonToWorker);
      await vi.waitFor(() => expect(messages, logs.join('')).toContainEqual(expect.objectContaining({ type: 'error' })), {
        timeout: 20_000, interval: 100,
      });
      const error = messages.find(message => message.type === 'error');
      expect(JSON.stringify(error)).toContain('tmux 与内置 hc');
      expect(JSON.stringify(error)).toContain('missing-hc');
      expect(messages.some(message => message.type === 'persistent_backend_target')).toBe(false);
    } finally {
      child.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 45_000);
});
