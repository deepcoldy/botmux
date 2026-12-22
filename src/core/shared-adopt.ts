import type { Session } from '../types.js';
import type { DaemonSession } from './types.js';

/**
 * A BotMux shared-adopt session has a source conversation that BotMux must not
 * own, migrate, restart, or terminate:
 *
 * - traditional `/adopt`: an external tmux / zellij / Herdr CLI pane;
 * - Codex App `/adopt`: a second official `codex --remote` client attached to
 *   an existing development-machine App Server thread;
 * - Antigravity shared server `/adopt`: a thin `agy --server --conversation`
 *   client attached to a local `agy server` / `agy remote-control` daemon.
 *
 * All forms intentionally expose a "disconnect BotMux" action rather than a
 * "close/restart the source session" action.
 */
export function isSharedAdoptPersistedSession(
  session: Pick<Session, 'adoptedFrom' | 'existingAppServerEndpoint' | 'sharedServer'>,
): boolean {
  return !!session.adoptedFrom || !!session.existingAppServerEndpoint || !!session.sharedServer;
}

/** True when BotMux owns a remote/thin TUI client but does NOT own the shared
 * server behind it. Unlike a traditional adopted tmux pane, that client is
 * safe—and required—to clean up when the BotMux share is disconnected. */
export function isExistingAppServerSharedAdoptPersistedSession(
  session: Pick<Session, 'existingAppServerEndpoint' | 'sharedServer'>,
): boolean {
  return !!session.existingAppServerEndpoint || !!session.sharedServer;
}

export function isSharedAdoptSession(
  ds: Pick<DaemonSession, 'session' | 'adoptedFrom' | 'initConfig'>,
): boolean {
  return !!ds.adoptedFrom
    || ds.initConfig?.adoptMode === true
    || !!ds.initConfig?.sharedServer
    || isSharedAdoptPersistedSession(ds.session);
}

type RestartSession = Pick<DaemonSession, 'session' | 'adoptedFrom' | 'initConfig' | 'nativeCliSessionIdPersistenceFailed'>;

/** External terminal adoption keeps its legacy internal restart IPC contract:
 * launch settings may be merged, but the worker must never replace the user's pane. */
export function isExternalTerminalAdoptSession(ds: RestartSession): boolean {
  return !!(ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode);
}

/** Only the local client is replaceable. A terminal adoption always takes precedence. */
export function isRestartableSharedClient(ds: RestartSession): boolean {
  const { session, initConfig } = ds;
  if (ds.nativeCliSessionIdPersistenceFailed !== undefined
    || isExternalTerminalAdoptSession(ds) || !session.cliSessionId?.trim()) return false;
  const { cliId, cliSessionId, existingAppServerEndpoint, sharedServer } = session;
  if (initConfig && (initConfig.cliId !== cliId || initConfig.cliSessionId !== cliSessionId
    || initConfig.existingAppServerEndpoint !== existingAppServerEndpoint
    || initConfig.sharedServer?.transport !== sharedServer?.transport
    || initConfig.sharedServer?.home !== sharedServer?.home
    || initConfig.sharedServer?.serverFile !== sharedServer?.serverFile)) return false;
  if (existingAppServerEndpoint !== undefined) return cliId === 'codex' && !!existingAppServerEndpoint.trim() && !sharedServer;
  return cliId === 'antigravity' && sharedServer?.transport === 'agy-connect'
    && !!sharedServer.home?.trim() && !!sharedServer.serverFile?.trim();
}

export function blocksAdoptRestart(ds: RestartSession): boolean {
  return (isSharedAdoptSession(ds) || ds.session.existingAppServerEndpoint !== undefined
    || ds.initConfig?.existingAppServerEndpoint !== undefined) && !isRestartableSharedClient(ds);
}

/** Both shared modes disconnect. Only a BotMux-owned client also offers restart. */
export function cardAdoptMode(ds: RestartSession): boolean | 'shared-client' {
  return isRestartableSharedClient(ds) ? 'shared-client' : blocksAdoptRestart(ds);
}

/**
 * Whether a pin must be suspended for a launch-resolution subject.
 *
 * Mirrors {@link isSharedAdoptSession} but accepts the slimmer session-shaped
 * object the launch resolvers receive: its model may be either a live
 * DaemonSession (carrying the in-memory `adoptedFrom` / `initConfig.adoptMode`
 * flags) or a detached/persisted Session row (which only has the durable
 * fields). Read and write paths must agree on all shapes, otherwise a pin
 * could be rejected on write yet displayed as active (or vice versa).
 */
export function isPinSuspendedForAdopt(subject: {
  session: { adoptedFrom?: unknown; existingAppServerEndpoint?: unknown; sharedServer?: unknown };
  adoptedFrom?: unknown;
  initConfig?: { adoptMode?: boolean; sharedServer?: unknown };
}): boolean {
  // Same truthiness shape as isSharedAdoptPersistedSession, but accepting the
  // slimmer (unknown-typed) launch-resolution subject.
  return !!subject.adoptedFrom
    || subject.initConfig?.adoptMode === true
    || !!subject.initConfig?.sharedServer
    || !!subject.session.adoptedFrom
    || !!subject.session.existingAppServerEndpoint
    || !!subject.session.sharedServer;
}
