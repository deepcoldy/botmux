import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import {
  pluginSupervisorDir,
  pluginSupervisorSwapJournalPath,
  readPluginSupervisorDesired,
  type PluginSupervisorDesired,
} from './supervisor-store.js';

/** Presence means a compile-mode handoff has not completely resumed its original
 * running set. The journal itself uses the desired-state schema so specs and
 * per-service operator intent receive the same strict validation. */
export function readStandalonePluginSupervisorSwapJournal(): PluginSupervisorDesired | undefined {
  const path = pluginSupervisorSwapJournalPath();
  return existsSync(path) ? readPluginSupervisorDesired(path) : undefined;
}

/** Must be called under the plugin lifecycle lock BEFORE any handoff stop. */
export function writeStandalonePluginSupervisorSwapJournal(journal: PluginSupervisorDesired): void {
  mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(pluginSupervisorSwapJournalPath(), JSON.stringify(journal), {
    mode: 0o600, durable: true, followTargetSymlink: false,
  });
}

export function clearStandalonePluginSupervisorSwapJournal(): void {
  rmSync(pluginSupervisorSwapJournalPath(), { force: true });
}
