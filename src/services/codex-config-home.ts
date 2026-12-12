import { resolve } from 'node:path';
import { normalizeCliConfigDir } from '../core/cli-config-dir.js';
import { expandHomePath } from '../utils/working-dir.js';

export interface CodexConfigHomeLaunch {
  cliId?: string;
  cliConfigDir?: string;
  codexProfileHome?: string;
  codexInstancePool?: unknown;
  cliInstanceBinding?: unknown;
  codexAuthSync?: string;
  sandbox?: boolean | string;
  readIsolation?: boolean;
  wrapperCli?: string;
  cliLaunchMode?: string;
  existingAppServer?: unknown;
  existingAppServerEndpoint?: string;
  adoptMode?: boolean;
  backendType?: string;
}

function hasCompetingInstanceBinding(binding: unknown): boolean {
  if (!binding) return false;
  // A `legacy` migration binding is back-filled for an already-frozen historical
  // Codex session rather than allocating a separate pool/goal home; it must not
  // lock that session out of its own frozen `cliConfigDir`.
  if (typeof binding === 'object' && (binding as { source?: unknown }).source === 'legacy') {
    return false;
  }
  return true;
}

/** A managed local Codex directory is launch identity, never an env overlay.
 * Competing home owners must be rejected rather than silently taking priority. */
export function validateCodexConfigHome(cfg: CodexConfigHomeLaunch): string | undefined {
  if (cfg.cliId !== 'codex') return undefined;
  const dir = normalizeCliConfigDir(cfg.cliConfigDir);
  if (!dir) return undefined;
  // Embedded NUL/CR/LF cannot be carried through CODEX_HOME or a child env
  // line protocol; fail the launch clearly instead of routing to a corrupt root.
  if (/[\0\r\n]/.test(dir)) {
    throw new Error('Codex cliConfigDir contains unsupported control characters');
  }
  if (cfg.codexInstancePool || hasCompetingInstanceBinding(cfg.cliInstanceBinding) || cfg.codexAuthSync === 'isolated'
      || (cfg.sandbox && cfg.sandbox !== 'off') || cfg.readIsolation
      || cfg.wrapperCli || cfg.cliLaunchMode || cfg.existingAppServer
      || cfg.existingAppServerEndpoint || cfg.adoptMode
      || (cfg.backendType && !['pty', 'tmux'].includes(cfg.backendType))) {
    throw new Error('Codex cliConfigDir requires managed local pty/tmux without another home owner, sandbox or external launcher');
  }
  const home = resolve(expandHomePath(dir));
  if (cfg.codexProfileHome && resolve(cfg.codexProfileHome) !== home) {
    throw new Error('Codex cliConfigDir does not match the frozen profile home');
  }
  return home;
}
