import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { captureCodexNativeProcesses, waitForCodexNativeRelease } from '../src/core/codex-native-release.js';
import {
  captureCodexPtyBookmark, CODEX_PTY_IDLE_PARK_ENV, codexPtyBookmarkMatches, codexPtyParkAdmitsFork,
  completeCodexPtyPark, fencedCodexPtyParkingEnabled, requestCodexPtyPark,
} from '../src/core/codex-pty-parking.js';

const thread = '7a88b9d2-ae5a-43d9-b55f-9d1260cfa0e5';
let scratch: string | undefined;

function rolloutPath() {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codex-pty-park-')));
  const path = join(scratch, `rollout-2026-12-04T12-00-00-${thread}.jsonl`);
  writeFileSync(path, '{"type":"session_meta"}\n');
  return path;
}

afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

describe('fenced Codex PTY parking prerequisites', () => {
  it('requires an explicit Linux fence and opt-in', () => {
    const env = { BOTMUX_FENCED_RUN: '1', [CODEX_PTY_IDLE_PARK_ENV]: '1' };
    expect(fencedCodexPtyParkingEnabled('linux', {})).toBe(false);
    expect(fencedCodexPtyParkingEnabled('linux', { [CODEX_PTY_IDLE_PARK_ENV]: '1' })).toBe(false);
    expect(fencedCodexPtyParkingEnabled('darwin', env)).toBe(false);
    expect(fencedCodexPtyParkingEnabled('linux', env)).toBe(true);
  });

  it('only accepts the original regular rollout identity', () => {
    const path = rolloutPath();
    const bookmark = captureCodexPtyBookmark(thread, path)!;
    expect(codexPtyBookmarkMatches(bookmark, path)).toBe(true);
    expect(codexPtyBookmarkMatches(bookmark, undefined)).toBe(false);
    expect(codexPtyBookmarkMatches({ ...bookmark, nativeSessionId: 'a different thread' }, path)).toBe(false);
    renameSync(path, path + '.previous');
    symlinkSync(path + '.previous', path);
    expect(codexPtyBookmarkMatches(bookmark, path)).toBe(false);
  });

  it('reports stopped only after native release and an intact bookmark', async () => {
    const path = rolloutPath();
    const bookmark = captureCodexPtyBookmark(thread, path)!;
    const release = vi.fn(async () => true);
    expect(await completeCodexPtyPark(bookmark, false, release)).toEqual({ kind: 'unverified' });
    expect(release).not.toHaveBeenCalled();
    expect(await completeCodexPtyPark(bookmark, true, async () => false)).toEqual({ kind: 'unverified' });
    expect(await completeCodexPtyPark(bookmark, true, release)).toEqual({ kind: 'stopped', bookmark });
    expect(await completeCodexPtyPark(bookmark, true, async () => {
      renameSync(path, path + '.previous');
      writeFileSync(path, '{"type":"session_meta"}\n');
      return true;
    })).toEqual({ kind: 'unverified' });
  });

  it('does not acknowledge an owned process while its captured birth is still live', async () => {
    const bookmark = captureCodexPtyBookmark(thread, rolloutPath())!;
    const owned = spawn('/bin/sleep', ['15'], { stdio: 'ignore' });
    const exited = once(owned, 'exit');
    try {
      await once(owned, 'spawn');
      const processes = captureCodexNativeProcesses([owned.pid!]);
      expect(await completeCodexPtyPark(bookmark, true, () => waitForCodexNativeRelease(processes, 0)))
        .toEqual({ kind: 'unverified' });
      owned.kill('SIGTERM');
      await exited;
      expect(await completeCodexPtyPark(bookmark, true, () => waitForCodexNativeRelease(processes)))
        .toEqual({ kind: 'stopped', bookmark });
    } finally {
      if (owned.exitCode === null && owned.signalCode === null) {
        owned.kill('SIGTERM');
        await exited;
      }
    }
  });

  it('uses the native runner exact thread and strict resume mode', () => {
    const adapter = createCodexAppAdapter(process.execPath);
    const args = adapter.buildArgs({ sessionId: 'botmux-session', resume: true, resumeSessionId: thread, quietResume: true });
    expect(args).toContain('--strict-resume');
    expect(args[args.indexOf('--thread-id') + 1]).toBe(thread);
  });

  it('only admits the exact keyed resume after the parked checkpoint', () => {
    const bookmark = captureCodexPtyBookmark(thread, rolloutPath())!;
    const claim = { requestId: 'claim', triggerId: 'first', workerGeneration: 1 };
    expect(codexPtyParkAdmitsFork({ ...claim, phase: 'pending' }, true, 'claim', 'second')).toBe(false);
    expect(codexPtyParkAdmitsFork({ ...claim, phase: 'parked', bookmark }, true, 'claim', 'second')).toBe(false);
    const resume = { ...claim, phase: 'resuming', resumeTriggerId: 'second', bookmark } as const;
    expect(codexPtyParkAdmitsFork(resume, false, 'claim', 'second')).toBe(false);
    expect(codexPtyParkAdmitsFork(resume, true, 'stale', 'second')).toBe(false);
    expect(codexPtyParkAdmitsFork(resume, true, 'claim', 'other')).toBe(false);
    expect(codexPtyParkAdmitsFork(resume, true, 'claim', 'second')).toBe(true);
    expect(codexPtyParkAdmitsFork(undefined, true)).toBe(true);
    expect(codexPtyParkAdmitsFork(undefined, true, 'claim', 'second')).toBe(false);
  });

  it('matches the exact private stop receipt and treats an exit without it as unverified', async () => {
    const wire = Object.assign(new EventEmitter(), { send: vi.fn() });
    const worker = wire as unknown as ChildProcess;
    const request = { requestId: 'claim', turnId: 'first', nativeSessionId: thread, enginePid: 44,
      engineProcStart: 'engine-birth', cliSpawnGeneration: 1 };
    const message = { type: 'codex_pty_park_result', sessionId: 'session', requestId: request.requestId,
      result: { kind: 'refused' } };
    const first = requestCodexPtyPark(worker, 'session', request);
    wire.emit('message', { ...message, requestId: 'other' });
    wire.emit('message', { ...message, sessionId: 'other' });
    wire.emit('message', message);
    expect(await first).toEqual({ kind: 'refused' });
    expect(wire.listenerCount('message')).toBe(0);
    const second = requestCodexPtyPark(worker, 'session', request);
    wire.emit('exit');
    expect(await second).toEqual({ kind: 'unverified' });
    expect(wire.listenerCount('message')).toBe(0);
  });
});
