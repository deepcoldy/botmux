import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { readFleetState } from '../../core/fleet-state-store.js';
import { pidAlive } from '../../core/fleet-supervisor.js';
import { classifyFleetOwnership } from '../host/fleet-owner.js';
import { probeShellPathEnv } from './external-runtime.js';
import type { ExternalRuntimeCandidate } from './runtime-service.js';

/**
 * Production `fleetOwner` resolver for the Electron shell.
 *
 * The runtime service only drives the LIVE fleet through the install that
 * actually started its supervisor. The durable record is
 * `~/.botmux/fleet-state.json` (`supervisorEntry` + `supervisorCommand`), and
 * `classifyFleetOwnership` reconstructs a drivable launcher for every supported
 * layout:
 *
 *   - the app's own bundled runtime            → `kind: 'app'` (exact anchor)
 *     or the reconstructed launcher sits inside `bundledRoot` → null
 *   - the install.sh / npm compiled binary     → `<home>/.botmux/bin/botmux`
 *   - an npm/pnpm global install or checkout   → `<root>/dist/cli.js` + interpreter
 *
 * The native shell host (`src/desktop/host/desktop-host.ts`) wires the same
 * classifier; the Electron bootstrap used to omit this seam, so a machine that
 * already ran the botmux CLI (the default install.sh layout puts a standalone
 * binary at `~/.botmux/bin/botmux`) made Desktop report
 * `检测到由其他 botmux 安装启动的运行时，无法定位它的启动方式。` with every
 * control disabled. When an owner is resolved the runtime service follows it
 * (state `running` / `runtimeManaged: true`) and routes start/stop/restart
 * through that install instead of replacing the fleet with the bundled runtime.
 */
export interface ElectronFleetOwnerDeps {
  /** `DesktopPaths.botmuxHome` — shared with the CLI (`~/.botmux`). */
  botmuxHome: string;
  /** Absolute path of the runtime the Electron shell bundles and runs. */
  bundledExecPath: string;
  /**
   * Root directory of the bundled runtime (`BundledRuntimeCandidate.root`,
   * e.g. `…/Botmux.app/Contents/Resources/runtime`). The packaged Electron
   * runtime is a node + dist layout: the supervisor records
   * `<root>/dist/index-supervisor.js` while `bundledExecPath` is
   * `<root>/dist/cli.js`, so the classifier's exact-anchor app check cannot
   * match the app's own fleet. Candidates reconstructed inside this root are
   * therefore treated as app-owned and resolved to null.
   */
  bundledRoot: string;
  /** Liveness probe for the recorded supervisor; production uses `kill(pid, 0)`. */
  pidAlive?: (pid: number) => boolean;
  /**
   * Repaired user-shell PATH attached to owner-routed spawns. Finder-launched
   * Electron apps inherit launchd's minimal PATH, but the restarted owner
   * supervisor must still find per-bot CLIs (claude/codex/…) via nvm/fnm/
   * homebrew. Defaults to the cached login-shell probe (darwin only).
   */
  pathEnv?: () => string | undefined;
  /** Version probe for a compiled-binary owner; injectable for tests. */
  probeVersion?: (binary: string) => string;
}

export function createElectronFleetOwner(
  deps: ElectronFleetOwnerDeps,
): () => ExternalRuntimeCandidate | null {
  const fleetStatePath = join(deps.botmuxHome, 'fleet-state.json');
  const isAlive = deps.pidAlive ?? pidAlive;
  const resolvePathEnv = deps.pathEnv ?? probeShellPathEnv;

  return () => {
    try {
      const ownership = classifyFleetOwnership(
        {
          bundledExecPath: deps.bundledExecPath,
          readState: () => {
            // readFleetState is already fail-soft for unparseable JSON; the
            // exists guard keeps the absent-file case explicit and avoids the
            // lock/parse path on every 5s state poll.
            if (!existsSync(fleetStatePath)) return null;
            try {
              return readFleetState(fleetStatePath);
            } catch {
              // A transient read failure must not break state polling; fall
              // through to the legacy unmanaged signal instead of throwing.
              return null;
            }
          },
          pidAlive: isAlive,
          ...(deps.probeVersion ? { probeVersion: deps.probeVersion } : {}),
        },
      );

      if (ownership.kind !== 'external') {
        // 'none' (no live record), 'app' (the exact bundled anchor owns the
        // fleet — runtime-service's own ownership check handles that path) and
        // 'unknown-external' (launcher cannot be reconstructed — keep the legacy
        // degraded/takeover signal).
        return null;
      }
      const owner = ownership.runtime;
      if (
        isInsidePath(owner.root, deps.bundledRoot)
        || isInsidePath(owner.cliPath, deps.bundledRoot)
        || (owner.binPath && isInsidePath(owner.binPath, deps.bundledRoot))
      ) {
        // The classifier reconstructed the APP'S OWN bundled runtime as an
        // "external" candidate: in the packaged node + dist layout the
        // supervisor entry is <root>/dist/index-supervisor.js whereas the
        // anchor is <root>/dist/cli.js, so the exact-anchor app test misses.
        // Returning null routes actions through the bundled command builder
        // (0-bot `--allow-empty`, loopback host env, bundled node PATH) and
        // keeps the state path on runtime-service's root-prefix ownership.
        return null;
      }
      // The classifier reconstructs the launcher from the fleet record but does
      // not know the GUI process's PATH. Attach the shell PATH repair exactly
      // like bundled-runtime spawns get it; an explicit candidate pathEnv wins.
      if (owner.pathEnv) return owner;
      const pathEnv = resolvePathEnv();
      return pathEnv ? { ...owner, pathEnv } : owner;
    } catch (error) {
      // This resolver runs on the 5s state poll and on IPC/tray action paths;
      // a synchronous fs/probe failure must not break polling or become an
      // unhandled rejection on the fire-and-forget tray path. Fall back to the
      // legacy unmanaged/takeover signal.
      console.warn('[desktop] fleet owner resolution failed; falling back to legacy ownership:', error);
      return null;
    }
  };
}

/** Path-boundary containment so a sibling like `runtime-old` never matches. */
function isInsidePath(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const base = parent.endsWith(sep) ? parent.slice(0, -sep.length) : parent;
  return child === base || child.startsWith(base + sep);
}
