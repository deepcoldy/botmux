import { readlinkSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { CliRuntimeSnapshot } from '../adapters/cli/runtime.js';
import type { RuntimeIdentity } from '../services/session-contract.js';
import { readDarwinCodexChildThread } from '../services/codex-app-process-attestation.js';
import { readCodexLiveSessionId } from '../services/codex-transcript.js';
import { darwinReadExecutableImage, darwinReadProcessArgsAndEnv, darwinReadProcessStartIdentity } from '../utils/darwin-libproc.js';
import { readProcessStartIdentity } from '../utils/process-identity.js';
import { CODEX_LEAF_SEARCH_DEPTH, findLaunchedCliPid, isNonInteractiveCodexArgv, processExecutableArgvSlots, readCmdline, readCwd } from './session-discovery.js';

/** Upgrade only a surviving configured Node launcher's observation, not a
 * restarted conversation that merely reuses its native session id. */
export function survivingConfiguredCodexLeaf(
  runtime: CliRuntimeSnapshot | undefined,
  launcher: RuntimeIdentity | undefined,
  leaf: RuntimeIdentity | undefined,
  workerPid: number | undefined,
): boolean {
  const darwin = process.platform === 'darwin';
  if ((!darwin && process.platform !== 'linux') || !runtime || !workerPid
    || launcher?.proof !== 'process_start' || leaf?.proof !== 'process_start'
    || launcher.backend !== leaf.backend || !leaf.nativeSessionId
    || launcher.nativeSessionId !== leaf.nativeSessionId
    || launcher.nativeGeneration !== undefined || leaf.nativeGeneration !== undefined) return false;
  const entry = launcher.configuredExecutable;
  if (entry && entry.entry !== runtime.executable) return false;
  // The official command is always bare. Only the path frozen at spawn can
  // identify its npm script; the replacement worker may have a different PATH.
  const official = runtime.source === 'official';
  if (!official && runtime.source !== 'configured') return false;
  if (official && (runtime.executable !== 'codex' || !entry?.resolved || !isAbsolute(entry.resolved))) return false;
  // The persisted macOS lstart includes colons and only has second precision.
  const physical = darwin ? /^([1-9]\d*):(.+)$/ : /^([1-9]\d*):(\d+)$/;
  const old = physical.exec(launcher.physicalId);
  const next = physical.exec(leaf.physicalId);
  if (!old || !next || old[1] === next[1]) return false;
  const root = Number(old[1]); const native = Number(next[1]);
  const stable = () => readProcessStartIdentity(root) === old[2]
    && readProcessStartIdentity(native) === next[2];
  try {
    if (!stable()) return false;
    const workerStart = darwin ? darwinReadProcessStartIdentity(workerPid) : readProcessStartIdentity(workerPid);
    if (!workerStart || (!darwin && BigInt(next[2]) >= BigInt(workerStart))) return false;
    // A directly exec'd shebang script owns comm on older Node, while newer
    // Node may use MainThread. Only the kernel executable image identifies the
    // interpreter consistently; comm must not decide which argv slots we trust.
    const executableName = (pid: number) => basename(readlinkSync(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '');
    const runner = darwin ? darwinReadExecutableImage(root) : undefined;
    if (darwin && !runner) return false;
    const rootInterpreter = runner ? basename(runner.path) : executableName(root);
    if (!['node', 'nodejs'].includes(rootInterpreter)
      || (!darwin && executableName(native) !== 'codex')) return false;
    const configured = realpathSync(entry?.resolved ?? runtime.executable);
    const argv = darwin ? darwinReadProcessArgsAndEnv(root)?.argv : readCmdline(root, { exact: true });
    if (!argv) return false;
    const scriptOwned = processExecutableArgvSlots(rootInterpreter, argv).slice(darwin || official ? 1 : 0)
      .some(path => {
        try {
          const cwd = isAbsolute(path) ? undefined : readCwd(root);
          if (!isAbsolute(path) && !cwd) return false;
          return realpathSync(cwd ? join(cwd, path) : path) === configured;
        } catch { return false; }
      });
    if (!scriptOwned) return false;
    if (runner) {
      // Compare the kernel's microsecond timestamps, including within a single
      // lstart second. A replacement launched by the new worker cannot qualify.
      const sid = readDarwinCodexChildThread(runner, (engine, args) =>
        engine.pid === native && !isNonInteractiveCodexArgv(args)
        && BigInt(engine.procStart.replace('.', '')) < BigInt(workerStart.replace('.', '')), readCodexLiveSessionId);
      return sid === leaf.nativeSessionId && stable() && darwinReadProcessStartIdentity(workerPid) === workerStart;
    }
    return findLaunchedCliPid(root, 'codex', CODEX_LEAF_SEARCH_DEPTH, { rejectAmbiguousMatches: official }) === native
      && readCodexLiveSessionId(native) === leaf.nativeSessionId && stable();
  } catch { return false; }
}
