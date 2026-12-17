/**
 * Runtime check with a REAL worker (real worker.ts + real PTY spawn): a
 * session first spawned with trigger-user auth governing bytedcli, then
 * respawned with the policy off, must execute bytedcli with native credentials
 * while retaining invocation records. The fake CLI resolves and calls the
 * tool, so assertions cover the environment the agent actually gets.
 *
 * Synthetic session ids only: the worker manages a systemd scope named after
 * the session id.
 */
import { type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionIdentityBinDir } from '../src/core/cli-identity.js';
import { readDashboardBytedcliAudit } from '../src/dashboard/bytedcli-audit-api.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();
afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  children.clear();
  for (const dir of tempDirs) rmSandboxScratch(dir);
  tempDirs.clear();
});

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

function spawnWorker(root: string, fakeBin: string, sessionId: string, triggerUserAuth: boolean, apiOnly: boolean) {
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      HOME: root,
      USERPROFILE: root,
      SESSION_DATA_DIR: root,
      BOTMUX_SESSION_ID: sessionId,
      LARK_APP_ID: 'cli_policyoffworker',
      LARK_APP_SECRET: 'secret',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.send({
    type: 'init',
    sessionId,
    chatId: 'oc_policy_off_worker',
    rootMessageId: 'om_policy_off_worker',
    workingDir: root,
    cliId: 'dsh-tui',
    cliPathOverride: join(root, 'fake-cli'),
    backendType: 'pty',
    prompt: '',
    turnId: 'opening-turn',
    larkAppId: 'cli_policyoffworker',
    larkAppSecret: 'secret',
    apiOnly,
    ...(triggerUserAuth ? { triggerUserAuth: { enabled: true, tools: ['bytedcli'] } } : {}),
  } satisfies DaemonToWorker);
  return { child, logs, messages };
}

async function resolvedByCli(root: string, worker: ReturnType<typeof spawnWorker>): Promise<string> {
  const record = join(root, 'resolved-bytedcli');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      throw new Error(`worker exited early\n${worker.logs.join('')}`);
    }
    if (existsSync(record) && readFileSync(record, 'utf8').endsWith('\n')) return readFileSync(record, 'utf8').trim();
    await delay(50);
  }
  throw new Error(`fake CLI never recorded its PATH resolution\n${worker.logs.join('')}`);
}

async function stop(worker: ReturnType<typeof spawnWorker>): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  const exited = new Promise(r => worker.child.once('exit', r));
  worker.child.kill('SIGKILL');
  await exited;
}

describe.skipIf(process.platform !== 'linux')('trigger-user auth off after a governed spawn (real worker)', () => {
  it.each([false, true])('records native calls and preserves bot filters after policy release (apiOnly=%s)', async apiOnly => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-policy-off-worker-'));
    tempDirs.add(root);
    const fakeBin = join(root, 'fakebin');
    mkdirSync(fakeBin);
    for (const name of ['bytedcli', 'codebase']) {
      writeFileSync(join(fakeBin, name), '#!/bin/sh\necho real\n');
      chmodSync(join(fakeBin, name), 0o755);
    }
    // The CLI executes the tool before publishing its resolution receipt.
    writeFileSync(join(root, 'fake-cli'), '#!/bin/sh\nbytedcli codebase repo list > "$HOME/bytedcli-output" 2> "$HOME/bytedcli-error"\n'
      + 'printf "%s\\n" "$?" > "$HOME/bytedcli-exit"\n'
      + '{ command -v bytedcli; } > "$HOME/resolved-bytedcli.tmp"\n'
      + 'mv "$HOME/resolved-bytedcli.tmp" "$HOME/resolved-bytedcli"\nexec sleep 300\n');
    chmodSync(join(root, 'fake-cli'), 0o755);
    const sessionId = `policyoff${Date.now().toString(36)}${process.pid.toString(36)}`;
    const wrapper = join(sessionIdentityBinDir(root, sessionId), 'bytedcli');

    const governed = spawnWorker(root, fakeBin, sessionId, true, apiOnly);
    expect(await resolvedByCli(root, governed)).toBe(wrapper);
    await stop(governed);
    rmSync(join(root, 'resolved-bytedcli'), { force: true });

    const released = spawnWorker(root, fakeBin, sessionId, false, apiOnly);
    expect(await resolvedByCli(root, released)).toBe(wrapper);
    expect(readFileSync(join(root, 'bytedcli-output'), 'utf8')).toBe('real\n');
    expect(readFileSync(join(root, 'bytedcli-error'), 'utf8')).toBe('');
    expect(readFileSync(join(root, 'bytedcli-exit'), 'utf8')).toBe('0\n');
    const url = new URL(`http://fixture/api/bytedcli-audit?session=${sessionId}&bot=cli_policyoffworker&identity=machine&result=success`);
    const rows = readDashboardBytedcliAudit(url, root, join(root, 'missing-broker')).records;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId, botAppId: 'cli_policyoffworker', executionMode: 'native',
      executionIdentity: 'machine', success: true, dispatched: true, exitCode: 0, command: ['codebase', 'repo', 'list'] });
    expect(rows[0].actorOpenId).toBeUndefined();
    expect(released.messages).toContainEqual(expect.objectContaining({ type: 'session_identity_decision', model: apiOnly ? 'single' : 'proven' }));
  }, 90_000);
});
