import { readlinkSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { CliRuntimeSnapshot } from '../adapters/cli/runtime.js';
import type { RuntimeIdentity } from '../services/session-contract.js';
import { readCodexLiveSessionId } from '../services/codex-transcript.js';
import { readProcessStartIdentity } from '../utils/process-identity.js';
import { CODEX_LEAF_SEARCH_DEPTH, findLaunchedCliPid, processExecutableArgvSlots, readCmdline, readComm } from './session-discovery.js';

/** Upgrade only a surviving configured Node launcher's observation, not a
 * restarted conversation that merely reuses its native session id. */
export function survivingConfiguredCodexLeaf(
  runtime: CliRuntimeSnapshot | undefined,
  launcher: RuntimeIdentity | undefined,
  leaf: RuntimeIdentity | undefined,
  workerPid: number | undefined,
): boolean {
  if (process.platform !== 'linux' || runtime?.source !== 'configured' || !workerPid
    || launcher?.proof !== 'process_start' || leaf?.proof !== 'process_start'
    || launcher.backend !== leaf.backend || !leaf.nativeSessionId
    || launcher.nativeSessionId !== leaf.nativeSessionId
    || launcher.nativeGeneration !== undefined || leaf.nativeGeneration !== undefined) return false;
  const old = /^([1-9]\d*):(\d+)$/.exec(launcher.physicalId);
  const next = /^([1-9]\d*):(\d+)$/.exec(leaf.physicalId);
  if (!old || !next || old[1] === next[1]) return false;
  const root = Number(old[1]); const native = Number(next[1]);
  const stable = () => readProcessStartIdentity(root) === old[2]
    && readProcessStartIdentity(native) === next[2];
  try {
    const workerStart = readProcessStartIdentity(workerPid);
    if (!stable() || !workerStart || BigInt(next[2]) >= BigInt(workerStart)
      || !['node', 'nodejs'].includes(readComm(root) ?? '')
      || basename(readlinkSync(`/proc/${native}/exe`)) !== 'codex') return false;
    const configured = realpathSync(runtime.executable);
    const scriptOwned = processExecutableArgvSlots(readComm(root), readCmdline(root, { exact: true }))
      .some(path => { try { return realpathSync(path) === configured; } catch { return false; } });
    return scriptOwned && findLaunchedCliPid(root, 'codex', CODEX_LEAF_SEARCH_DEPTH) === native
      && readCodexLiveSessionId(native) === leaf.nativeSessionId && stable();
  } catch { return false; }
}
