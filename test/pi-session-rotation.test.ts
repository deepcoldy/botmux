import { existsSync, appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adoptPiTranscriptIntoBotmuxDir,
  clearPiSessionStateFile,
  decidePiSessionRotation,
  drainPiTranscript,
  findPiTranscriptBySessionId,
  piBotmuxSessionDirIn,
  piBotmuxSessionTranscript,
  piSessionDirName,
  piSessionStateFilePath,
  piSessionUsesBotmuxDir,
  readPiSessionStateFile,
} from '../src/services/pi-transcript.js';
import { scratchViewPath } from '../src/services/scratch-host-view.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const SID_C = '33333333-3333-4333-8333-333333333333';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-pi-rot-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('Pi active session state file helpers', () => {
  it('round-trips valid state, rejects malformed payloads, and clears cleanly', () => {
    const stateFile = piSessionStateFilePath(root);
    expect(readPiSessionStateFile(stateFile)).toBeUndefined();

    writeFileSync(stateFile, '{not-json');
    expect(readPiSessionStateFile(stateFile)).toBeUndefined();

    writeFileSync(stateFile, JSON.stringify({ sessionId: 'not-a-uuid', sessionFile: '/abs.jsonl' }));
    expect(readPiSessionStateFile(stateFile)).toBeUndefined();

    const filePath = join(root, `2026-12-16T00-00-00-000Z_${SID_B}.jsonl`);
    writeFileSync(stateFile, JSON.stringify({
      sessionId: SID_B,
      sessionFile: filePath,
      sessionFileOffset: 4096,
      reason: 'new',
      updatedAtMs: 123456,
    }));
    expect(readPiSessionStateFile(stateFile)).toEqual({
      sessionId: SID_B,
      sessionFile: filePath,
      sessionFileOffset: 4096,
      reason: 'new',
      updatedAtMs: 123456,
    });

    // Relative sessionFile paths are ignored while keeping the validated sessionId.
    writeFileSync(stateFile, JSON.stringify({ sessionId: SID_B, sessionFile: 'relative.jsonl' }));
    expect(readPiSessionStateFile(stateFile)).toEqual({ sessionId: SID_B });

    clearPiSessionStateFile(stateFile);
    expect(existsSync(stateFile)).toBe(false);
  });

  it('canonicalizes symlinked scratch parent dirs so Linux scratchViewPath matches before the leaf exists', () => {
    const realCache = join(root, 'cache', 'session-tmp', 'prof', 'key');
    const symlinkBase = join(root, 'tmp-bm');
    mkdirSync(realCache, { recursive: true });
    symlinkSync(join(root, 'cache', 'session-tmp'), symlinkBase);
    const symlinkedScratchDir = join(symlinkBase, 'prof', 'key');
    const mergedRoot = join(root, 'merged');

    const stateFile = piSessionStateFilePath(symlinkedScratchDir);
    const mapped = scratchViewPath([{ from: '/', to: mergedRoot }], stateFile);
    expect(mapped).toBe(join(mergedRoot, realpathSync(realCache), 'pi-active-session.json'));
  });
});

describe('decidePiSessionRotation', () => {
  it('handles lazy /new creation: detaches old file, waits pending, then attaches fresh-empty once created', () => {
    const fileA = join(root, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    const fileB = join(root, `2026-12-16T00-01-00-000Z_${SID_B}.jsonl`);
    writeFileSync(fileA, '');

    // Step 1: `/new` fires before Pi flushes fileB to disk.
    const step1 = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, reason: 'new' },
      boundPath: fileA,
      pendingSessionId: undefined,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      resolveBySessionId: () => undefined,
    });
    expect(step1).toEqual({
      kind: 'wait-pending',
      sessionId: SID_B,
      pendingSessionFile: fileB,
      attachMode: 'fresh-empty',
      detachCurrent: true,
      persistSessionId: SID_B,
    });

    // Step 2: Subsequent tick while fileB still does not exist is a quiet noop (already waiting).
    const step2 = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, reason: 'new' },
      boundPath: undefined,
      pendingSessionId: SID_B,
      pendingSessionFile: fileB,
      pendingAttachMode: 'fresh-empty',
      resumeTargetSessionId: SID_B,
      adopted: false,
      resolveBySessionId: () => undefined,
    });
    expect(step2).toEqual({ kind: 'noop' });

    // Step 3: User sends next message → Pi flushes fileB → attaches fresh-empty.
    writeFileSync(fileB, '');
    const step3 = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, reason: 'new' },
      boundPath: undefined,
      pendingSessionId: SID_B,
      pendingSessionFile: fileB,
      resumeTargetSessionId: SID_B,
      adopted: false,
      resolveBySessionId: () => fileB,
    });
    expect(step3).toEqual({
      kind: 'attach-or-rotate',
      sessionId: SID_B,
      path: fileB,
      attachMode: 'fresh-empty',
      detachCurrent: false,
    });

    // Step 4: Once bound to fileB, steady state is a noop.
    const step4 = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, reason: 'new' },
      boundPath: fileB,
      pendingSessionId: undefined,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_B,
      adopted: false,
      resolveBySessionId: () => fileB,
    });
    expect(step4).toEqual({ kind: 'noop' });
  });

  it('refreshes a pending boundary when the same session announces a newer offset', () => {
    const fileB = join(root, `2026-12-16T00-01-00-000Z_${SID_B}.jsonl`);
    const decision = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, sessionFileOffset: 128, reason: 'resume' },
      boundPath: undefined,
      pendingSessionId: SID_B,
      pendingSessionFile: fileB,
      pendingAttachMode: 'fresh-empty',
      pendingSessionOffset: 100,
      resumeTargetSessionId: SID_B,
      adopted: false,
      resolveBySessionId: () => undefined,
    });
    expect(decision).toEqual({
      kind: 'wait-pending',
      sessionId: SID_B,
      pendingSessionFile: fileB,
      attachMode: 'fresh-empty',
      fromOffset: 128,
      detachCurrent: false,
    });
  });

  it('tracks back-to-back /new (S1 → S2 → S3) without chatting in S2', () => {
    const fileB = join(root, `2026-12-16T00-01-00-000Z_${SID_B}.jsonl`);
    const fileC = join(root, `2026-12-16T00-02-00-000Z_${SID_C}.jsonl`);

    const decision = decidePiSessionRotation({
      observed: { sessionId: SID_C, sessionFile: fileC, reason: 'new' },
      boundPath: undefined,
      pendingSessionId: SID_B,
      pendingSessionFile: fileB,
      resumeTargetSessionId: SID_B,
      adopted: false,
      resolveBySessionId: () => undefined,
    });
    expect(decision).toEqual({
      kind: 'wait-pending',
      sessionId: SID_C,
      pendingSessionFile: fileC,
      attachMode: 'fresh-empty',
      detachCurrent: false,
      persistSessionId: SID_C,
    });
  });

  it('attaches /resume and /fork targets with baseline-existing so old history does not replay', () => {
    const fileA = join(root, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    const fileB = join(root, `2026-12-16T00-01-00-000Z_${SID_B}.jsonl`);
    writeFileSync(fileA, '');
    writeFileSync(fileB, '');

    for (const reason of ['resume', 'fork', 'clone', 'import'] as const) {
      const decision = decidePiSessionRotation({
        observed: { sessionId: SID_B, sessionFile: fileB, reason },
        boundPath: fileA,
        pendingSessionId: undefined,
        pendingSessionFile: undefined,
        resumeTargetSessionId: SID_A,
        adopted: false,
        resolveBySessionId: () => fileB,
      });
      expect(decision).toEqual({
        kind: 'attach-or-rotate',
        sessionId: SID_B,
        path: fileB,
        attachMode: 'baseline-existing',
        detachCurrent: true,
        persistSessionId: SID_B,
      });
    }
  });

  it('treats symlink aliases of the same bound file as a noop (macOS /tmp vs /private/tmp)', () => {
    const realDir = join(root, 'real');
    const linkDir = join(root, 'link');
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);
    const realFile = join(realDir, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    const aliasFile = join(linkDir, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    writeFileSync(realFile, '');

    const decision = decidePiSessionRotation({
      observed: { sessionId: SID_A, sessionFile: aliasFile, reason: 'startup' },
      boundPath: realFile,
      pendingSessionId: undefined,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      resolveBySessionId: () => realFile,
    });
    expect(decision).toEqual({ kind: 'noop' });
  });

  it('applies mapSessionFile for scratch overlays and omits persistSessionId in adopt mode', () => {
    const hostMapped = join(root, 'merged', `2026-12-16T00-01-00-000Z_${SID_B}.jsonl`);
    mkdirSync(join(root, 'merged'), { recursive: true });
    writeFileSync(hostMapped, '');

    const decision = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: `/virtual/path_${SID_B}.jsonl`, reason: 'new' },
      boundPath: undefined,
      pendingSessionId: undefined,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: true,
      mapSessionFile: () => hostMapped,
      resolveBySessionId: () => undefined,
    });
    expect(decision).toEqual({
      kind: 'attach-or-rotate',
      sessionId: SID_B,
      path: hostMapped,
      attachMode: 'fresh-empty',
      detachCurrent: false,
    });
  });

  it('ignores stale pre-spawn state files after a reattach-to-fresh downgrade', () => {
    const fileA = join(root, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    const fileB = join(root, `2026-12-16T00-01-00-000Z_${SID_B}.jsonl`);
    writeFileSync(fileA, '');
    writeFileSync(fileB, '');

    const stale = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, reason: 'new', updatedAtMs: 1_000 },
      boundPath: fileA,
      pendingSessionId: undefined,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      minUpdatedAtMs: 2_000,
      resolveBySessionId: () => fileB,
    });
    expect(stale).toEqual({ kind: 'noop' });

    const fresh = decidePiSessionRotation({
      observed: { sessionId: SID_B, sessionFile: fileB, reason: 'new', updatedAtMs: 2_000 },
      boundPath: fileA,
      pendingSessionId: undefined,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      minUpdatedAtMs: 2_000,
      resolveBySessionId: () => fileB,
    });
    expect(fresh).toMatchObject({ kind: 'attach-or-rotate', sessionId: SID_B, path: fileB });
  });

  it('attaches unbound cold-resumed startup files with baseline-existing unless a turn is pending', () => {
    const fileA = join(root, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    writeFileSync(fileA, '');

    const coldIdle = decidePiSessionRotation({
      observed: { sessionId: SID_A, sessionFile: fileA, reason: 'startup', updatedAtMs: 5_000 },
      boundPath: undefined,
      pendingSessionId: SID_A,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      isResumedSpawn: true,
      hasPendingTurn: false,
      resolveBySessionId: () => fileA,
    });
    expect(coldIdle).toEqual({
      kind: 'attach-or-rotate',
      sessionId: SID_A,
      path: fileA,
      attachMode: 'baseline-existing',
      detachCurrent: false,
    });

    const coldWithPending = decidePiSessionRotation({
      observed: { sessionId: SID_A, sessionFile: fileA, reason: 'startup', updatedAtMs: 5_000 },
      boundPath: undefined,
      pendingSessionId: SID_A,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      isResumedSpawn: true,
      hasPendingTurn: true,
      resolveBySessionId: () => fileA,
    });
    expect(coldWithPending).toEqual({
      kind: 'attach-or-rotate',
      sessionId: SID_A,
      path: fileA,
      attachMode: 'fresh-empty',
      detachCurrent: false,
    });
  });

  it('does not replay history when a model/tree event arrives before the first attach', () => {
    const fileA = join(root, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    writeFileSync(fileA, '');
    const decide = (reason: string, sessionFileOffset?: number) => decidePiSessionRotation({
      observed: { sessionId: SID_A, sessionFile: fileA, reason, ...(sessionFileOffset !== undefined ? { sessionFileOffset } : {}) },
      boundPath: undefined,
      pendingSessionId: SID_A,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      isResumedSpawn: false,
      hasPendingTurn: false,
      resolveBySessionId: () => fileA,
    });
    expect(decide('model-select', 128)).toEqual({
      kind: 'attach-or-rotate', sessionId: SID_A, path: fileA,
      attachMode: 'fresh-empty', fromOffset: 128, detachCurrent: false,
    });
    expect(decide('tree')).toEqual({
      kind: 'attach-or-rotate', sessionId: SID_A, path: fileA,
      attachMode: 'baseline-existing', detachCurrent: false,
    });
  });

  it('uses the session_start offset to hide old same-text history while delivering the pending new turn', () => {
    const fileA = join(root, `2026-12-16T00-00-00-000Z_${SID_A}.jsonl`);
    const now = Date.now();
    const history = [
      { type: 'session', version: 3, id: SID_A, cwd: root },
      { type: 'message', timestamp: new Date(now - 3_000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'continue' }] } },
      { type: 'message', timestamp: new Date(now - 2_000).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'STALE OLD ANSWER' }] } },
    ].map(JSON.stringify).join('\n') + '\n';
    const sessionStartOffset = Buffer.byteLength(history);
    const live = [
      { type: 'message', timestamp: new Date(now - 300).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'continue' }] } },
      { type: 'message', timestamp: new Date(now - 200).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'NEW ANSWER' }] } },
    ].map(JSON.stringify).join('\n') + '\n';
    writeFileSync(fileA, history);
    appendFileSync(fileA, live);

    const action = decidePiSessionRotation({
      observed: { sessionId: SID_A, sessionFile: fileA, sessionFileOffset: sessionStartOffset, reason: 'startup', updatedAtMs: now },
      boundPath: undefined,
      pendingSessionId: SID_A,
      pendingSessionFile: undefined,
      resumeTargetSessionId: SID_A,
      adopted: false,
      isResumedSpawn: true,
      hasPendingTurn: true,
      resolveBySessionId: () => fileA,
    });
    expect(action).toEqual({
      kind: 'attach-or-rotate',
      sessionId: SID_A,
      path: fileA,
      attachMode: 'fresh-empty',
      fromOffset: sessionStartOffset,
      detachCurrent: false,
    });

    const queue = new CodexBridgeQueue(() => now);
    queue.mark('new-turn', 'continue', now - 400);
    const drained = drainPiTranscript(fileA, action.kind === 'attach-or-rotate' ? action.fromOffset ?? 0 : 0, now);
    queue.ingest(drained.events);
    expect(queue.drainEmittable().map(turn => ({ turnId: turn.turnId, finalText: turn.finalText })))
      .toEqual([{ turnId: 'new-turn', finalText: 'NEW ANSWER' }]);
  });
});

describe('Pi sandbox own-dir helpers after /new rotation', () => {
  it('recognizes and adopts rotated cliSessionId transcripts under botmux/<adapterSessionId>', () => {
    const sessionsRoot = join(root, 'sessions');
    const cwd = join(root, 'workspace');
    mkdirSync(cwd, { recursive: true });
    const realCwd = realpathSync(cwd);

    // Unsandboxed session rotated from SID_A to SID_B, writing only SID_B in native cwd bucket.
    const nativeBucket = join(sessionsRoot, piSessionDirName(realCwd));
    mkdirSync(nativeBucket, { recursive: true });
    const rotatedNative = join(nativeBucket, `2026-12-16T00-02-00-000Z_${SID_B}.jsonl`);
    writeFileSync(rotatedNative, JSON.stringify({ type: 'session', version: 3, id: SID_B, cwd: realCwd }) + '\n');

    expect(piSessionUsesBotmuxDir(SID_A, sessionsRoot)).toBe(false);

    // Turning sandbox on adopts SID_B's transcript into botmux/<SID_A>/.
    const adopted = adoptPiTranscriptIntoBotmuxDir(SID_A, cwd, sessionsRoot, undefined, undefined, SID_B);
    expect(adopted).toEqual({
      status: 'copied',
      from: rotatedNative,
      to: join(piBotmuxSessionDirIn(sessionsRoot, SID_A), `2026-12-16T00-02-00-000Z_${SID_B}.jsonl`),
    });

    // Multi-hop `/new` (SID_A -> SID_B -> lazy SID_C) keeps botmux/<SID_A> owned
    // and resolves SID_B to the own-dir copy over the stale native copy.
    expect(piSessionUsesBotmuxDir(SID_A, sessionsRoot)).toBe(true);
    expect(piBotmuxSessionTranscript(SID_A, sessionsRoot, [realCwd], SID_B))
      .toBe(join(piBotmuxSessionDirIn(sessionsRoot, SID_A), `2026-12-16T00-02-00-000Z_${SID_B}.jsonl`));
    expect(findPiTranscriptBySessionId(SID_B, cwd, sessionsRoot, undefined, SID_A))
      .toBe(join(piBotmuxSessionDirIn(sessionsRoot, SID_A), `2026-12-16T00-02-00-000Z_${SID_B}.jsonl`));
  });
});
