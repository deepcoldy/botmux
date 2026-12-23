import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  assertHostedOAuthConfigsUnique,
  invalidateHostedOAuthTransportConfigs,
  retainHostedOAuthAppUnavailable,
  syncHostedOAuthTransports,
  type HostedOAuthConfig,
} from '../im/lark/hosted/hosted-oauth-client.js';
import {
  hostedOAuthAppMarked,
  hostedOAuthTransportFor,
} from '../utils/hosted-oauth-transport.js';

export type DashboardH5OAuthAuthority =
  | { ok: true; key: string }
  | { ok: false };

export interface ReconcileDashboardH5OAuthAuthorityOptions {
  appId: string;
  loadConfigs: () => readonly HostedOAuthConfig[];
  /** Test/deployment seam. Defaults to the canonical Botmux data directory. */
  dataDir?: string;
}

function authorityPath(dataDir: string, appId: string): string {
  const digest = createHash('sha256').update('botmux-dashboard-h5-hosted-v1\0').update(appId).digest('hex');
  return join(dataDir, 'dashboard-h5-hosted-oauth', `${digest}.json`);
}

/** Only a hosted tombstone is persisted. Its absence preserves legacy direct
 * H5 for installations that have never observed this app as hosted. */
function hostedTombstoneExists(path: string, appId: string): boolean {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid H5 hosted authority marker');
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || (parsed as Record<string, unknown>).version !== 1
    || (parsed as Record<string, unknown>).appId !== appId) {
    throw new Error('Invalid H5 hosted authority marker');
  }
  return true;
}

function markHosted(path: string, appId: string): void {
  if (hostedTombstoneExists(path, appId)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify({ version: 1, appId })}\n`, {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

function clearHosted(path: string, appId: string): void {
  if (!hostedTombstoneExists(path, appId)) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function unavailable(): DashboardH5OAuthAuthority {
  invalidateHostedOAuthTransportConfigs();
  return { ok: false };
}

function authorityKey(value: unknown): string {
  return createHash('sha256').update('botmux-dashboard-h5-authority-v1\0')
    .update(JSON.stringify(value)).digest('base64url');
}

const UNMANAGED_DIRECT_KEY = authorityKey({ mode: 'unmanaged-direct' });
const REMOVED_HOSTED_KEY = authorityKey({ mode: 'removed-hosted' });

/**
 * Resolve the current H5 credential authority under a per-app cross-process
 * lock. Loading bots.json inside the lock prevents a stale direct reader from
 * deleting a newer hosted tombstone after another Dashboard has observed it.
 */
export function reconcileDashboardH5OAuthAuthority(
  options: ReconcileDashboardH5OAuthAuthorityOptions,
): DashboardH5OAuthAuthority {
  const path = authorityPath(options.dataDir ?? resolveBotmuxDataDir(), options.appId);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return withFileLockSync(path, () => {
      let configs: readonly HostedOAuthConfig[];
      try {
        configs = options.loadConfigs();
      } catch {
        // A purely direct legacy H5 does not become unavailable merely because
        // an unrelated bots.json is temporarily unreadable. A known/persisted
        // hosted app, on the other hand, must never select direct on this error.
        if (hostedTombstoneExists(path, options.appId) || hostedOAuthAppMarked(options.appId)) {
          retainHostedOAuthAppUnavailable(options.appId);
          return unavailable();
        }
        invalidateHostedOAuthTransportConfigs();
        return { ok: true, key: UNMANAGED_DIRECT_KEY };
      }

      try {
        // This check must precede tombstone writes and every registry mutation:
        // [hosted,direct] and [direct,hosted] are both ambiguous, never last-win.
        assertHostedOAuthConfigsUnique(configs);
        const current = configs.find(config => config.larkAppId === options.appId);
        if (current?.larkTransport?.mode === 'hosted') {
          markHosted(path, options.appId);
        } else if (current) {
          clearHosted(path, options.appId);
        } else if (hostedTombstoneExists(path, options.appId) || hostedOAuthAppMarked(options.appId)) {
          // Rehydrate the in-memory null marker after a Dashboard restart.
          retainHostedOAuthAppUnavailable(options.appId);
        }
        syncHostedOAuthTransports(configs);

        if (!current) {
          return hostedOAuthAppMarked(options.appId)
            ? { ok: true, key: REMOVED_HOSTED_KEY }
            : { ok: true, key: UNMANAGED_DIRECT_KEY };
        }
        const hosted = current.larkTransport?.mode === 'hosted';
        return {
          ok: true,
          key: authorityKey({
            mode: hosted ? 'hosted' : 'direct',
            transport: current.larkTransport ?? { mode: 'direct' },
            ready: hosted ? typeof hostedOAuthTransportFor(options.appId)?.exchangeH5Code === 'function' : true,
          }),
        };
      } catch {
        // Invalid duplicate rows, marker I/O failures and registry failures are
        // all closed failures. Retain an in-memory marker as well so a later
        // config-read error cannot silently reinterpret this app as direct.
        retainHostedOAuthAppUnavailable(options.appId);
        return unavailable();
      }
    }, { maxWaitMs: 2_000 });
  } catch {
    try { retainHostedOAuthAppUnavailable(options.appId); } catch { /* best-effort marker only */ }
    return unavailable();
  }
}
