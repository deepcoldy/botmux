/**
 * End-to-end Linux regression for the compiled single-file binary (`bun build --compile`)
 * launching a real `__worker` inside `bwrap` (`sandbox: "oncall"`).
 *
 * Why this exists:
 *   Source-mode worker integration tests (`spawnNodeTsScript('src/worker.ts')`)
 *   never see `/$bunfs/`, while `scripts/smoke-bun-binary.mjs` uses an empty
 *   `bots.json` and never spawns `__worker`. Under Bun 1.5 AOT (v3.84.0 / #5800),
 *   `existsSync('/$bunfs/node_modules')` returned `true` inside the compiled
 *   binary, causing `bwrap` to crash immediately on launch with:
 *     `bwrap: Can't find source path /$bunfs/node_modules: No such file or directory`
 *
 * Run against a compiled Linux binary:
 *   BOTMUX_TEST_BINARY=dist-bin/botmux-linux-x64 bun test test/worker-bwrap-compiled-binary.integration.test.ts
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import type { DaemonToWorker } from '../src/types.js';
import { killProcessTree } from './helpers/process-tree.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';

const COMPILED_BINARY = process.env.BOTMUX_TEST_BINARY || process.env.BOTMUX_NETWORK_TEST_BINARY;
const bwrapRuntime = process.platform === 'linux' && (() => {
  const probe = probeHostCredentialIsolationMechanism();
  return probe.supported && probe.mechanism === 'bwrap';
})();
const SID = '8f3c2a1b-4d5e-4f80-9a1b-2c3d4e5f6a7b';

let child: ChildProcess | undefined;
let root: string | undefined;

afterEach(async () => {
  if (child) await killProcessTree(child);
  child = undefined;
  if (root) {
    const hcBin = join(root, '.botmux', 'data', 'bin', 'herdr-core');
    if (existsSync(hcBin)) {
      spawnSync(hcBin, ['kill-server'], {
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: join(root, '.botmux', 'data') },
        stdio: 'ignore',
        timeout: 5_000,
      });
    }
    rmSandboxScratch(root);
  }
  root = undefined;
});

describe('compiled single-file binary __worker inside real Linux bwrap', () => {
  it.skipIf(!COMPILED_BINARY || !bwrapRuntime)(
    'boots a sandboxed CLI via `<binary> __worker` without leaking /$bunfs into bwrap args',
    async () => {
      root = mkdtempSync('/tmp/bmx-bin-bwrap-');
      const home = root;
      const botmuxHome = join(home, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const workDir = join(home, 'work');
      const siblingSecret = join(home, '.pi', 'agent', 'sessions', 'botmux', '00000000-0000-4000-8000-000000000001', 'secret.jsonl');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(join(siblingSecret, '..'), { recursive: true });
      writeFileSync(siblingSecret, 'sibling-secret\n');

      const bots = join(botmuxHome, 'bots.json');
      writeFileSync(bots, JSON.stringify([{
        larkAppId: 'app_bin_bwrap',
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'pi',
      }]));

      const reportPath = join(workDir, 'fake-cli-report');
      const fakeCli = join(workDir, 'fake-pi');
      writeFileSync(fakeCli, `#!/bin/sh
{
  echo "booted:OK"
  if cat '${siblingSecret}' >/dev/null 2>&1; then echo "sibling:READ"; else echo "sibling:HIDDEN"; fi
} > '${reportPath}.tmp' && mv '${reportPath}.tmp' '${reportPath}'
echo '> '
exec sleep 120
`, { mode: 0o755 });

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        SHELL: '/bin/sh',
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: bots,
        BOTMUX_NO_CLAIM: '1',
      };
      for (const key of Object.keys(env)) {
        if (key.startsWith('BOTMUX_') && key !== 'BOTMUX_NO_CLAIM' && key !== 'BOTMUX_FENCED_RUN') {
          delete env[key];
        }
      }
      delete env.PI_CODING_AGENT_DIR;
      delete env.PI_CODING_AGENT_SESSION_DIR;
      delete env.TMUX;
      delete env.TMUX_PANE;

      const logs: string[] = [];
      const ipcMessages: unknown[] = [];
      child = spawn(COMPILED_BINARY!, ['__worker'], {
        cwd: home,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.stdout?.on('data', chunk => logs.push(String(chunk)));
      child.stderr?.on('data', chunk => logs.push(String(chunk)));
      child.on('message', msg => {
        ipcMessages.push(msg);
        // Standalone `__worker` is fail-closed: it creates the CLI process only
        // after the parent (the daemon in production) acks the persisted
        // backend/target. This harness plays that parent role, otherwise the
        // worker waits 15s and exits before ever launching the fake CLI.
        if (msg && typeof msg === 'object'
          && (msg as { type?: string }).type === 'persistent_backend_target'
          && typeof (msg as { persistId?: string }).persistId === 'string') {
          child.send({
            type: 'persistent_backend_target_ack',
            persistId: (msg as { persistId: string }).persistId,
          });
        }
      });

      child.send({
        type: 'init',
        sessionId: SID,
        chatId: 'oc_bin_bwrap',
        rootMessageId: 'om_bin_bwrap',
        workingDir: workDir,
        cliId: 'pi',
        cliPathOverride: fakeCli,
        backendType: 'hc',
        prompt: '',
        apiOnly: true,
        larkAppId: 'app_bin_bwrap',
        larkAppSecret: '',
        ownerOpenId: 'ou_owner',
        loadedBotsConfigPath: bots,
        loadedBotsConfigProvenance: 'loaded',
        promptInjection: 'none',
        sandbox: 'oncall',
      } satisfies DaemonToWorker);

      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (existsSync(reportPath)) break;
        if (child.exitCode !== null || child.signalCode !== null) break;
        await new Promise(done => setTimeout(done, 50));
      }

      const combinedLogs = logs.join('');
      expect(combinedLogs).not.toContain('/$bunfs');
      expect(existsSync(reportPath), `compiled __worker never booted fake CLI under bwrap:\n${combinedLogs}\nipc=${JSON.stringify(ipcMessages)}`).toBe(true);
      const report = Object.fromEntries(
        readFileSync(reportPath, 'utf8')
          .trim()
          .split('\n')
          .map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]),
      );
      expect(report.booted).toBe('OK');
      expect(report.sibling).toBe('HIDDEN');
    },
    60_000,
  );
});
