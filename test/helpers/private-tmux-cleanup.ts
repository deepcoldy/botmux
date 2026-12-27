import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  drainSocketWriters,
  killPrivateTmuxServerSettled,
} from '../../scripts/test-process-reaper.mjs';
import { preferredManagedTmuxSocket } from '../../src/adapters/backend/tmux-socket.js';

export interface PrivateTmuxKillResult {
  ok: boolean;
  killServerStatus: number | null;
  killServerError?: unknown;
  tmuxFailed: unknown[];
}

export type KillPrivateTmuxServerFn = (
  tmux: string,
  socket: string,
  options?: { env?: NodeJS.ProcessEnv; registryRoot?: string; close?: boolean },
) => PrivateTmuxKillResult;

/**
 * Stop every private tmux server under `tmuxRoot` and remove `tmuxRoot` ONLY
 * when every started server is provably dead and no pending start intent can
 * still bind a socket under it.
 *
 * Distinguishes a never-started socket (absent before kill and zero
 * `tmuxFailed`, with no pending fence intent) from a live or unverifiable
 * server: the default kill goes through `killPrivateTmuxServerSettled`, which
 * waits out a `pending` intent whose server has not bound yet. If the reaper
 * reports `tmuxFailed` (including `startup_unsettled`/`inspection_unknown`) or
 * an existing socket cannot be proven dead, `tmuxRoot` is kept intact for
 * diagnostics and outer-fence reaping, and the failure messages are returned so
 * the caller can fail teardown loudly instead of detaching a live tmux server
 * from its deleted socket directory.
 */
export function cleanupPrivateTmuxRoot(
  tmuxRoot: string,
  env: NodeJS.ProcessEnv,
  socketNames: readonly string[] = ['default', 'botmux'],
  deps: {
    killServer?: KillPrivateTmuxServerFn;
    exists?: (path: string) => boolean;
    removeDir?: (path: string) => void;
    /**
     * Fence registry root (dirname of BOTMUX_TMUX_SERVER_LOG). When the caller's
     * env was filtered (e.g. integration fixtures strip BOTMUX_* keys), passing
     * this keeps killPrivateTmuxServerSettled on its settled/reconcile path
     * instead of returning after the first kill pass.
     */
    registryRoot?: string;
  } = {},
): string[] {
  const killServer = deps.killServer ?? killPrivateTmuxServerSettled;
  const exists = deps.exists ?? existsSync;
  const removeDir = deps.removeDir ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));
  const uid = process.getuid?.() ?? 0;
  const managed = preferredManagedTmuxSocket(env);
  const candidates = new Set<string>([...socketNames, ...(managed ? [managed] : [])]);
  const failures: string[] = [];
  const sockets: string[] = [];
  const registryRoot = deps.registryRoot
    ?? (env.BOTMUX_TMUX_SERVER_LOG ? dirname(env.BOTMUX_TMUX_SERVER_LOG) : undefined);

  for (const sockName of candidates) {
    const socket = join(tmuxRoot, `tmux-${uid}`, sockName);
    sockets.push(socket);
    const existedBefore = exists(socket);
    const result = killServer('tmux', socket, {
      env,
      close: true,
      ...(registryRoot ? { registryRoot } : {}),
    });
    const unproven = result.tmuxFailed.length > 0 || (existedBefore && !result.ok);
    if (unproven) {
      failures.push(
        `private tmux server not proven dead (${socket}): status=${result.killServerStatus} error=${String(result.killServerError ?? '')} failed=${JSON.stringify(result.tmuxFailed)}`,
      );
    }
  }

  // Drain writer rejection evidence from the durable registry closing markers.
  // The markers live in registryRoot and survive removal of tmuxRoot, so a
  // late shim writer after this point is rejected without starting a server;
  // any rejection observed here fails closed and preserves tmuxRoot.
  if (failures.length === 0 && registryRoot) {
    for (const socket of sockets) {
      const drained = drainSocketWriters(registryRoot, socket);
      if (!drained.ok) {
        failures.push(`private tmux writer lock could not be drained (${socket}): ${drained.reason}`);
        continue;
      }
      if (drained.rejections.length > 0) {
        failures.push(`late tmux writer rejected after closing (${socket}): ${drained.rejections.join('; ')}`);
      }
    }
  }

  if (failures.length === 0 && exists(tmuxRoot)) {
    removeDir(tmuxRoot);
  }
  return failures;
}
