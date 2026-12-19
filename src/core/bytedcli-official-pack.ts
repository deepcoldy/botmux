import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { BytedcliBrokerError } from './bytedcli-broker-process.js';
import { bytedcliContentOffset } from './bytedcli-command-path.js';
import { snapshotBytedcliTrustedFiles } from './bytedcli-runtime-integrity.js';

export interface BytedcliTrustedOfficialPackRuntime {
  readonly executable: string;
  readonly protectedPaths: readonly string[];
  readonly stillCurrent: () => boolean;
}

/** These native roots enter the official-pack overlay even when the leaf
 * subsequently hands execution back to bytedcli (including IAM check-only). */
const roots: ReadonlySet<string> = new Set(['quota', 'app-info', 'duty', 'keel', 'bytetree', 'iam', 'cloud-approval', 'eventbridge']);
export function selectBytedcliOfficialPackRuntime(argv: readonly string[], runtime?: BytedcliTrustedOfficialPackRuntime): BytedcliTrustedOfficialPackRuntime | undefined {
  if (!roots.has(argv[bytedcliContentOffset(argv)] ?? '')) return undefined;
  if (!runtime || !runtime.stillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
  return runtime;
}

/** Inspect preinstalled code only. Never run npm or mount a dependency HOME. */
export function discoverBytedcliOfficialPackRuntime(candidate: string): BytedcliTrustedOfficialPackRuntime | undefined {
  try {
    if (!isAbsolute(candidate) || resolve(candidate) !== candidate) return undefined;
    const executable = realpathSync(candidate); accessSync(executable, constants.X_OK);
    const stat = statSync(executable);
    if (!stat.isFile() || stat.mode & 0o022 || stat.nlink !== 1
      || process.getuid && stat.uid !== 0 && stat.uid !== process.getuid()) return undefined;
    const snapshot = snapshotBytedcliTrustedFiles([candidate, executable]);
    return Object.freeze({ executable, protectedPaths: snapshot.protectedPaths, stillCurrent: () => {
      try { return realpathSync(candidate) === executable && snapshot.stillCurrent(); } catch { return false; }
    } });
  } catch { return undefined; }
}
