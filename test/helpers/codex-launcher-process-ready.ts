import { spawn, type ChildProcess } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { CODEX_LEAF_SEARCH_DEPTH, findLaunchedCliPid } from '../../src/core/session-discovery.js';
import { readCodexLiveSessionId } from '../../src/services/codex-transcript.js';
import { readProcessStartIdentity } from '../../src/utils/process-identity.js';
import { killProcessTree } from './process-tree.js';

/** Wait for the real process evidence used by configured Codex recovery tests.
 * A pid file proves only that the launcher wrote a number: on a loaded runner
 * the child may not have exec'd or exposed its inherited rollout fd yet. */
export async function waitForCodexLauncherProcessReady(
  rootPid: number,
  leafPid: number,
  nativeSessionId: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let diagnostic = 'not probed';
  for (;;) {
    const rootStart = readProcessStartIdentity(rootPid);
    const leafStart = readProcessStartIdentity(leafPid);
    let executable: string | undefined;
    try { executable = basename(readlinkSync(`/proc/${leafPid}/exe`)).replace(/ \(deleted\)$/, ''); } catch {}
    const discovered = findLaunchedCliPid(rootPid, 'codex', CODEX_LEAF_SEARCH_DEPTH);
    const liveSessionId = readCodexLiveSessionId(leafPid);
    diagnostic = `rootStart=${rootStart}, leafStart=${leafStart}, executable=${executable}, discovered=${discovered}, liveSessionId=${liveSessionId}`;
    if (rootStart && leafStart && executable === 'codex' && discovered === leafPid && liveSessionId === nativeSessionId) return;
    if (Date.now() >= deadline) throw new Error(`Codex launcher process evidence not ready after ${timeoutMs}ms: ${diagnostic}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** The recovery contract requires a replacement worker newer than the native
 * leaf. Do not rely on a fixed sleep crossing the kernel's start-time tick:
 * retry until /proc exposes a worker start token strictly after the leaf's. */
export async function spawnSleepWorkerAfter(
  leafStart: string,
  children: ChildProcess[],
  timeoutMs = 4_000,
): Promise<ChildProcess> {
  const deadline = Date.now() + timeoutMs;
  let workerStart: string | undefined;
  for (;;) {
    const worker = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
    children.push(worker);
    await new Promise(resolve => setTimeout(resolve, 25));
    workerStart = readProcessStartIdentity(worker.pid!);
    if (workerStart && BigInt(workerStart) > BigInt(leafStart)) return worker;
    await killProcessTree(worker);
    const index = children.indexOf(worker);
    if (index >= 0) children.splice(index, 1);
    if (Date.now() >= deadline) {
      throw new Error(`Replacement worker did not start after leaf ${leafStart} within ${timeoutMs}ms (last ${workerStart})`);
    }
  }
}
