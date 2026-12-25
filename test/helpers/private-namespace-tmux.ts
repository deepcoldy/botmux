import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { killPrivateTmuxServerSettled } from '../../scripts/test-process-reaper.mjs';

/** A fresh short tmux root and private registry for a worker launched inside a
 * private mount/PID namespace. Never reuse the outer file's root: an earlier
 * ordinary worker may have left a host-namespace server there, which cannot see
 * the namespace's scratch mount or pane launch files. */
export function privateNamespaceTmuxEnv(
  registryRoot: string,
  env: NodeJS.ProcessEnv,
): { tmuxRoot: string; env: NodeJS.ProcessEnv } {
  const tmuxRoot = mkdtempSync('/tmp/bmx-private-ns-');
  return {
    tmuxRoot,
    env: {
      ...env,
      TMUX_TMPDIR: tmuxRoot,
      BOTMUX_TMUX_SERVER_LOG: join(registryRoot, 'tmux-servers.tsv'),
      BOTMUX_TMUX_FENCE_NAMESPACE_PID: '1',
      TMUX: undefined,
      TMUX_PANE: undefined,
    },
  };
}

/** Stop every server started in the namespace, including ensure-tmux's
 * disposable bmx-probe-* socket, and settle its private registry before the
 * namespace exits. */
export function settlePrivateNamespaceTmux(
  tmuxRoot: string,
  registryRoot: string,
  env: NodeJS.ProcessEnv,
): void {
  const uidDir = join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`);
  if (existsSync(uidDir)) {
    for (const socketName of readdirSync(uidDir)) {
      const settled = killPrivateTmuxServerSettled('tmux', join(uidDir, socketName), {
        env, registryRoot,
      });
      if (!settled.ok || settled.tmuxFailed.length > 0) {
        throw new Error(`private namespace tmux cleanup failed: ${JSON.stringify(settled)}`);
      }
    }
  }
  rmSync(tmuxRoot, { recursive: true, force: true });
}
