import { withPluginServiceLock } from './service-manager.js';
import { isAotBinary, isStandaloneBinary } from '../self-spawn.js';
import { readBinaryCompileMode } from '../compile-mode.js';
import { readPluginSupervisorDesired, readPluginSupervisorResult, readPluginSupervisorState } from './supervisor-store.js';
import { changePluginService, pluginSupervisorAlive, shutdownPluginSupervisor } from './supervisor-client.js';
import type { PluginServiceSpec } from './supervisor-store.js';

/** Stop the old compile-mode host BEFORE its executable is replaced, then
 * restore exactly the services that are still intended to run. The resume
 * closure is idempotent and also used when activation rolls back. */
export async function prepareStandalonePluginSupervisorSwap(): Promise<() => Promise<void>> {
  if (!readPluginSupervisorResult()) return async () => {};
  let running: Array<readonly [string, PluginServiceSpec]> = [];
  let resumeRevision = '';
  let resumed = false;
  const resume = async () => {
    if (resumed) return;
    resumed = true;
    await withPluginServiceLock(async () => {
      // A manual stop/uninstall/update during the swap changes the desired
      // revision. Newer operator intent supersedes this old running snapshot;
      // otherwise a delayed resume would resurrect a deliberately stopped row.
      if (resumeRevision && readPluginSupervisorDesired().revision !== resumeRevision) return;
      const errors: string[] = [];
      for (const [id, spec] of running) {
        try { await changePluginService(id, 'start', spec); }
        catch (error) { errors.push(`${id}:${error instanceof Error ? error.message : String(error)}`); }
      }
      if (errors.length > 0) throw new Error(`plugin_supervisor_resume_failed:${errors.join(';')}`);
    });
  };
  try {
    await withPluginServiceLock(async () => {
      running = Object.entries(readPluginSupervisorDesired().services)
        .filter(([, item]) => item.running)
        .map(([id, item]) => [id, item.spec] as const);
      await shutdownPluginSupervisor();
    });
  } catch (error) {
    // A half-stopped host must not turn a failed update into an unexplained
    // plugin outage. Restore what the current revision still intends, while
    // retaining the original update error.
    resumeRevision = readPluginSupervisorDesired().revision;
    try { await resume(); } catch { /* the update error below includes both states */ }
    throw error;
  }
  resumeRevision = readPluginSupervisorDesired().revision;
  return resume;
}

/** Complete the FIRST JIT→AOT rollout from the post-swap probe itself. The
 * released old updater cannot know the new handoff, but it already executes
 * the new binary with BOTMUX_INSTALL_PROBE=1 after replacement. A pre-swap
 * candidate probe has a different path and must not touch the live host. */
export async function completeStandalonePluginSupervisorSwapAfterInstallProbe(): Promise<void> {
  if (process.env.BOTMUX_INSTALL_PROBE !== '1' || !isStandaloneBinary()) return;
  const state = readPluginSupervisorState();
  if (!state || state.supervisorEntry !== process.execPath || !pluginSupervisorAlive()) return;
  if (process.platform === 'linux' && state.supervisorPid > 1) {
    // The running inode is authoritative even after the installed pathname was
    // atomically replaced. Same-mode updates need no plugin interruption.
    let runningMode: ReturnType<typeof readBinaryCompileMode> = null;
    try { runningMode = readBinaryCompileMode(`/proc/${state.supervisorPid}/exe`); }
    catch {
      // The owner can exit between the liveness and inode reads. That is not an
      // update failure; an already-gone host needs no further handoff.
      if (!pluginSupervisorAlive()) return;
    }
    if (runningMode && (runningMode === 'aot') === isAotBinary()) return;
  }
  const resume = await prepareStandalonePluginSupervisorSwap();
  await resume();
}
