/**
 * Claude Code 会话上下文回退（/rewind 与撤回消息自动回退共用）的执行层。
 *
 * 只有 Claude Code 的 append-only transcript 有安全的「停 CLI → 备份 → 截断 → 冷启动续上下文」
 * 契约；调用方负责权限、CLI、空闲与检查点选择，这里在 bot-turn mutation 锁内重新确认会话状态并落盘。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { clearBridgeTurnJournal } from '../services/bridge-turn-journal.js';
import * as sessionStore from '../services/session-store.js';
import { resolveSessionTranscriptPath } from '../services/transcript-resolver.js';
import { withBotTurnMutation } from './bot-turn-mutation-gate.js';
import { findCheckpoint, waitForTranscriptQuiet, withOpenTranscript, type RewindCheckpoint, type RewindResult } from './context-rewind.js';
import { getSessionPersistentBackendType, killOwnedPersistentBackendTarget, killPersistentBackendTarget, persistentBackendTargetForSession, probePersistentBackendTargetAfterKill } from './persistent-backend.js';
import { trackProcessExited, waitAllWithin } from './producer-quiescence.js';
import { registerRewindBackup, rewindBackupDirForSession } from './rewind-backup-retention.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { getSessionWorkingDir } from './session-manager.js';
import { isSessionTransferring, killWorker, suspendWorker } from './worker-pool.js';
import type { DaemonSession } from './types.js';

export interface ClaudeRewindTranscript {
  jsonl: string;
  scope: {
    writableTreeRoot?: string;
    backupDir?: string;
  };
}

export interface ClaudeRewindExpected {
  index: number;
  target: Pick<RewindCheckpoint, 'offset' | 'preview' | 'uuid'>;
}

export type ClaudeRewindOutcome =
  | { ok: true; result: RewindResult; cleanupError?: string }
  | { ok: false; code: 'gone' | 'busy' | 'moved' | 'error'; error?: string };

/** Resolve the transcript path + backup scope for a Claude Code session. */
export function resolveClaudeRewindTranscript(
  ds: DaemonSession,
  dataDir: string = config.session.dataDir,
): ClaudeRewindTranscript | null {
  // The canonical resolver follows the frozen config profile and the sandbox
  // BOT_HOME redirect — the paths the CLI actually wrote. Older/restored
  // sessions may lack cliSessionId; the resolver falls back to sessionId.
  const transcript = resolveSessionTranscriptPath({
    cliId: 'claude-code',
    sessionId: ds.session.sessionId,
    ...(ds.session.cliSessionId ? { cliSessionId: ds.session.cliSessionId } : {}),
    cwd: getSessionWorkingDir(ds),
    larkAppId: ds.larkAppId,
    fresh: true,
  });
  if (!transcript?.path) return null;
  return {
    jsonl: transcript.path,
    // Every read and the cut re-check the file they open against the tree
    // the CLI can write to; the resolver's own check is from before. The
    // backup of such a transcript goes to a daemon-owned directory.
    scope: transcript.writableTreeRoot
      ? {
          writableTreeRoot: transcript.writableTreeRoot,
          backupDir: rewindBackupDirForSession(dataDir, ds.session.sessionId),
        }
      : {},
  };
}

/** Cut a Claude Code transcript to the exact previewed checkpoint. */
export async function executeClaudeRewind(input: {
  activeSessions: Map<string, DaemonSession>;
  sessionId: string;
  expected: ClaudeRewindExpected;
  transcript: ClaudeRewindTranscript;
  dataDir?: string;
  logTag?: string;
}): Promise<ClaudeRewindOutcome> {
  const dataDir = input.dataDir ?? config.session.dataDir;
  const logTag = input.logTag ?? input.sessionId.substring(0, 8);
  const initial = [...input.activeSessions.values()].find(
    candidate => candidate.session.sessionId === input.sessionId
      && candidate.session.status === 'active',
  );
  if (!initial) return { ok: false, code: 'gone' };
  const asError = (err: unknown, prefix?: string) => ({
    ok: false as const,
    code: 'error' as const,
    error: `${prefix ? `${prefix}: ` : ''}${err instanceof Error ? err.message : String(err)}`,
  });
  return withBotTurnMutation(initial.larkAppId, async () => {
    const current = [...input.activeSessions.values()].find(
      candidate => candidate.session.sessionId === input.sessionId
        && candidate.session.status === 'active',
    );
    if (!current) return { ok: false as const, code: 'gone' as const };
    if (hasProtectedSessionMutationOwnership(current) || isSessionTransferring(current)) {
      return { ok: false as const, code: 'busy' as const };
    }
    const st = current.lastScreenStatus;
    if (current.worker && !current.worker.killed && st !== 'idle' && st !== 'limited') {
      return { ok: false as const, code: 'busy' as const };
    }
    try {
      // Stop the CLI first so it cannot append to the transcript we are about to cut.
      const stoppingWorker = current.worker;
      const suspended = suspendWorker(current, 'context_rewind');
      // suspendWorker only covers tmux-family backends; on pty (or when it
      // refuses) killWorker is the ONLY path that stops the CLI. It must
      // not be skipped — a live CLI keeps appending to the file we cut.
      if (!suspended) killWorker(current);
      // suspend/kill only send IPC. The worker tears the CLI down (tmux
      // destroySession / pty kill) before it exits, so wait for the worker
      // process itself (SIGKILL backstop is 7s), then for the file to settle.
      const exited = stoppingWorker ? trackProcessExited(stoppingWorker) : { alreadyExited: true };
      if (!exited.alreadyExited && exited.done
        && !await waitAllWithin([exited.done], Date.now() + 15_000)) {
        return { ok: false as const, code: 'error' as const, error: 'worker did not exit' };
      }
      // Process exit is not proof the persistent backing (tmux/herdr/
      // zellij/zmx pane) is gone: a workerless session's orphan kill is
      // best-effort and a SIGKILL-backstopped worker can leave the pane
      // alive. An idle surviving CLI never grows the file, so the quiet
      // wait cannot detect it; truncating anyway would let the next cold
      // spawn RE-ATTACH that CLI (still holding the full old context) and
      // keep appending to the cut file. Kill once more idempotently and
      // require a confirmed-missing backing — fail CLOSED here, unlike
      // /restart which deliberately fails open on an indeterminate pane.
      const backingType = getSessionPersistentBackendType(current);
      if (backingType) {
        const backingTarget = persistentBackendTargetForSession(current);
        if (backingTarget) {
          try {
            if (backingTarget.backendType === 'tmux' && current.session.nativeStatusRelayWitness) {
              killOwnedPersistentBackendTarget(backingTarget, current.session);
            } else {
              killPersistentBackendTarget(backingTarget, current.session.sessionId);
              const probe = probePersistentBackendTargetAfterKill(backingTarget);
              if (probe !== 'missing') {
                return { ok: false as const, code: 'error' as const, error: `backing ${backingType} session still present after stop (${probe}); refusing to rewind` };
              }
            }
          } catch (err) {
            return asError(err, 'could not verify backing session is stopped');
          }
        }
      }
      // Inside the try: if the file vanished after the CLI was stopped,
      // this must surface as a failure reply, not escape to the
      // log-only top-level catch while the session is already cold.
      if (!await waitForTranscriptQuiet(input.transcript.jsonl)) {
        return { ok: false as const, code: 'error' as const, error: 'transcript is still being written' };
      }
      // The re-scan and the cut go through ONE open descriptor: the
      // offset is cut on exactly the file it was read from, never on
      // whatever the path names by the time of the cut.
      const cut = withOpenTranscript(input.transcript.jsonl, {
        ...input.transcript.scope,
        onBackupWritten: path => registerRewindBackup(path, dataDir, note => logger.warn(`[${logTag}] ${note}`)),
      }, transcript => {
        // Re-resolve the target by identity: the file may have gained a turn
        // between preview and confirm, which shifts every index.
        const target = findCheckpoint(transcript.scan(50), input.expected.target);
        // index must still match: a turn that landed after the preview would
        // otherwise be removed silently along with the previewed ones.
        if (!target || target.index !== input.expected.index || target.beforeCompaction || !target.resumable) {
          return { ok: false as const, code: 'moved' as const };
        }
        // Persist replay-state clearing BEFORE the cut: if this throws
        // (sqlite busy, disk full), nothing has been truncated and the
        // live session keeps its previous /retry state.
        const savedReplay = {
          lastUserPrompt: current.session.lastUserPrompt,
          lastCliInput: current.session.lastCliInput,
          lastCliInputTurnId: current.session.lastCliInputTurnId,
          lastFailedTurn: current.session.lastFailedTurn,
        };
        const restoreReplay = () => {
          current.session.lastUserPrompt = savedReplay.lastUserPrompt;
          current.session.lastCliInput = savedReplay.lastCliInput;
          current.session.lastCliInputTurnId = savedReplay.lastCliInputTurnId;
          current.session.lastFailedTurn = savedReplay.lastFailedTurn;
        };
        current.session.lastUserPrompt = undefined;
        current.session.lastCliInput = undefined;
        current.session.lastCliInputTurnId = undefined;
        current.session.lastFailedTurn = undefined;
        try {
          sessionStore.updateSession(current.session);
        } catch (err) {
          restoreReplay();
          return asError(err, 'could not persist rewind state');
        }
        try {
          if (input.transcript.scope.backupDir) mkdirSync(input.transcript.scope.backupDir, { recursive: true, mode: 0o700 });
          return { ok: true as const, result: transcript.cut(target.offset) };
        } catch (err) {
          // Cut never happened — restore the replay fields so the failed
          // attempt leaves the session as it was.
          restoreReplay();
          try { sessionStore.updateSession(current.session); } catch { /* best effort */ }
          return asError(err);
        }
      });
      if (!cut.ok) return cut;
      const result: RewindResult = cut.result;
      // The CLI will cold-resume from the truncated transcript under the SAME
      // native session id, so group-context coverage still marks the dropped
      // turn's background as delivered and it is not re-injected.
      //
      // Post-cut cleanup is best-effort. The rewind itself is durable
      // (backup + truncate already landed): reporting "failed" here would
      // invite a retry against the already-truncated file and hide the
      // backup path. Interrupted-turn journal offsets point into the
      // removed tail; if removal fails, surface it as a warning, not an
      // error. The next worker's restore treats a stale/missing journal
      // conservatively (skip + notice).
      let cleanupError: string | undefined;
      try {
        clearBridgeTurnJournal(join(dataDir, 'turn-marks', `${current.session.sessionId}.json`));
      } catch (err) {
        cleanupError = err instanceof Error ? err.message : String(err);
        logger.warn(`[${logTag}] /rewind truncation succeeded but interrupted-turn journal cleanup failed: ${cleanupError}`);
      }
      return {
        ok: true as const,
        result,
        ...(cleanupError ? { cleanupError } : {}),
      };
    } catch (err) {
      return asError(err);
    }
  });
}
