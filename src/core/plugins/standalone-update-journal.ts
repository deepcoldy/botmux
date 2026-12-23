import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import {
  pluginSupervisorDir,
  pluginSupervisorSwapJournalPath,
  readPluginSupervisorDesired,
  type PluginSupervisorDesired,
} from './supervisor-store.js';
import { isLinuxZombie, readFleetDurableProcessIdentity } from '../../utils/process-identity.js';
import { pidNotProvablyGone } from '../../utils/process-alive.js';

export interface StandalonePluginSupervisorSwapJournal extends PluginSupervisorDesired {
  /** A synchronous updater has not yet accepted or rolled back its candidate. */
  phase?: 'activation';
  owner?: { pid: number; processStart: string };
}

export type StandalonePluginSupervisorSwapOwnerStatus = 'active' | 'dead' | 'unknown';

/** Presence means a compile-mode handoff has not completely resumed its original
 * running set. The journal itself uses the desired-state schema so specs and
 * per-service operator intent receive the same strict validation. */
export function readStandalonePluginSupervisorSwapJournal(): StandalonePluginSupervisorSwapJournal | undefined {
  const path = pluginSupervisorSwapJournalPath();
  if (!existsSync(path)) return undefined;
  const journal = readPluginSupervisorDesired(path) as StandalonePluginSupervisorSwapJournal;
  if (journal.phase === undefined && journal.owner === undefined) return journal;
  if (journal.phase !== 'activation' || !journal.owner
    || !Number.isSafeInteger(journal.owner.pid) || journal.owner.pid <= 1
    || typeof journal.owner.processStart !== 'string' || !journal.owner.processStart) {
    throw new Error('plugin_supervisor_invalid_swap_journal');
  }
  return journal;
}

/** A live PID with a different birth is a recycled PID, not an active owner.
 * Missing identity on a still-live PID stays unknown and blocks adoption. */
export function standalonePluginSupervisorSwapOwnerStatus(
  journal: StandalonePluginSupervisorSwapJournal,
): StandalonePluginSupervisorSwapOwnerStatus {
  if (journal.phase !== 'activation') return 'dead';
  const owner = journal.owner!;
  const gone = () => !pidNotProvablyGone(owner.pid) || isLinuxZombie(owner.pid);
  if (gone()) return 'dead';
  const current = readFleetDurableProcessIdentity(owner.pid, owner.processStart);
  if (current && current !== owner.processStart) return 'dead';
  if (gone()) return 'dead';
  return current === owner.processStart ? 'active' : 'unknown';
}

/** Must be called under the plugin lifecycle lock BEFORE any handoff stop. */
export function writeStandalonePluginSupervisorSwapJournal(journal: StandalonePluginSupervisorSwapJournal): void {
  mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(pluginSupervisorSwapJournalPath(), JSON.stringify(journal), {
    mode: 0o600, durable: true, followTargetSymlink: false,
  });
}

export function clearStandalonePluginSupervisorSwapJournal(): void {
  rmSync(pluginSupervisorSwapJournalPath(), { force: true });
}
