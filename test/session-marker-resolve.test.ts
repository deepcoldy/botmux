import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  advanceAncestorSessionTurn,
  extractAntigravityConversationIdFromEnv,
  extractOpencodeSessionIdFromEnv,
  findAncestorSessionMarkerContext,
  findAuthenticatedAncestorSessionContext,
  findLiveSharedServerSessionMarkerContext,
  isLiveSessionMarkerProcessZombie,
  markerBelongsToLiveProcess,
  readProcessStartIdentity,
  resolveSessionContext,
} from '../src/core/session-marker.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import {
  managedOriginCapabilityPath,
  replaceManagedOriginCapabilityFile,
} from '../src/core/managed-origin-capability.js';
import {
  __setDarwinLibprocProviderForTest,
  DARWIN_SZOMB,
  darwinReadParentPid,
  darwinReadProcessLstart,
  formatDarwinProcessLstart,
} from '../src/utils/darwin-libproc.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  findCompletedAntigravityTurnIdsPaired,
  hashAntigravitySubmittedText,
} from '../src/services/antigravity-transcript.js';

const ORIGIN_CHANNEL = 'a'.repeat(64);

// resolveSessionContext is the layer that powers session-id inference for
// `botmux send` / history / bots. Regression guard: a detached/backgrounded
// invocation breaks the process-tree marker walk, and before the env fallback
// it errored with "无法推断 session-id" even though BOTMUX_SESSION_ID was right
// there in the inherited env.
describe('resolveSessionContext()', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bmx-marker-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function writeMarker(pid: number, body: string): void {
    const markersDir = join(dir, '.botmux-cli-pids');
    mkdirSync(markersDir, { recursive: true });
    writeFileSync(join(markersDir, String(pid)), body);
  }

  function writeCapability(
    sessionId: string,
    body: Record<string, unknown>,
    channelId = ORIGIN_CHANNEL,
  ): void {
    replaceManagedOriginCapabilityFile(
      managedOriginCapabilityPath(dir, sessionId, channelId),
      JSON.stringify({ sessionId, channelId, ...body }),
    );
  }

  // A genuine worker marker always names the SAME session as the injected
  // BOTMUX_SESSION_ID (both are written per-spawn for one session); the marker's
  // only edge is carrying the fresh per-turn turnId/dispatchAttempt the env lacks.
  it('prefers the marker (with its fresh turnId) over the env when ancestry resolves', () => {
    writeMarker(process.pid, JSON.stringify({ sessionId: 'env-sid', turnId: 'turn-9' }));
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid', turnId: 'turn-9' });
  });

  it('parses a positive integer dispatchAttempt from the marker', () => {
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-9',
      dispatchAttempt: 2,
    }));
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid', turnId: 'turn-9', dispatchAttempt: 2 });
  });

  it('exposes current-turn capability only through a birth-bound authenticated marker', () => {
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    const marker = { sessionId: 'env-sid', turnId: 'om_live', dispatchAttempt: 1,
      capability: 'ab'.repeat(32), procStart };
    writeMarker(process.pid, JSON.stringify(marker));
    expect(findAuthenticatedAncestorSessionContext(dir, process.pid)).toMatchObject(marker);
    expect(resolveSessionContext(dir, 'env-sid', process.pid)).not.toHaveProperty('capability');
    writeMarker(process.pid, JSON.stringify({ ...marker, procStart: 'stale' }));
    expect(() => findAuthenticatedAncestorSessionContext(dir, process.pid)).toThrow();
  });

  it('preserves the validated execution identity turn on an authenticated marker', () => {
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    const marker = {
      sessionId: 'env-sid', turnId: 'om_envelope',
      identityTurnId: 'schedule:deadbeef:12345678-1234-1234-1234-123456789abc', procStart,
    };
    writeMarker(process.pid, JSON.stringify(marker));
    expect(findAuthenticatedAncestorSessionContext(dir, process.pid)).toMatchObject(marker);

    writeMarker(process.pid, JSON.stringify({ ...marker, identityTurnId: 'om_bad\ninjection' }));
    expect(findAuthenticatedAncestorSessionContext(dir, process.pid)).not.toHaveProperty('identityTurnId');
  });

  it.each([0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1])(
    'ignores an invalid marker dispatchAttempt (%s)',
    (dispatchAttempt) => {
      writeMarker(process.pid, JSON.stringify({ sessionId: 'env-sid', dispatchAttempt }));
      const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
      expect(ctx?.sessionId).toBe('env-sid');
      expect(ctx?.dispatchAttempt).toBeUndefined();
    },
  );

  // ── Recycled-PID misroute guard (the cross-bot leak these fixes address) ──
  // The kernel recycles PID numbers; a since-exited session's marker file left on
  // a reused PID must never route THIS process's send into that stale session.
  it('rejects a legacy marker whose session differs from env (the cross-bot leak) → env fallback', () => {
    // Reproduces the incident: a June legacy marker (no procStart) on a recycled
    // low PID named a DIFFERENT bot's long-closed session. The marker walk must
    // skip it and fall back to the authoritative inherited env session id.
    writeMarker(process.pid, JSON.stringify({ sessionId: 'stale-other-bot-sid', turnId: null }));
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid' });
  });

  it('rejects a marker whose procStart ≠ the live process (recycled PID with a birth-stamp)', () => {
    // A newer marker carries procStart; if it disagrees with the live process the
    // PID was recycled onto us — skip even when it happens to match the env sid.
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid', turnId: 'turn-x', procStart: '1', // 1 tick ≠ any real start
    }));
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid' }); // env fallback, marker's turnId dropped
  });

  it('honors a marker whose procStart MATCHES the live process (genuine ancestor)', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid', turnId: 'turn-live', procStart: liveStart,
    }));
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid', turnId: 'turn-live' });
  });

  it('honors a live legacy marker (no procStart) that matches env — zero regression for old-format sessions', () => {
    // 700+ live sessions in the fleet still carry pre-procStart markers. As long
    // as the sid matches the inherited env, they stay fully trusted.
    writeMarker(process.pid, JSON.stringify({ sessionId: 'env-sid', turnId: 'turn-legacy' }));
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid', turnId: 'turn-legacy' });
  });

  it('trusts a live legacy marker when no env is available to contradict it', () => {
    // host-command-context passes envSessionId=undefined ("am I in a session?").
    // With nothing to disprove and a live PID, the marker is honored as before.
    writeMarker(process.pid, JSON.stringify({ sessionId: 'only-marker-sid', turnId: 't' }));
    const ctx = resolveSessionContext(dir, undefined, process.pid);
    expect(ctx).toEqual({ sessionId: 'only-marker-sid', turnId: 't' });
  });


  it('falls back to BOTMUX_SESSION_ID when the marker walk finds nothing (detached/backgrounded)', () => {
    // No markers dir at all → ancestry walk returns null, the detached case.
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid' });
  });

  it('uses the protected per-session capability snapshot when PID markers are hidden', () => {
    writeCapability('env-sid', {
      capability: 'ab'.repeat(32),
      turnId: 'turn-protected',
      dispatchAttempt: 3,
    });
    expect(resolveSessionContext(dir, 'env-sid', process.pid, ORIGIN_CHANNEL)).toEqual({
      sessionId: 'env-sid',
      turnId: 'turn-protected',
      dispatchAttempt: 3,
    });
  });

  it('prefers a live marker over a residual same-session capability snapshot', () => {
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-live',
      dispatchAttempt: 1,
    }));
    writeCapability('env-sid', {
      capability: 'bc'.repeat(32),
      turnId: 'turn-residual',
      dispatchAttempt: 4,
    });
    expect(resolveSessionContext(dir, 'env-sid', process.pid, ORIGIN_CHANNEL)).toEqual({
      sessionId: 'env-sid',
      turnId: 'turn-live',
      dispatchAttempt: 1,
    });
  });

  it('rejects a foreign-session marker and uses this session’s own capability snapshot instead', () => {
    // marker names a DIFFERENT session than env → recycled-PID collision. It must
    // be skipped, and resolution must land on env-sid's own capability snapshot,
    // never blending the foreign marker's fields in.
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'foreign-sid',
      turnId: 'turn-marker',
      dispatchAttempt: 1,
    }));
    writeCapability('env-sid', {
      capability: 'cd'.repeat(32),
      turnId: 'turn-protected',
      dispatchAttempt: 2,
    });
    expect(resolveSessionContext(dir, 'env-sid', process.pid, ORIGIN_CHANNEL)).toEqual({
      sessionId: 'env-sid',
      turnId: 'turn-protected',
      dispatchAttempt: 2,
    });
  });

  it('does not read a capability snapshot from another pane channel', () => {
    writeCapability('env-sid', {
      capability: 'de'.repeat(32),
      turnId: 'turn-other-pane',
      dispatchAttempt: 5,
    });

    expect(resolveSessionContext(
      dir,
      'env-sid',
      process.pid,
      'b'.repeat(64),
    )).toEqual({ sessionId: 'env-sid' });
  });

  it('falls back to env when the matched marker is empty/legacy (no usable sessionId)', () => {
    writeMarker(process.pid, ''); // legacy empty marker
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx).toEqual({ sessionId: 'env-sid' });
  });

  it('returns null when neither marker nor env can identify a session', () => {
    expect(resolveSessionContext(dir, undefined, process.pid)).toBeNull();
  });

  it('does not invent a turnId on the env path', () => {
    const ctx = resolveSessionContext(dir, 'env-sid', process.pid);
    expect(ctx?.turnId).toBeUndefined();
  });

  it('never falls back to an ambient PATH ps probe on Linux', () => {
    if (process.platform !== 'linux') return;
    const fakeBin = join(dir, 'bin');
    const touched = join(dir, 'ambient-ps-ran');
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'ps'), `#!/bin/sh\ntouch ${JSON.stringify(touched)}\n`, { mode: 0o700 });
    const previousPath = process.env.PATH;
    process.env.PATH = fakeBin;
    try {
      expect(readProcessStartIdentity(999_999_999)).toBeUndefined();
      expect(existsSync(touched)).toBe(false);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it('parses queued type-ahead turns and advances to the next turn', () => {
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-1',
      dispatchAttempt: 1,
      queuedTurnId: 'turn-2',
      queuedTurns: [
        { turnId: 'turn-2', dispatchAttempt: 2 },
        { turnId: 'turn-3', dispatchAttempt: 1 },
      ],
    }));

    const markerCtx = findAncestorSessionMarkerContext(dir, process.pid, 'env-sid');
    expect(markerCtx).toEqual({
      sessionId: 'env-sid',
      turnId: 'turn-1',
      dispatchAttempt: 1,
      markerPid: process.pid,
      queuedTurnId: 'turn-2',
      queuedTurns: [
        { turnId: 'turn-2', dispatchAttempt: 2 },
        { turnId: 'turn-3', dispatchAttempt: 1 },
      ],
    });

    // Mismatched consumed turn does not advance
    const mismatch = advanceAncestorSessionTurn(dir, process.pid, 'wrong-turn');
    expect(mismatch).toEqual({ advanced: false, turnId: 'turn-1' });

    // Matching consumed turn advances to turn-2
    const adv1 = advanceAncestorSessionTurn(dir, process.pid, 'turn-1');
    expect(adv1).toEqual({ advanced: true, turnId: 'turn-2' });

    const step1 = findAncestorSessionMarkerContext(dir, process.pid, 'env-sid');
    expect(step1?.turnId).toBe('turn-2');
    expect(step1?.dispatchAttempt).toBe(2);
    expect(step1?.queuedTurnId).toBe('turn-3');
    expect(step1?.queuedTurns).toEqual([{ turnId: 'turn-3', dispatchAttempt: 1 }]);

    // Advances to turn-3
    const adv2 = advanceAncestorSessionTurn(dir, process.pid, 'turn-2');
    expect(adv2).toEqual({ advanced: true, turnId: 'turn-3' });

    const step2 = findAncestorSessionMarkerContext(dir, process.pid, 'env-sid');
    expect(step2?.turnId).toBe('turn-3');
    expect(step2?.dispatchAttempt).toBe(1);
    expect(step2?.queuedTurnId).toBeUndefined();
    expect(step2?.queuedTurns).toBeUndefined();

    // No more queued turns
    const adv3 = advanceAncestorSessionTurn(dir, process.pid, 'turn-3');
    expect(adv3).toEqual({ advanced: false, turnId: 'turn-3' });
  });

  it('preserves Antigravity reconcile hints while advancing queued turns', () => {
    const hint = {
      textSha256: 'a'.repeat(64),
      sampledTranscriptPath: '/tmp/transcript.jsonl',
      minByteOffset: 42,
      skipPriorMatches: 1,
    };
    const nextHint = { textSha256: 'b'.repeat(64), minByteOffset: 0 };
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-1',
      queuedTurns: [
        { turnId: 'turn-2', antigravityReconcileHint: hint },
        { turnId: 'turn-3', antigravityReconcileHint: nextHint },
      ],
    }));

    expect(findAncestorSessionMarkerContext(dir, process.pid, 'env-sid')?.queuedTurns?.[0]
      .antigravityReconcileHint).toEqual(hint);
    expect(advanceAncestorSessionTurn(dir, process.pid, 'turn-1')).toEqual({ advanced: true, turnId: 'turn-2' });

    const advanced = JSON.parse(readFileSync(join(dir, '.botmux-cli-pids', String(process.pid)), 'utf8'));
    expect(advanced.antigravityReconcileHint).toEqual(hint);
    expect(advanced.queuedTurns).toHaveLength(1);
    expect(advanced.queuedTurns[0].antigravityReconcileHint).toEqual(nextHint);
  });

  it('drops malformed Antigravity reconcile hints without blocking turn advancement', () => {
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-1',
      queuedTurns: [{
        turnId: 'turn-2',
        antigravityReconcileHint: { textSha256: 'not-a-sha256', minByteOffset: -1 },
      }],
    }));

    expect(findAncestorSessionMarkerContext(dir, process.pid, 'env-sid')?.queuedTurns?.[0]
      .antigravityReconcileHint).toBeUndefined();
    expect(advanceAncestorSessionTurn(dir, process.pid, 'turn-1')).toEqual({ advanced: true, turnId: 'turn-2' });
    const advanced = JSON.parse(readFileSync(join(dir, '.botmux-cli-pids', String(process.pid)), 'utf8'));
    expect(advanced.turnId).toBe('turn-2');
    expect(advanced.antigravityReconcileHint).toBeUndefined();
  });

  it.each([
    { minByteOffset: -1 },
    { minByteOffset: 0.5 },
    { sampledTranscriptPath: '' },
    { skipPriorMatches: -1 },
  ])('rejects the whole hint when an optional field is invalid: %j', badField => {
    const prompt = '[定时任务] 相同提示词';
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'schedule:old',
      queuedTurns: [{
        turnId: 'schedule:new',
        antigravityReconcileHint: { textSha256: hashAntigravitySubmittedText(prompt), ...badField },
      }],
    }));
    expect(advanceAncestorSessionTurn(dir, process.pid, 'schedule:old')).toEqual({ advanced: true, turnId: 'schedule:new' });

    const advanced = JSON.parse(readFileSync(join(dir, '.botmux-cli-pids', String(process.pid)), 'utf8'));
    expect(advanced.antigravityReconcileHint).toBeUndefined();
    const hint = advanced.antigravityReconcileHint;
    const transcript = join(dir, 'transcript_full.jsonl');
    const compactTranscript = join(dir, 'transcript.jsonl');
    const content = [
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' }),
    ].join('\n') + '\n';
    writeFileSync(transcript, content);
    writeFileSync(compactTranscript, content);
    // The transcript contains only an older completed occurrence. A weakened
    // parser would retain the hash, drop the bad offset and falsely complete it.
    expect([...findCompletedAntigravityTurnIdsPaired(transcript, [{
      turnId: 'schedule:new',
      ...(hint ? { submittedTextSha256: hint.textSha256 } : {}),
    }]).completed]).toEqual([]);
  });

  it('handles single legacy queuedTurnId when advancing turn', () => {
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-old',
      queuedTurnId: 'turn-next',
    }));

    const adv = advanceAncestorSessionTurn(dir, process.pid, 'turn-old');
    expect(adv).toEqual({ advanced: true, turnId: 'turn-next' });

    const step = findAncestorSessionMarkerContext(dir, process.pid, 'env-sid');
    expect(step?.turnId).toBe('turn-next');
    expect(step?.queuedTurnId).toBeUndefined();
    expect(step?.queuedTurns).toBeUndefined();
  });

  it('preserves trustedCaller and trustedController across queued turns when advancing', () => {
    const callerA = {
      requestUserOpenId: 'ou_caller_a',
      requestUserUnionId: 'on_caller_a',
      requestLarkAppId: 'cli_app',
      senderType: 'user' as const,
    };
    const callerB = {
      requestUserOpenId: 'ou_caller_b',
      requestUserUnionId: 'on_caller_b',
      requestLarkAppId: 'cli_app',
      senderType: 'user' as const,
    };
    writeMarker(process.pid, JSON.stringify({
      sessionId: 'env-sid',
      turnId: 'turn-1',
      trustedCaller: callerA,
      queuedTurns: [
        { turnId: 'turn-2', dispatchAttempt: 1, trustedCaller: callerB },
      ],
    }));

    const adv = advanceAncestorSessionTurn(dir, process.pid, 'turn-1');
    expect(adv).toEqual({ advanced: true, turnId: 'turn-2' });

    const step = findAncestorSessionMarkerContext(dir, process.pid, 'env-sid');
    expect(step?.turnId).toBe('turn-2');
    expect(step?.trustedCaller).toEqual(callerB);
    expect(step?.steerPromotedTurn).toBe(true);
  });
});

// A successor worker adopts the turn a reattached CLI's marker records, so the
// marker must have been written for THIS live process of THIS session.
describe('markerBelongsToLiveProcess()', () => {
  const liveStart = readProcessStartIdentity(process.pid);
  const marker = (body: Record<string, unknown>): string =>
    JSON.stringify({ sessionId: 'sid', turnId: 'turn-1', ...body });

  it('accepts the marker this session wrote for the live process', () => {
    expect(liveStart).toBeTruthy();
    expect(markerBelongsToLiveProcess(marker({ procStart: liveStart }), { sessionId: 'sid', procStart: liveStart }))
      .toBe(true);
  });

  it('rejects a recycled PID leftover, another session, and a marker without a birth stamp', () => {
    const live = { sessionId: 'sid', procStart: liveStart };
    expect(markerBelongsToLiveProcess(marker({ procStart: '1' }), live)).toBe(false);
    expect(markerBelongsToLiveProcess(marker({ procStart: liveStart, sessionId: 'other-sid' }), live)).toBe(false);
    expect(markerBelongsToLiveProcess(marker({}), live)).toBe(false);
    expect(markerBelongsToLiveProcess('sid', live)).toBe(false); // legacy plain-text marker
  });

  it('rejects an unstamped marker when the live birth time is unreadable too', () => {
    expect(markerBelongsToLiveProcess(marker({}), { sessionId: 'sid', procStart: undefined })).toBe(false);
  });
});

describe('Darwin libproc lstart formatting and ancestor walk (#5290)', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  afterEach(() => {
    __setDarwinLibprocProviderForTest(null);
    Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('formats XNU startTvsec to match POSIX LANG=C ps -o lstart= layout', () => {
    // 2026-12-08T07:27:50Z (single-digit day must be space-padded)
    expect(formatDarwinProcessLstart(BigInt(Date.UTC(2026, 11, 8, 7, 27, 50) / 1000), 'UTC0'))
      .toBe('Tue Dec  8 07:27:50 2026');
    // 2026-11-27T19:32:34Z (double-digit day)
    expect(formatDarwinProcessLstart(BigInt(Date.UTC(2026, 10, 27, 19, 32, 34) / 1000), 'UTC0'))
      .toBe('Fri Nov 27 19:32:34 2026');
    expect(formatDarwinProcessLstart(BigInt(Date.UTC(2026, 11, 8, 7, 27, 50) / 1000), 'America/Los_Angeles'))
      .toBe('Mon Dec  7 23:27:50 2026');
    expect(formatDarwinProcessLstart(BigInt(Date.UTC(2026, 11, 8, 8, 0, 0) / 1000), 'America/Los_Angeles'))
      .toBe('Tue Dec  8 00:00:00 2026');
  });

  it.skipIf(process.platform === 'win32')('keeps marker identity stable across writer and reader TZ in the libproc walk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-marker-tz-'));
    const runProbe = (mode: 'write' | 'read', timeZone: string) => {
      const source = `
        import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        const libproc = await import('./src/utils/darwin-libproc.js');
        const processIdentity = await import('./src/utils/process-identity.js');
        const marker = await import('./src/core/session-marker.js');
        const dir = ${JSON.stringify(dir)};
        const startTvsec = BigInt(Date.UTC(2026, 11, 8, 7, 27, 50) / 1000);
        const info = (pid, ppid) => ({
          pid, ppid, uid: 501, status: 2, comm: 'probe', name: 'probe', startTvsec, startTvusec: 123456n,
        });
        libproc.__setDarwinLibprocProviderForTest({
          readProcessBsdInfo(pid) {
            if (pid === 2000000001) return info(pid, 1);
            if (pid === 2000000002) return info(pid, 2000000001);
            return undefined;
          },
        });
        const markersDir = join(dir, '.botmux-cli-pids');
        const markerPath = join(markersDir, '2000000001');
        if (${JSON.stringify(mode)} === 'write') {
          mkdirSync(markersDir, { recursive: true });
          const procStart = processIdentity.readProcessStartIdentity(2000000001);
          writeFileSync(markerPath, JSON.stringify({ sessionId: 'sid', turnId: 'turn-1', procStart }));
          console.log(JSON.stringify({ procStart }));
        } else {
          const stored = JSON.parse(readFileSync(markerPath, 'utf8'));
          const liveStart = processIdentity.readProcessStartIdentity(2000000001);
          const ctx = marker.findAncestorSessionMarkerContext(dir, 2000000002, 'sid');
          console.log(JSON.stringify({ stored: stored.procStart, liveStart, ctx }));
        }
      `;
      return spawnSyncTsEvalWithRepoImports(source, {
        cwd: process.cwd(),
        env: { ...process.env, TZ: timeZone },
        encoding: 'utf8',
        timeout: 20_000,
      });
    };

    try {
      const writer = runProbe('write', 'America/Los_Angeles');
      expect(writer.status, writer.stderr).toBe(0);
      const written = JSON.parse(writer.stdout.trim());
      expect(written.procStart).toBeTruthy();

      const reader = runProbe('read', 'Asia/Tokyo');
      expect(reader.status, reader.stderr).toBe(0);
      const resolved = JSON.parse(reader.stdout.trim());
      expect(resolved.liveStart).toBe(written.procStart);
      expect(resolved.ctx).toMatchObject({ sessionId: 'sid', turnId: 'turn-1', markerPid: 2_000_000_001 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed instead of throwing when a Darwin provider read fails', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    __setDarwinLibprocProviderForTest({
      readProcessBsdInfo: () => { throw new Error('injected libproc failure'); },
    } as any);
    expect(() => darwinReadProcessLstart(2_000_000_001)).not.toThrow();
    expect(darwinReadProcessLstart(2_000_000_001)).toBeUndefined();
    expect(() => darwinReadParentPid(2_000_000_001)).not.toThrow();
    expect(darwinReadParentPid(2_000_000_001)).toBeUndefined();
  });
});

describe('resolveSessionContext() Antigravity shared-server fallback', () => {
  const CONV_ID = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
  const SUBAGENT_CONV_ID = 'f7425129-8cdf-4cd2-952a-abed5ec354fe';
  const SHARED = {
    transport: 'agy-connect',
    serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
    home: '/home/test',
  };
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bmx-agy-marker-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function writeMarker(pid: number, body: Record<string, unknown>): void {
    const markersDir = join(dir, '.botmux-cli-pids');
    mkdirSync(markersDir, { recursive: true });
    writeFileSync(join(markersDir, String(pid)), JSON.stringify(body));
  }

  it('resolves the unique active agy-connect session and adopts its live thin-client marker turn context', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-shared': {
        sessionId: 'sid-shared',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    const caller = {
      requestUserOpenId: 'ou_user_1',
      requestUserUnionId: 'on_user_1',
      requestLarkAppId: 'cli_agy_a',
      senderType: 'user' as const,
    };
    writeMarker(process.pid, {
      sessionId: 'sid-shared',
      turnId: 'om_turn_live',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
      trustedCaller: caller,
      trustedController: caller,
      procStart: liveStart,
      capability: 'ab'.repeat(32),
    });

    // Broken ancestry (startPid=1) + no BOTMUX_SESSION_ID simulates a tool
    // shell spawned under antigravity-cli-daemon.
    const ctx = resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    });
    expect(ctx).toEqual({
      sessionId: 'sid-shared',
      turnId: 'om_turn_live',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
      trustedCaller: caller,
      trustedController: caller,
    });
    expect(ctx).not.toHaveProperty('capability');
  });

  it('prefers ANTIGRAVITY_ROOT_CONVERSATION_ID over a subagent ANTIGRAVITY_CONVERSATION_ID and fails closed on empty/blank/malformed ROOT', () => {
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-parent': {
        sessionId: 'sid-parent',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    expect(extractAntigravityConversationIdFromEnv({
      ANTIGRAVITY_ROOT_CONVERSATION_ID: CONV_ID,
      ANTIGRAVITY_CONVERSATION_ID: SUBAGENT_CONV_ID,
    })).toBe(CONV_ID);

    // P1-3: ROOT present as empty, whitespace-only, or malformed MUST fail closed
    // instead of falling back to ANTIGRAVITY_CONVERSATION_ID.
    for (const badRoot of ['', '   ', 'not-a-uuid']) {
      expect(extractAntigravityConversationIdFromEnv({
        ANTIGRAVITY_ROOT_CONVERSATION_ID: badRoot,
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      })).toBeUndefined();
      expect(resolveSessionContext(dir, undefined, 1, undefined, {
        ANTIGRAVITY_ROOT_CONVERSATION_ID: badRoot,
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      })).toBeNull();
    }

    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_ROOT_CONVERSATION_ID: CONV_ID,
      ANTIGRAVITY_CONVERSATION_ID: SUBAGENT_CONV_ID,
    })).toEqual({ sessionId: 'sid-parent' });
  });

  it('normalizes uppercase Antigravity UUIDs to match lowercase persisted cliSessionId', () => {
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-upper': {
        sessionId: 'sid-upper',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID.toLowerCase(),
        sharedServer: SHARED,
      },
    });
    expect(extractAntigravityConversationIdFromEnv({
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID.toUpperCase(),
    })).toBe(CONV_ID.toLowerCase());
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID.toUpperCase(),
    })).toEqual({ sessionId: 'sid-upper' });
  });

  it('rejects ambiguous multiple live markers for the same session and returns sessionId only', () => {
    const selfStart = readProcessStartIdentity(process.pid);
    const parentStart = readProcessStartIdentity(process.ppid);
    if (!selfStart || !parentStart || process.ppid <= 1 || process.pid === process.ppid) return;
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-shared': {
        sessionId: 'sid-shared',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-shared',
      turnId: 'om_turn_a',
      procStart: selfStart,
    });
    writeMarker(process.ppid, {
      sessionId: 'sid-shared',
      turnId: 'om_turn_b',
      procStart: parentStart,
    });
    // Both markers are live with valid birth stamps -> fail closed on turn fields.
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toEqual({ sessionId: 'sid-shared' });
  });

  it.skipIf(process.platform !== 'linux')('rejects a Linux zombie thin-client marker even when procStart matches', async () => {
    const { spawn } = await import('node:child_process');
    const { isLinuxZombie } = await import('../src/utils/process-identity.js');
    // Spawn a tiny Python holder that forks an immediate-exit child without
    // reaping it until stdin closes, producing a real Linux 'Z' zombie PID.
    const holder = spawn('python3', [
      '-c',
      'import os, sys\npid = os.fork()\nif pid == 0:\n  os._exit(0)\nprint(pid, flush=True)\nsys.stdin.read()\nos.waitpid(pid, 0)\n',
    ], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      const zpidText = await new Promise<string>((resolve, reject) => {
        let buf = '';
        holder.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n')) resolve(buf.trim());
        });
        holder.on('error', reject);
      });
      const zpid = Number(zpidText);
      expect(Number.isSafeInteger(zpid) && zpid > 1).toBe(true);
      // Wait briefly for child to transition to Z state.
      const deadline = Date.now() + 2_000;
      while (!isLinuxZombie(zpid) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(isLinuxZombie(zpid)).toBe(true);
      const zombieStart = readProcessStartIdentity(zpid);
      expect(zombieStart).toBeTruthy();

      seedPersistedSessionRows(dir, 'cli_agy_a', {
        'sid-shared': {
          sessionId: 'sid-shared',
          status: 'active',
          cliId: 'antigravity',
          cliSessionId: CONV_ID,
          sharedServer: SHARED,
        },
      });
      writeMarker(zpid, {
        sessionId: 'sid-shared',
        turnId: 'om_zombie_turn',
        dispatchAttempt: 3,
        procStart: zombieStart,
      });

      // Zombie PID has matching procStart, yet MUST be rejected for turn fields.
      expect(resolveSessionContext(dir, undefined, 1, undefined, {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      })).toEqual({ sessionId: 'sid-shared' });
    } finally {
      holder.stdin.end();
      await new Promise<void>(resolve => holder.once('close', () => resolve()));
    }
  });

  it('rejects a standalone Antigravity session without agy-connect sharedServer binding', () => {
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-standalone': {
        sessionId: 'sid-standalone',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
      },
    });
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toBeNull();
  });

  it('fails closed when multiple active sessions match the same cliSessionId', () => {
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-1': {
        sessionId: 'sid-1',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    seedPersistedSessionRows(dir, 'cli_agy_b', {
      'sid-2': {
        sessionId: 'sid-2',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
      },
    });
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toBeNull();
  });

  it('ignores dead, recycled, or unstamped thin-client markers and returns sessionId only', () => {
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-shared': {
        sessionId: 'sid-shared',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    // Dead PID
    writeMarker(999_999_999, {
      sessionId: 'sid-shared',
      turnId: 'om_dead',
      procStart: '12345',
    });
    // Recycled PID (live process.pid, wrong procStart)
    writeMarker(process.pid, {
      sessionId: 'sid-shared',
      turnId: 'om_recycled',
      procStart: '1',
    });
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toEqual({ sessionId: 'sid-shared' });

    // Unstamped marker on live PID must also be ignored
    writeMarker(process.pid, {
      sessionId: 'sid-shared',
      turnId: 'om_unstamped',
    });
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toEqual({ sessionId: 'sid-shared' });
  });

  it('keeps BOTMUX_SESSION_ID authoritative when both env vars are present and recovers turnId only when they name the same session', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-shared': {
        sessionId: 'sid-shared',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-shared',
      turnId: 'om_same_session',
      procStart: liveStart,
    });
    // Different explicit sessionId: stays authoritative and never borrows sid-shared's marker.
    expect(resolveSessionContext(dir, 'sid-explicit', 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toEqual({ sessionId: 'sid-explicit' });

    // Same sessionId (e.g. second-stage turnId lookup): recovers live thin-client turnId.
    expect(resolveSessionContext(dir, 'sid-shared', 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toEqual({ sessionId: 'sid-shared', turnId: 'om_same_session' });
  });

  it('findLiveSharedServerSessionMarkerContext returns markerPid and turn tuple without capability', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-shared': {
        sessionId: 'sid-shared',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-shared',
      turnId: 'om_turn_77',
      dispatchAttempt: 3,
      linkRefMode: 'enabled',
      capability: 'must-never-leak',
      procStart: liveStart,
    });

    const resolved = findLiveSharedServerSessionMarkerContext(dir, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    });
    expect(resolved).toEqual({
      sessionId: 'sid-shared',
      turnId: 'om_turn_77',
      dispatchAttempt: 3,
      linkRefMode: 'enabled',
      markerPid: process.pid,
    });
    expect((resolved as Record<string, unknown>)?.capability).toBeUndefined();

    // Conflicting explicit envSessionId fails closed.
    expect(findLiveSharedServerSessionMarkerContext(dir, 'sid-other', {
      ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
    })).toBeNull();
  });

  it('classifies Darwin SZOMB and missing BSD info as zombie/exited in isLiveSessionMarkerProcessZombie', () => {
    expect(isLiveSessionMarkerProcessZombie(4242, {
      platform: 'darwin',
      darwinReadBsdInfoFn: () => ({ status: DARWIN_SZOMB }),
    })).toBe(true);
    expect(isLiveSessionMarkerProcessZombie(4242, {
      platform: 'darwin',
      darwinReadBsdInfoFn: () => undefined,
    })).toBe(true);
    expect(isLiveSessionMarkerProcessZombie(4242, {
      platform: 'darwin',
      darwinReadBsdInfoFn: () => ({ status: 2 }),
    })).toBe(false);
    expect(isLiveSessionMarkerProcessZombie(4242, {
      platform: 'linux',
      isLinuxZombieFn: () => true,
    })).toBe(true);
    expect(isLiveSessionMarkerProcessZombie(4242, {
      platform: 'linux',
      isLinuxZombieFn: () => false,
    })).toBe(false);
  });
});

describe('OpenCode 2 shared-service resolution via OPENCODE_SESSION_ID', () => {
  const OPENCODE_SID = 'ses_0123456789abcdef0123456789';
  const AGY_CONV_ID = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
  const SHARED = {
    transport: 'agy-connect' as const,
    serverFile: '/tmp/agy-server.json',
    home: '/tmp/agy-home',
  };
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bmx-oc2-marker-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function writeMarker(pid: number, body: Record<string, unknown>): void {
    const markersDir = join(dir, '.botmux-cli-pids');
    mkdirSync(markersDir, { recursive: true });
    writeFileSync(join(markersDir, String(pid)), JSON.stringify(body));
  }

  it('extracts valid ses_* OPENCODE_SESSION_ID values and rejects malformed ones', () => {
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: OPENCODE_SID })).toBe(OPENCODE_SID);
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: `  ${OPENCODE_SID}  ` })).toBe(OPENCODE_SID);
    expect(extractOpencodeSessionIdFromEnv({})).toBeUndefined();
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: '' })).toBeUndefined();
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: '   ' })).toBeUndefined();
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: 'ses_' })).toBeUndefined();
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: 'not-a-session' })).toBeUndefined();
    expect(extractOpencodeSessionIdFromEnv({ OPENCODE_SESSION_ID: 'ses_bad-id' })).toBeUndefined();
  });

  it('resolves unique active opencode2 session and recovers live marker turn context without capability', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-oc2': {
        sessionId: 'sid-oc2',
        status: 'active',
        cliId: 'opencode2',
        cliSessionId: OPENCODE_SID,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_turn_1',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
      capability: 'must-never-leak',
      procStart: liveStart,
    });

    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_turn_1',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
    });
    expect(resolveSessionContext(dir, 'sid-oc2', 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_turn_1',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
    });

    expect(resolveSessionContext(dir, 'sid-stale-ambient', 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_turn_1',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
    });

    const resolved = findLiveSharedServerSessionMarkerContext(dir, 'sid-stale-ambient', {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    });
    expect(resolved).toEqual({
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_turn_1',
      dispatchAttempt: 2,
      linkRefMode: 'enabled',
      markerPid: process.pid,
    });
    expect((resolved as Record<string, unknown>)?.capability).toBeUndefined();
  });

  it('lets unique opencode2 identity outrank stale env while invalid and duplicate bindings fail closed', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-v1': {
        sessionId: 'sid-v1',
        status: 'active',
        cliId: 'opencode',
        cliSessionId: OPENCODE_SID,
      },
      'sid-closed': {
        sessionId: 'sid-closed',
        status: 'closed',
        cliId: 'opencode2',
        cliSessionId: OPENCODE_SID,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-v1',
      turnId: 'om_wrong_cli',
      procStart: liveStart,
    });
    expect(findLiveSharedServerSessionMarkerContext(dir, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
    // No active opencode2 match: OpenCode v1 keeps its explicit-env behavior.
    expect(resolveSessionContext(dir, 'sid-v1', 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({ sessionId: 'sid-v1' });

    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-oc2-1': {
        sessionId: 'sid-oc2-1',
        status: 'active',
        cliId: 'opencode2',
        cliSessionId: OPENCODE_SID,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-oc2-1',
      turnId: 'om_oc2_live',
      procStart: liveStart,
    });
    expect(findLiveSharedServerSessionMarkerContext(dir, 'sid-stale-ambient', {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({
      sessionId: 'sid-oc2-1',
      turnId: 'om_oc2_live',
      markerPid: process.pid,
    });
    expect(resolveSessionContext(dir, 'sid-stale-ambient', 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({ sessionId: 'sid-oc2-1', turnId: 'om_oc2_live' });

    seedPersistedSessionRows(dir, 'cli_oc2_b', {
      'sid-oc2-2': {
        sessionId: 'sid-oc2-2',
        status: 'active',
        cliId: 'opencode2',
        cliSessionId: OPENCODE_SID,
      },
    });
    expect(findLiveSharedServerSessionMarkerContext(dir, 'sid-stale-ambient', {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
    expect(resolveSessionContext(dir, 'sid-stale-ambient', 1, undefined, {
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
  });

  it('rejects a vanished native binding for known opencode2 ambient while preserving v1 env', () => {
    const env = { OPENCODE_SESSION_ID: OPENCODE_SID };
    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-ambient': {
        sessionId: 'sid-ambient', status: 'active', cliId: 'opencode2', cliSessionId: 'ses_ambientAAAAAAAAAAAAAAAA',
      },
      'sid-current': {
        sessionId: 'sid-current', status: 'active', cliId: 'opencode2', cliSessionId: OPENCODE_SID,
      },
    });
    expect(resolveSessionContext(dir, 'sid-ambient', 1, undefined, env)).toEqual({ sessionId: 'sid-current' });
    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-current': {
        sessionId: 'sid-current', status: 'closed', cliId: 'opencode2', cliSessionId: OPENCODE_SID,
      },
    });
    expect(resolveSessionContext(dir, 'sid-ambient', 1, undefined, env)).toBeNull();

    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-ambient': {
        sessionId: 'sid-ambient', status: 'active', cliId: 'opencode', cliSessionId: 'ses_ambientAAAAAAAAAAAAAAAA',
      },
      'sid-current': {
        sessionId: 'sid-current', status: 'closed', cliId: 'opencode', cliSessionId: OPENCODE_SID,
      },
    });
    expect(resolveSessionContext(dir, 'sid-ambient', 1, undefined, env)).toEqual({ sessionId: 'sid-ambient' });
  });

  it('does not fall back to ambient env when the OpenCode identity store is unreadable', () => {
    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-oc2': {
        sessionId: 'sid-oc2', status: 'active', cliId: 'opencode2', cliSessionId: OPENCODE_SID,
      },
    });
    const corruptStore = join(dir, 'session-stores', 'cli_z_corrupt');
    mkdirSync(corruptStore, { recursive: true });
    writeFileSync(join(corruptStore, 'sessions.db'), 'not a sqlite database');
    const env = { OPENCODE_SESSION_ID: OPENCODE_SID };
    expect(findLiveSharedServerSessionMarkerContext(dir, 'sid-stale-ambient', env)).toBeNull();
    expect(resolveSessionContext(dir, 'sid-stale-ambient', 1, undefined, env)).toBeNull();
  });

  it('findLiveSharedServerSessionMarkerContext fails closed when Antigravity and OpenCode 2 ids conflict, and succeeds when only one matches', () => {
    const liveStart = readProcessStartIdentity(process.pid);
    expect(liveStart).toBeTruthy();
    seedPersistedSessionRows(dir, 'cli_oc2_a', {
      'sid-oc2': {
        sessionId: 'sid-oc2',
        status: 'active',
        cliId: 'opencode2',
        cliSessionId: OPENCODE_SID,
      },
    });
    writeMarker(process.pid, {
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_only',
      procStart: liveStart,
    });

    // Ambient unrelated Antigravity UUID (no matching active agy-connect session)
    // must not block the valid OpenCode 2 session match.
    expect(findLiveSharedServerSessionMarkerContext(dir, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: AGY_CONV_ID,
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toEqual({
      sessionId: 'sid-oc2',
      turnId: 'om_oc2_only',
      markerPid: process.pid,
    });

    // Once both ids resolve to DIFFERENT active Botmux sessions, fail closed.
    seedPersistedSessionRows(dir, 'cli_agy_a', {
      'sid-agy': {
        sessionId: 'sid-agy',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: AGY_CONV_ID,
        sharedServer: SHARED,
      },
    });
    expect(findLiveSharedServerSessionMarkerContext(dir, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: AGY_CONV_ID,
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
    expect(resolveSessionContext(dir, undefined, 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: AGY_CONV_ID,
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
    expect(resolveSessionContext(dir, 'sid-oc2', 1, undefined, {
      ANTIGRAVITY_CONVERSATION_ID: AGY_CONV_ID,
      OPENCODE_SESSION_ID: OPENCODE_SID,
    })).toBeNull();
  });
});
