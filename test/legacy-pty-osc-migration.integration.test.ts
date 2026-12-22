import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnBunScript } from './helpers/ts-runner.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

// Regression for the pty → hc migration wiring: the daemon normalizes the retired
// `pty` spelling to `hc` BEFORE building init, so the worker's legacy-pty
// "prefer tmux for hidden-OSC runner CLIs" carve-out must be reachable through
// the explicit `legacyPtyBackend` flag. Without it a linbo/atomcode-style CLI
// hard-fails on hc's lossy OSC path even though tmux is healthy.
function fakeRunner(root: string, cliId: string): string {
  const bin = join(root, cliId);
  writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${cliId} 1.0.0"; exit 0; fi
sleep 30
`, { mode: 0o755 });
  return bin;
}

async function spawnInitAndCollect(opts: {
  backendType: 'hc';
  legacyPtyBackend?: boolean;
  cliId: string;
}): Promise<{ messages: WorkerToDaemon[]; logs: string[]; cleanup: () => void }> {
  const root = mkdtempSync('/tmp/bmx-legacy-pty-osc-');
  const workingDir = join(root, 'work');
  const data = join(root, '.botmux', 'data');
  const tmuxTmp = join(root, 'tmux');
  mkdirSync(workingDir, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(tmuxTmp, { recursive: true });
  const bots = join(root, '.botmux', 'bots.json');
  writeFileSync(bots, JSON.stringify([{ larkAppId: 'app_fixture', larkAppSecret: '', apiOnly: true, cliId: opts.cliId }]));
  // Strip an inherited TMUX/TMUX_PANE: otherwise the client ignores TMUX_TMPDIR
  // and cleanup could signal the caller's own tmux server.
  const env: NodeJS.ProcessEnv = privateTmuxEnv(tmuxTmp, {
    HOME: root,
    SHELL: '/bin/sh',
    SESSION_DATA_DIR: data,
    BOTS_CONFIG: bots,
    BOTMUX_NO_CLAIM: '1',
    BOTMUX_HC_OFFLINE: '1',
  });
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
  child.send({
    type: 'init', sessionId, chatId: 'oc_fixture', rootMessageId: 'om_fixture',
    workingDir, cliId: opts.cliId, cliPathOverride: fakeRunner(workingDir, opts.cliId),
    backendType: opts.backendType,
    ...(opts.legacyPtyBackend ? { legacyPtyBackend: true as const } : {}),
    // Default prompt injection (not 'none') so the zero-prompt capability gate
    // does not fire for this OSC runner; the assertion is about backend routing.
    sandbox: false, apiOnly: true, loadedBotsConfigPath: bots,
    loadedBotsConfigProvenance: 'loaded', prompt: '', larkAppId: 'app_fixture', larkAppSecret: '',
  } satisfies DaemonToWorker);
  return {
    messages,
    logs,
    cleanup: () => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      // The successful worker publishes socketName='botmux'; a bare kill-server
      // only signals the default socket. Kill both managed sockets (settled).
      // If any server is not proven dead, the helper keeps tmuxRoot and we must
      // NOT delete the parent root either, so the socket/diagnostic tree survives.
      const failures = cleanupPrivateTmuxRoot(tmuxTmp, privateTmuxEnv(tmuxTmp), ['default', 'botmux']);
      if (failures.length) {
        throw new Error(`private tmux server not proven dead; root preserved at ${root}: ${failures.join('; ')}`);
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
  };
}

describe('legacy pty → OSC-CLI tmux migration', () => {
  it('routes a daemon-normalized hc init with the legacy flag to tmux', async () => {
    const harness = await spawnInitAndCollect({ backendType: 'hc', legacyPtyBackend: true, cliId: 'linbo' });
    try {
      await new Promise(resolve => setTimeout(resolve, 15_000));
      const target = harness.messages.find(m => m.type === 'persistent_backend_target');
      expect(target, harness.logs.join('').slice(-2000)).toBeDefined();
      if (target && target.type === 'persistent_backend_target') {
        expect(target.target?.backendType).toBe('tmux');
      }
      expect(harness.messages.some(m => m.type === 'error' && JSON.stringify(m).includes('不能使用 hc'))).toBe(false);
    } finally {
      harness.cleanup();
    }
  }, 40_000);

  it('still hard-fails explicit hc for the OSC CLI when no legacy origin is present', async () => {
    const harness = await spawnInitAndCollect({ backendType: 'hc', cliId: 'linbo' });
    try {
      await new Promise(resolve => setTimeout(resolve, 8_000));
      const error = harness.messages.find(m => m.type === 'error');
      expect(error, harness.logs.join('').slice(-2000)).toBeDefined();
      expect(JSON.stringify(error)).toContain('不能使用 hc');
      expect(harness.messages.some(m => m.type === 'persistent_backend_target')).toBe(false);
    } finally {
      harness.cleanup();
    }
  }, 30_000);
});
