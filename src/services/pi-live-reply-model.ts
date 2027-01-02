import type { BackendType } from '../adapters/backend/types.js';
import { PI_SESSION_STATE_FILE_ENV } from '../adapters/cli/pi-turn-boundary-extension.js';
import { readLatestPiRuntime, readPiSessionStateFile, piSessionIdFromPath } from './pi-transcript.js';
import { readSessionTurnNativeAnchor } from './session-turns.js';
import { resolveSessionTranscriptPath, type ResolvedTranscriptPath } from './transcript-resolver.js';

/** Read the per-turn physical execution model without discarding the
 *  resolver's trust boundary. Callers pass the whole resolved object, never
 *  just its path, so agent-writable trees retain single-fd no-follow reads. */
export function readResolvedPiLiveReplyModel(
  resolved: Pick<ResolvedTranscriptPath, 'path' | 'writableTreeRoot'> | null | undefined,
): string | undefined {
  if (!resolved?.path) return undefined;
  return readLatestPiRuntime(resolved.path, { writableTreeRoot: resolved.writableTreeRoot }).model;
}

export interface PiSendSessionFacts {
  sessionId: string;
  cliId?: string;
  cliSessionId?: string;
  workingDir?: string;
  backendType?: BackendType;
  projectImportSource?: string;
  larkAppId?: string;
  adoptedFrom?: { cliId?: string; sessionId?: string; cwd?: string };
}

/** Native UUID observed by this send process, suitable for correlating the
 *  daemon render request with the worker's cached transcript path. An unchanged
 *  adopt id without current proof is deliberately absent. */
function readSendPiNativeSessionId(session: PiSendSessionFacts): string | undefined {
  const cliId = session.cliId ?? session.adoptedFrom?.cliId;
  if (cliId !== 'pi' || session.backendType === 'remote-runner') return undefined;
  try {
    const current = readPiSessionStateFile(process.env[PI_SESSION_STATE_FILE_ENV] ?? '');
    if (current?.sessionId) return current.sessionId;
    const isManagedResumeImport = session.projectImportSource === 'resume_import';
    const adoptedId = isManagedResumeImport ? undefined : session.adoptedFrom?.sessionId;
    if (adoptedId && (!session.cliSessionId
      || session.cliSessionId.toLowerCase() === adoptedId.toLowerCase())) return undefined;
    return (isManagedResumeImport ? session.cliSessionId : session.cliSessionId ?? adoptedId)
      ?? session.sessionId;
  } catch {
    return undefined;
  }
}

/** Offline/old-daemon fallback for `botmux send` in Pi sessions. Pi's current
 *  native session_start state wins over the original adopt identity; the id is
 *  then resolved through the normal host path/trust-root resolver rather than
 *  trusting the agent-writable state file as a path authority. */
export function readSendPiLiveReplyModel(
  session: PiSendSessionFacts,
  larkAppId: string,
  turnId?: string,
  dispatchAttempt?: number,
  dataDir = process.env.SESSION_DATA_DIR,
): string | undefined {
  const cliId = session.cliId ?? session.adoptedFrom?.cliId;
  if (cliId !== 'pi' || session.backendType === 'remote-runner') return undefined;
  try {
    const anchor = turnId && dataDir && (dispatchAttempt === undefined || dispatchAttempt <= 1)
      ? readSessionTurnNativeAnchor(dataDir, session.sessionId, turnId)
      : undefined;
    // recordSessionTurnInput may persist only the launch-time global
    // cliSessionId. That is fallback metadata, not native-turn proof. Require
    // BOTH fields produced by the native observer before using an anchor.
    const anchoredId = anchor?.cliSessionId && anchor.cliEntryId ? anchor.cliSessionId : undefined;
    // A turn-scoped final never falls back to the session's current global
    // native state. Higher attempts likewise require their own native proof.
    if (turnId && !anchoredId) return undefined;
    const cliSessionId = anchoredId ?? readSendPiNativeSessionId(session);
    if (!cliSessionId) return undefined;
    const resolved = resolveSessionTranscriptPath({
      cliId: 'pi',
      sessionId: session.sessionId,
      cliSessionId,
      cwd: session.workingDir ?? session.adoptedFrom?.cwd,
      larkAppId: larkAppId || session.larkAppId,
      fresh: true,
    });
    if (anchoredId && piSessionIdFromPath(resolved?.path ?? '')?.toLowerCase() !== anchoredId.toLowerCase()) {
      return undefined;
    }
    return readResolvedPiLiveReplyModel(resolved);
  } catch {
    return undefined;
  }
}
