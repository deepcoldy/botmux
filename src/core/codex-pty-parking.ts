import type { ChildProcess } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { codexGenerationSessionIdFromRolloutPath } from '../services/codex-transcript.js';

export const CODEX_PTY_IDLE_PARK_ENV = 'BOTMUX_EXPERIMENT_CODEX_PTY_IDLE_PARK';
export const CODEX_PTY_PARK_IDLE_MS = 250;

export interface CodexPtyParkRequest {
  requestId: string;
  turnId: string;
  dispatchAttempt?: number;
  nativeSessionId: string;
  enginePid: number;
  engineProcStart: string;
  cliSpawnGeneration: number;
}

export interface CodexPtyResumeBookmark {
  nativeSessionId: string;
  rolloutPath: string;
  device: string;
  inode: string;
}

export type CodexPtyParkResult =
  | { kind: 'refused' }
  | { kind: 'unverified' }
  | { kind: 'stopped'; bookmark: CodexPtyResumeBookmark };

export type CodexPtyParkState = { requestId: string; triggerId: string; workerGeneration: number }
  & ({ phase: 'pending' } | { phase: 'parked'; bookmark: CodexPtyResumeBookmark }
    | { phase: 'resuming'; bookmark: CodexPtyResumeBookmark; resumeTriggerId: string });

export function codexPtyParkAdmitsFork(
  state: CodexPtyParkState | undefined,
  enabled: boolean,
  requestId?: string,
  resumeTriggerId?: string,
): boolean {
  if (!state) return requestId === undefined;
  return enabled && state.phase === 'resuming' && state.requestId === requestId
    && state.resumeTriggerId === resumeTriggerId;
}

export function fencedCodexPtyParkingEnabled(platform: string, env: NodeJS.ProcessEnv): boolean {
  return platform === 'linux'
    && env.BOTMUX_FENCED_RUN === '1'
    && env[CODEX_PTY_IDLE_PARK_ENV] === '1';
}

export function captureCodexPtyBookmark(
  nativeSessionId: string,
  rolloutPath: string,
): CodexPtyResumeBookmark | undefined {
  if (!isAbsolute(rolloutPath) || codexGenerationSessionIdFromRolloutPath(rolloutPath) !== nativeSessionId) return;
  try {
    const stat = lstatSync(rolloutPath, { bigint: true });
    if (!stat.isFile() || stat.size === 0n || realpathSync(rolloutPath) !== rolloutPath) return;
    return { nativeSessionId, rolloutPath, device: String(stat.dev), inode: String(stat.ino) };
  } catch {
    return;
  }
}

export function codexPtyBookmarkMatches(bookmark: CodexPtyResumeBookmark, resolvedPath?: string): boolean {
  if (resolvedPath !== bookmark.rolloutPath) return false;
  const actual = captureCodexPtyBookmark(bookmark.nativeSessionId, resolvedPath);
  return !!actual && actual.device === bookmark.device && actual.inode === bookmark.inode;
}

export async function completeCodexPtyPark(
  bookmark: CodexPtyResumeBookmark,
  stopped: boolean,
  confirmNativeRelease: () => Promise<boolean>,
): Promise<CodexPtyParkResult> {
  if (!stopped || !await confirmNativeRelease() || !codexPtyBookmarkMatches(bookmark, bookmark.rolloutPath)) {
    return { kind: 'unverified' };
  }
  return { kind: 'stopped', bookmark };
}

export function requestCodexPtyPark(
  worker: ChildProcess,
  sessionId: string,
  request: CodexPtyParkRequest,
  timeoutMs = 8_000,
): Promise<CodexPtyParkResult> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: CodexPtyParkResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('exit', onDeath);
      resolve(result);
    };
    const onDeath = () => finish({ kind: 'unverified' });
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const ack = message as { type?: string; sessionId?: string; requestId?: string; result?: CodexPtyParkResult };
      if (ack.type === 'codex_pty_park_result' && ack.sessionId === sessionId && ack.requestId === request.requestId) {
        finish(ack.result ?? { kind: 'unverified' });
      }
    };
    const timer = setTimeout(onDeath, timeoutMs);
    timer.unref();
    worker.on('message', onMessage);
    worker.once('exit', onDeath);
    try { worker.send({ type: 'suspend', codexPtyPark: request }, error => { if (error) onDeath(); }); }
    catch { onDeath(); }
  });
}
