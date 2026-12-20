/**
 * Real Linux bwrap regression for runtime-plugin launch wrappers.
 *
 * The Python process only emulates the long-lived CLI's lifetime and comm. It
 * never reports a trusted PID: the test discovers the leaf from the outer
 * bwrap's host /proc subtree through the production BFS. The turn snapshot is
 * taken before either tool process exists, matching daemon dispatch.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  attestCurrentExecutionLoopbackPeer,
  snapshotProcessIdentities,
} from '../src/core/current-actor-attestation.js';
import { readProcStart } from '../src/core/loopback-peer-process.js';
import { CODEX_LEAF_SEARCH_DEPTH, findLaunchedCliPid } from '../src/core/session-discovery.js';
import { hostBwrap, hostBwrapLaunch } from './helpers/host-bwrap.js';

function bwrapUsable(): boolean {
  if (process.platform !== 'linux' || !existsSync(PYTHON_BIN)) return false;
  try {
    const probe = spawnSync(...hostBwrapLaunch([
      '--unshare-pid', '--proc', '/proc', '--dev-bind', '/', '/', '--die-with-parent',
      '--', PYTHON_BIN, '-c', 'import ctypes, subprocess',
    ]), { timeout: 10_000 });
    return probe.status === 0;
  } catch {
    return false;
  }
}

const PYTHON_BIN = '/usr/bin/python3';

const PYTHON = [
  'import ctypes, os, subprocess, sys, time',
  'root, cli_comm = sys.argv[1], sys.argv[2]',
  'ctypes.CDLL(None).prctl(15, cli_comm.encode(), 0, 0, 0)',
  'old_go = os.path.join(root, "old-go")',
  'new_go = os.path.join(root, "new-go")',
  'old_shell = "while [ ! -f \\"$1\\" ]; do sleep 0.02; done; sleep 30"',
  '# This shell is already present at turn snapshot time. After the snapshot it',
  '# spawns a NEW child, which must remain rejected as an old-turn descendant.',
  'old = subprocess.Popen(["/bin/sh", "-c", old_shell, "old-turn-shell", old_go])',
  'open(os.path.join(root, "ready"), "w").write("ready")',
  'while not os.path.exists(new_go):',
  '    time.sleep(0.02)',
  'new_tool = subprocess.Popen(["/bin/sleep", "30"])',
  'open(os.path.join(root, "new-ready"), "w").write(str(new_tool.pid))',
  'while True:',
  '    time.sleep(1)',
].join('\n');

function readStat(pid: number): { ppid: number; comm: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const comm = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    // fields[0] is state; fields[1] is ppid.
    return { ppid: Number(fields[1]), comm };
  } catch {
    return undefined;
  }
}

function children(pid: number): number[] {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
      .trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

function descendants(root: number): number[] {
  const result: number[] = [];
  const queue = [root];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of children(pid)) {
      result.push(child);
      queue.push(child);
    }
  }
  return result;
}

function cmdline(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = read();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}${lastError ? `: ${String(lastError)}` : ''}`);
}

function killProcessTree(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

describe.skipIf(!bwrapUsable())('runtime-plugin bwrap CLI leaf attestation', () => {
  it.each([
    { cliId: 'antigravity' as const, comm: 'agy' },
    { cliId: 'claude-code' as const, comm: 'claude' },
  ])('roots $cliId at the discovered leaf, not the outer bwrap', async ({ cliId, comm }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-runtime-plugin-leaf-'));
    let bwrap: ChildProcess | undefined;
    let orphan: ChildProcess | undefined;
    let stderr = '';
    try {
      bwrap = spawn(...hostBwrapLaunch([
        '--dev-bind', '/', '/',
        '--unshare-pid', '--proc', '/proc', '--die-with-parent',
        '--', PYTHON_BIN, '-c', PYTHON, root, comm,
      ]), {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      bwrap.stderr?.on('data', chunk => { stderr += String(chunk); });
      if (!bwrap.pid) throw new Error('bwrap did not start');
      const outerPid = bwrap.pid;

      await waitFor(() => existsSync(join(root, 'ready')) ? true : undefined, 'emulated CLI ready');
      const leafPid = await waitFor(() => {
        const found = findLaunchedCliPid(outerPid, cliId, CODEX_LEAF_SEARCH_DEPTH, {
          rejectAmbiguousMatches: true,
        });
        return found ?? undefined;
      }, `${cliId} leaf discovery`);
      const oldShellPid = await waitFor(() => descendants(outerPid)
        .find(pid => cmdline(pid).includes(join(root, 'old-go')) && readStat(pid)?.comm === 'sh'),
      'preexisting old-turn shell');

      // The snapshot is the daemon's pre-dispatch process identity set. Both
      // the CLI leaf and the old shell are therefore marked pre-existing.
      const snapshot = await waitFor(() => {
        const value = snapshotProcessIdentities(outerPid);
        return value && value.length > 0 ? value : undefined;
      }, 'turn process snapshot');
      if (!snapshot.some(identity => identity.startsWith(`${leafPid}:`))) {
        throw new Error(`leaf ${leafPid} missing from snapshot`);
      }
      if (!snapshot.some(identity => identity.startsWith(`${oldShellPid}:`))) {
        throw new Error(`old shell ${oldShellPid} missing from snapshot`);
      }

      writeFileSync(join(root, 'old-go'), '1');
      const oldToolPid = await waitFor(() => children(oldShellPid).find(pid =>
        readStat(pid)?.comm === 'sleep' && cmdline(pid).includes('30')),
      'new child of old-turn shell');

      writeFileSync(join(root, 'new-go'), '1');
      await waitFor(() => existsSync(join(root, 'new-ready')) ? true : undefined, 'current-turn tool spawn');
      const currentToolPid = await waitFor(() => children(leafPid).find(pid =>
        readStat(pid)?.comm === 'sleep' && cmdline(pid).includes('30')),
      'current-turn tool child of CLI leaf');

      orphan = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
      if (!orphan.pid) throw new Error('orphan sleep did not start');

      const attest = (peerPid: number, trustedCliPid: number) => {
        const cliProcStart = readProcStart(trustedCliPid, '/proc');
        if (!cliProcStart) throw new Error(`root start unavailable for ${trustedCliPid}`);
        const reasons: string[] = [];
        const ds: any = {
          session: {
            sessionId: 'session-runtime-plugin-leaf', status: 'active', cliId,
            cliLaunchSnapshot: { cliId },
          },
          initConfig: {},
          larkAppId: 'cli_repro',
          chatId: 'oc_repro',
          worker: { pid: process.pid, connected: true, killed: false },
          workerGeneration: 1,
          localProcessAttestation: { workerGeneration: 1, cliPid: trustedCliPid, cliProcStart },
          managedTurnOrigin: {
            turnId: 'om_runtime_plugin_leaf', capability: 'cap_repro', callerOpenId: 'ou_repro',
            preexistingProcessIdentities: snapshot,
          },
        };
        const proof = attestCurrentExecutionLoopbackPeer({
          sessionId: ds.session.sessionId,
          peer: { pid: peerPid, procStart: readProcStart(peerPid, '/proc')! },
          findSession: () => ds,
          onRefusal: reason => reasons.push(reason),
        });
        return { verified: !!proof, reasons };
      };

      // Before the fix the worker publishes the outer bwrap. The walk reaches
      // the pre-existing CLI leaf first and refuses to cross it.
      const outerRoot = attest(currentToolPid, outerPid);
      expect(outerRoot.verified).toBe(false);
      expect(outerRoot.reasons.join(' ')).toContain('pre-existing');

      // Publishing the discovered host leaf + birth token makes the same tree
      // pass without removing --unshare-pid or relaxing the snapshot.
      const leafRoot = attest(currentToolPid, leafPid);
      expect(leafRoot.verified).toBe(true);
      expect(leafRoot.reasons).toEqual([]);

      const oldTurnChild = attest(oldToolPid, leafPid);
      expect(oldTurnChild.verified).toBe(false);
      expect(oldTurnChild.reasons.join(' ')).toContain('pre-existing');

      const outsideTree = attest(orphan.pid, leafPid);
      expect(outsideTree.verified).toBe(false);
    } finally {
      killProcessTree(orphan);
      killProcessTree(bwrap);
      rmSync(root, { recursive: true, force: true });
      if (stderr.trim()) process.stderr.write(`[bwrap stderr] ${stderr.slice(-2000)}\n`);
    }
  }, 45_000);
});
