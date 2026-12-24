import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claudeJsonlPathForSession,
  claudePidStatePath,
  findOpenClaudeSessionIds,
  findOpenClaudeTranscriptPaths,
  resolveJsonlFromPid,
  resolveJsonlFromPidState,
  syncClaudeResumeTargetToCwd,
} from '../src/adapters/cli/claude-code.js';
import { evaluatePidResolverPullback, PENDING_MARK_SKEW_MS, sessionIdFromJsonlPath } from '../src/services/bridge-rotation-policy.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function procStart(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19]!;
}

function fixture(opts: { adoptMode?: boolean; growExpected?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'claude-worktree-resume-'));
  roots.push(root);
  const expectedCwd = join(root, 'repo');
  const pidCwd = join(root, 'repo-wt');
  const dataDir = join(root, 'claude');
  mkdirSync(expectedCwd, { recursive: true });
  mkdirSync(pidCwd, { recursive: true });
  const cliSessionId = randomUUID();
  const frozenPath = claudeJsonlPathForSession(cliSessionId, pidCwd, dataDir);
  mkdirSync(dirname(frozenPath), { recursive: true });
  writeFileSync(frozenPath, JSON.stringify({
    type: 'worktree-state',
    worktreeSession: { originalCwd: expectedCwd, worktreePath: pidCwd },
  }) + '\n');
  const frozenAt = new Date(Date.now() - 60_000);
  utimesSync(frozenPath, frozenAt, frozenAt);
  const { targetPath } = syncClaudeResumeTargetToCwd(cliSessionId, expectedCwd, dataDir);
  if (opts.growExpected !== false) {
    appendFileSync(targetPath, '{"type":"user","message":{"role":"user","content":"active turn"}}\n');
  }
  const pid = process.pid;
  const pidStatePath = claudePidStatePath(pid, dataDir);
  mkdirSync(dirname(pidStatePath), { recursive: true });
  writeFileSync(pidStatePath, JSON.stringify({ pid, sessionId: cliSessionId, cwd: pidCwd, procStart: procStart(pid) }));

  const switches: string[] = [];
  const scope: Record<string, unknown> = {
    lastInitConfig: { cliId: 'claude-code', adoptMode: opts.adoptMode === true },
    bridgeCliPid: pid,
    bridgeCliCwd: expectedCwd,
    bridgeDataDir: dataDir,
    bridgeJsonlPath: targetPath,
    bridgeJsonlDir: dirname(targetPath),
    bridgeObservedCliSessionId: undefined,
    bridgeStalePidStateSessionId: undefined,
    bridgePathConfirmedAtMs: Date.now(),
    resolveJsonlFromPid,
    evaluatePidResolverPullback,
    bridgeRememberSessionIdForPath: () => {},
    recordPidStateCliSessionId: vi.fn(),
    statSafe: (path: string) => {
      try {
        const stat = statSync(path);
        return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
      } catch {
        return null;
      }
    },
  };
  scope.switchBridgeToPidStatePath = (path: string) => {
    switches.push(path);
    scope.bridgeJsonlPath = path;
    scope.bridgeJsonlDir = dirname(path);
  };
  const follow = loadWorkerFunction<() => string>('maybeFollowSessionRotationViaPid', scope);
  return { scope, follow, switches, targetPath, frozenPath, cliSessionId, dataDir, expectedCwd };
}

describe.skipIf(process.platform !== 'linux')('worker PID transcript following across restored worktree buckets', () => {
  it('stays on the synced and growing expected-cwd transcript instead of switching to the frozen copy', () => {
    const f = fixture();

    expect(f.follow()).toBe('same');
    expect(f.scope.bridgeJsonlPath).toBe(f.targetPath);
    expect(f.scope.bridgeJsonlDir).toBe(dirname(f.targetPath));
    expect(f.switches).toEqual([]);
  });

  it('self-heals when the bridge was previously pinned to the frozen copy', () => {
    const f = fixture();
    f.scope.bridgeJsonlPath = f.frozenPath;
    f.scope.bridgeJsonlDir = dirname(f.frozenPath);

    expect(f.follow()).toBe('switched');
    expect(f.switches).toEqual([f.targetPath]);
    expect(f.scope.bridgeJsonlDir).toBe(dirname(f.targetPath));
  });

  it('suppresses a same-session resolver pull-back to an older copy even if that answer reaches the worker', () => {
    const f = fixture();
    const sid = f.frozenPath.split('/').pop()!.slice(0, -'.jsonl'.length);
    f.scope.resolveJsonlFromPid = () => ({ path: f.frozenPath, cliSessionId: sid });

    expect(f.follow()).toBe('same');
    expect(f.scope.bridgeJsonlPath).toBe(f.targetPath);
    expect(f.switches).toEqual([]);
  });

  it('uses the adopted pane cwd to break an identical-copy tie without flapping', () => {
    const f = fixture({ adoptMode: true, growExpected: false });
    const sameAt = new Date(Date.now() - 1_000);
    utimesSync(f.targetPath, sameAt, sameAt);
    utimesSync(f.frozenPath, sameAt, sameAt);

    expect(f.follow()).toBe('switched');
    expect(f.switches).toEqual([f.frozenPath]);
    expect(f.follow()).toBe('same');
    expect(f.switches).toEqual([f.frozenPath]);
  });

  it('keeps the actual open transcript path during unread-turn recovery instead of remapping its bucket', () => {
    const f = fixture({ adoptMode: true });
    const currentSid = randomUUID();
    const currentPath = join(f.dataDir, 'projects', 'restored-worktree', `${currentSid}.jsonl`);
    const currentAliasPath = join(f.dataDir, 'projects', 'logical-alias', `${currentSid}.jsonl`);
    const expectedFrozenPath = claudeJsonlPathForSession(currentSid, f.expectedCwd, f.dataDir);
    mkdirSync(dirname(currentPath), { recursive: true });
    mkdirSync(dirname(currentAliasPath), { recursive: true });
    mkdirSync(dirname(expectedFrozenPath), { recursive: true });
    writeFileSync(currentPath, '{"turn":"active sibling"}\n{"turn":"new local reply"}\n');
    symlinkSync(currentPath, currentAliasPath);
    writeFileSync(expectedFrozenPath, '{"turn":"frozen expected-cwd copy"}\n');
    utimesSync(currentPath, new Date(6_000), new Date(6_000));
    utimesSync(expectedFrozenPath, new Date(5_000), new Date(5_000));

    Object.assign(f.scope, {
      bridgeJsonlPath: currentAliasPath,
      bridgeJsonlDir: dirname(currentAliasPath),
      bridgePathConfirmedAtMs: 1_000,
      bridgeStalePidStateSessionId: f.cliSessionId,
      PENDING_MARK_SKEW_MS,
      sessionIdFromJsonlPath,
      resolveJsonlFromPidState,
      findOpenClaudeSessionIds,
      findOpenClaudeTranscriptPaths,
      claudeJsonlPathForSession,
      bridgeMarkStalePidStateForAcceptedSid: () => {},
    });
    f.scope.newestPath = loadWorkerFunction('newestPath', f.scope);
    const relocate = loadWorkerFunction<(since: number) => string>('relocateUnreadClaudeTranscript', f.scope);
    const activeFd = openSync(currentPath, 'r');
    let located: string;
    try {
      located = relocate(100_000);
    } finally {
      closeSync(activeFd);
    }

    expect(located).toBe('none');
    expect(f.switches).toEqual([]);
    expect(f.scope.bridgeJsonlPath).toBe(currentAliasPath);
  });

  it('recovers tasks-only session evidence through a symlinked data directory', () => {
    const f = fixture({ adoptMode: true });
    const linkedDataDir = join(dirname(f.dataDir), 'linked-claude');
    symlinkSync(f.dataDir, linkedDataDir, 'dir');
    const currentSid = randomUUID();
    const currentPath = join(f.dataDir, 'projects', 'stale-bucket', `${currentSid}.jsonl`);
    const expectedPath = claudeJsonlPathForSession(currentSid, f.expectedCwd, linkedDataDir);
    mkdirSync(dirname(currentPath), { recursive: true });
    mkdirSync(dirname(expectedPath), { recursive: true });
    writeFileSync(currentPath, '{"turn":"frozen"}\n');
    writeFileSync(expectedPath, '{"turn":"active"}\n{"turn":"new reply"}\n');
    utimesSync(currentPath, new Date(5_000), new Date(5_000));
    utimesSync(expectedPath, new Date(7_000), new Date(7_000));
    const taskDir = join(f.dataDir, 'tasks', currentSid);
    mkdirSync(taskDir, { recursive: true });
    const taskLock = join(taskDir, '.lock');
    writeFileSync(taskLock, 'lock');

    Object.assign(f.scope, {
      bridgeDataDir: linkedDataDir,
      bridgeJsonlPath: currentPath,
      bridgeJsonlDir: dirname(currentPath),
      bridgePathConfirmedAtMs: 1_000,
      bridgeStalePidStateSessionId: f.cliSessionId,
      PENDING_MARK_SKEW_MS,
      sessionIdFromJsonlPath,
      resolveJsonlFromPidState,
      findOpenClaudeSessionIds,
      findOpenClaudeTranscriptPaths,
      claudeJsonlPathForSession,
      bridgeMarkStalePidStateForAcceptedSid: () => {},
    });
    f.scope.newestPath = loadWorkerFunction('newestPath', f.scope);
    const relocate = loadWorkerFunction<(since: number) => string>('relocateUnreadClaudeTranscript', f.scope);
    const taskFd = openSync(taskLock, 'r');
    let located: string;
    try {
      expect(findOpenClaudeSessionIds(process.pid, linkedDataDir)).toContain(currentSid);
      located = relocate(100_000);
    } finally {
      closeSync(taskFd);
    }

    expect(located).toBe('moved');
    expect(f.switches).toEqual([expectedPath]);
  });

  it('trusts a direct JSONL fd over activity ordering for the same sid', () => {
    const f = fixture({ adoptMode: true });
    const fdPath = join(f.dataDir, 'projects', 'open-worktree', `${f.cliSessionId}.jsonl`);
    mkdirSync(dirname(fdPath), { recursive: true });
    writeFileSync(fdPath, '{"type":"user","message":{"role":"user","content":"open fd"}}\n');
    // The pinned bucket is more active by mtime, but the pid actually has the
    // sibling bucket's JSONL open: the direct fd is path-level evidence and
    // must not be demoted to a guessed bucket by the activity guard.
    utimesSync(f.targetPath, new Date(7_000), new Date(7_000));
    utimesSync(fdPath, new Date(6_000), new Date(6_000));

    Object.assign(f.scope, {
      bridgePathConfirmedAtMs: 1_000,
      resolveJsonlFromPidState: () => null,
      findOpenClaudeSessionIds,
      findOpenClaudeTranscriptPaths,
      sessionIdFromJsonlPath,
      bridgeMarkStalePidStateForAcceptedSid: () => {},
    });
    f.scope.newestPath = loadWorkerFunction('newestPath', f.scope);
    const relocate = loadWorkerFunction<(since: number) => string>('relocateUnreadClaudeTranscript', f.scope);

    const fd = openSync(fdPath, 'r');
    let located: string;
    try {
      expect(findOpenClaudeTranscriptPaths(process.pid, f.dataDir)).toContain(realpathSync(fdPath));
      located = relocate(100_000);
    } finally {
      closeSync(fd);
    }

    expect(located).toBe('moved');
    expect(f.switches).toEqual([realpathSync(fdPath)]);
  });
});
