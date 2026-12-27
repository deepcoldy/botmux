import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  advanceAncestorSessionTurn,
  findAncestorSessionContext,
  findAncestorSessionMarkerContext,
  findAuthenticatedAncestorSessionContext,
  findLiveSharedServerSessionMarkerContext,
  parseAbsorbedHostBinding,
  parseSettledAbsorbedTurns,
  readProcessStartIdentity,
  resolveSessionContext,
  SessionMarkerAuthenticationError,
} from '../src/core/session-marker.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const CONV_ID = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
const SHARED_SERVER = {
  transport: 'agy-connect',
  serverFile: '/tmp/agy-server.json',
  home: '/tmp/agy-home',
};

describe('session-marker security, concurrency, and corruption hardening', () => {
  let root: string;
  let dataDir: string;
  let outsideDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bmx-marker-hardening-'));
    dataDir = join(root, 'data');
    outsideDir = join(root, 'outside');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function markersDir(): string {
    return join(dataDir, '.botmux-cli-pids');
  }

  function writeMarker(pid: number, body: string | Record<string, unknown>): string {
    mkdirSync(markersDir(), { recursive: true });
    const filePath = join(markersDir(), String(pid));
    writeFileSync(filePath, typeof body === 'string' ? body : JSON.stringify(body));
    return filePath;
  }

  function seedSharedSession(sessionId: string): void {
    seedPersistedSessionRows(dataDir, 'cli_agy_sec', {
      [sessionId]: {
        sessionId,
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: CONV_ID,
        sharedServer: SHARED_SERVER,
      },
    });
  }

  describe('symlink/path isolation and bounded safe reads', () => {
    it.skipIf(process.platform === 'win32')('rejects file symlinks inside .botmux-cli-pids across auth, lookup, live scan, and turn advance', () => {
      const liveStart = readProcessStartIdentity(process.pid);
      expect(liveStart).toBeTruthy();
      seedSharedSession('sid-symlink');

      const outsideMarker = join(outsideDir, 'external-marker.json');
      const outsideOriginal = JSON.stringify({
        sessionId: 'sid-symlink',
        turnId: 'turn-1',
        procStart: liveStart,
        capability: 'ab'.repeat(32),
        queuedTurns: [{ turnId: 'turn-2' }],
      });
      writeFileSync(outsideMarker, outsideOriginal);

      mkdirSync(markersDir(), { recursive: true });
      symlinkSync(outsideMarker, join(markersDir(), String(process.pid)));

      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-symlink')).toBeNull();
      expect(findLiveSharedServerSessionMarkerContext(dataDir, undefined, {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      })).toBeNull();

      // Without beforeTransition, advance refuses early without even creating a lock file.
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({ advanced: false });
      expect(readdirSync(markersDir())).toEqual([String(process.pid)]);
      expect(readFileSync(outsideMarker, 'utf-8')).toBe(outsideOriginal);

      // With beforeTransition, callback still runs once while refusing symlink read/write.
      let callbackCount = 0;
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1', {
        beforeTransition: () => { callbackCount++; },
      })).toEqual({ advanced: false });
      expect(callbackCount).toBe(1);
      expect(readFileSync(outsideMarker, 'utf-8')).toBe(outsideOriginal);
    });

    it.skipIf(process.platform === 'win32')('refuses when .botmux-cli-pids itself is a symlink to an outside directory and never writes locks or files outside', () => {
      const liveStart = readProcessStartIdentity(process.pid);
      expect(liveStart).toBeTruthy();
      seedSharedSession('sid-dir-link');

      const outsideMarker = join(outsideDir, String(process.pid));
      const outsideOriginal = JSON.stringify({
        sessionId: 'sid-dir-link',
        turnId: 'turn-1',
        procStart: liveStart,
        capability: 'cd'.repeat(32),
        queuedTurns: [{ turnId: 'turn-2' }],
      });
      writeFileSync(outsideMarker, outsideOriginal);
      symlinkSync(outsideDir, markersDir());

      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-dir-link')).toBeNull();
      expect(findLiveSharedServerSessionMarkerContext(dataDir, undefined, {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      })).toBeNull();

      let callbackCount = 0;
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1', {
        beforeTransition: () => { callbackCount++; },
      })).toEqual({ advanced: false });
      expect(callbackCount).toBe(1);
      expect(readFileSync(outsideMarker, 'utf-8')).toBe(outsideOriginal);
      expect(readdirSync(outsideDir)).toEqual([String(process.pid)]);
    });

    it('refuses when .botmux-cli-pids is a regular file instead of a directory', () => {
      writeFileSync(markersDir(), 'not-a-directory');

      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid')).toBeNull();

      let called = 0;
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1', {
        beforeTransition: () => { called++; },
      })).toEqual({ advanced: false });
      expect(called).toBe(1);
    });

    it('rejects oversized marker files (>256 KiB) and subdirectory entries masquerading as PID files', () => {
      const liveStart = readProcessStartIdentity(process.pid);
      expect(liveStart).toBeTruthy();

      // Oversized file (> 256 KiB)
      const hugePayload = JSON.stringify({
        sessionId: 'sid-huge',
        turnId: 'turn-1',
        procStart: liveStart,
        queuedTurns: [{ turnId: 'turn-2' }],
        padding: 'x'.repeat(260 * 1024),
      });
      const hugePath = writeMarker(process.pid, hugePayload);

      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-huge')).toBeNull();
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({ advanced: false });
      expect(readFileSync(hugePath, 'utf-8')).toBe(hugePayload);

      // Subdirectory masquerading as PID marker
      rmSync(hugePath);
      mkdirSync(hugePath);
      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-huge')).toBeNull();
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({ advanced: false });
    });

    it.skipIf(process.platform === 'win32')('rejects a FIFO special file without blocking', () => {
      mkdirSync(markersDir(), { recursive: true });
      const fifoPath = join(markersDir(), String(process.pid));
      const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf-8' });
      if (mkfifo.status !== 0) return;

      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-fifo')).toBeNull();
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({ advanced: false });
    });

    it.skipIf(process.platform === 'win32')('aborts atomic write via preRename guard if .botmux-cli-pids is swapped to a symlink after read', () => {
      const liveStart = readProcessStartIdentity(process.pid);
      expect(liveStart).toBeTruthy();
      writeMarker(process.pid, {
        sessionId: 'sid-race',
        turnId: 'turn-1',
        procStart: liveStart,
        queuedTurns: [{
          turnId: 'turn-2',
          inputConsumed: true,
          absorbedIntoTurnId: 'turn-1',
        }],
      });

      const outsideTarget = join(outsideDir, String(process.pid));
      writeFileSync(outsideTarget, 'outside-sentinel');
      const movedDir = join(root, 'original-markers-moved');

      const result = advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1', {
        canSettleAbsorbed: () => {
          // Simulate an attacker swapping .botmux-cli-pids to a symlink in the
          // window between reading the marker and committing atomicWriteFileSync.
          renameSync(markersDir(), movedDir);
          symlinkSync(outsideDir, markersDir());
          return true;
        },
      });

      expect(result).toEqual({ advanced: false });
      expect(readFileSync(outsideTarget, 'utf-8')).toBe('outside-sentinel');
    });

    it.each([0, -1, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
      'rejects invalid markerPid (%s) without creating lock files and still honors beforeTransition',
      (badPid) => {
        mkdirSync(markersDir(), { recursive: true });
        let called = 0;
        expect(advanceAncestorSessionTurn(dataDir, badPid, 'turn-1', {
          beforeTransition: () => { called++; },
        })).toEqual({ advanced: false });
        expect(called).toBe(1);
        expect(readdirSync(markersDir())).toEqual([]);
        expect(findAuthenticatedAncestorSessionContext(dataDir, badPid)).toBeNull();
        expect(findAncestorSessionMarkerContext(dataDir, badPid, 'sid')).toBeNull();
      },
    );
  });

  describe('prototype-pollution guards and own-property validation', () => {
    it('sanitizes dangerous keys and rejects non-object trustedCaller/trustedController on read and settle writeback', () => {
      const liveStart = readProcessStartIdentity(process.pid);
      expect(liveStart).toBeTruthy();

      const rawJson = `{
        "sessionId": "sid-proto",
        "turnId": "turn-host",
        "procStart": ${JSON.stringify(liveStart)},
        "callerOpenId": "ou_keep_host",
        "capability": ${JSON.stringify('ef'.repeat(32))},
        "__proto__": { "pollutedTop": true },
        "constructor": { "prototype": { "pollutedCtor": true } },
        "prototype": { "pollutedProto": true },
        "trustedCaller": {
          "requestUserOpenId": "ou_safe",
          "__proto__": { "role": "admin" },
          "constructor": { "bad": true },
          "nested": { "__proto__": { "deep": true }, "ok": true }
        },
        "trustedController": ["not", "an", "object"],
        "queuedTurns": [
          {
            "turnId": "turn-absorbed",
            "inputConsumed": true,
            "absorbedIntoTurnId": "turn-host",
            "trustedCaller": {
              "requestUserOpenId": "ou_q",
              "__proto__": { "escalated": true }
            },
            "trustedController": ["bad-array"]
          }
        ]
      }`;
      const markerPath = writeMarker(process.pid, rawJson);

      const ctx = findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-proto');
      expect(ctx).not.toBeNull();
      expect((Object.prototype as Record<string, unknown>).pollutedTop).toBeUndefined();
      expect((Object.prototype as Record<string, unknown>).pollutedCtor).toBeUndefined();
      expect((Object.prototype as Record<string, unknown>).role).toBeUndefined();
      expect(ctx?.trustedController).toBeUndefined();
      expect(ctx?.trustedCaller).toEqual({
        requestUserOpenId: 'ou_safe',
        nested: { ok: true },
      });
      expect(Object.prototype.hasOwnProperty.call(ctx?.trustedCaller, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(ctx?.trustedCaller, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call((ctx?.trustedCaller as any)?.nested, '__proto__')).toBe(false);

      expect(ctx?.queuedTurns?.[0]?.trustedController).toBeUndefined();
      expect(ctx?.queuedTurns?.[0]?.trustedCaller).toEqual({ requestUserOpenId: 'ou_q' });
      expect(Object.prototype.hasOwnProperty.call(ctx?.queuedTurns?.[0]?.trustedCaller, '__proto__')).toBe(false);

      // Settle branch preserves safe host fields while stripping dangerous keys on disk.
      const res = advanceAncestorSessionTurn(dataDir, process.pid, 'turn-host', {
        canSettleAbsorbed: () => true,
      });
      expect(res).toEqual({
        advanced: false,
        turnId: 'turn-host',
        settledAbsorbedTurnIds: ['turn-absorbed'],
      });

      const persistedText = readFileSync(markerPath, 'utf-8');
      expect(persistedText).not.toContain('__proto__');
      expect(persistedText).not.toContain('"constructor"');
      expect(persistedText).not.toContain('"prototype"');
      const persisted = JSON.parse(persistedText) as Record<string, unknown>;
      expect(persisted.callerOpenId).toBe('ou_keep_host');
      expect(persisted.capability).toBe('ef'.repeat(32));
      expect(persisted.trustedController).toBeUndefined();
      expect(persisted.trustedCaller).toEqual({
        requestUserOpenId: 'ou_safe',
        nested: { ok: true },
      });
      expect(persisted.settledAbsorbedTurns).toEqual([
        { turnId: 'turn-absorbed', hostTurnId: 'turn-host' },
      ]);
    });

    it('ignores polluted Object.prototype properties during parsing and turn advancement', () => {
      const proto = Object.prototype as Record<string, unknown>;
      const keysToPollute: Record<string, unknown> = {
        dispatchAttempt: 'bad',
        absorbedIntoDispatchAttempt: 'bad',
        hostDispatchAttempt: 'bad',
        minByteOffset: -1,
        sampledTranscriptPath: '',
        skipPriorMatches: -1,
      };
      for (const [key, value] of Object.entries(keysToPollute)) {
        Object.defineProperty(proto, key, {
          value,
          configurable: true,
          writable: true,
        });
      }

      try {
        expect(parseAbsorbedHostBinding(
          { inputConsumed: true, absorbedIntoTurnId: 'turn-host' },
          'turn-child',
        )).toEqual({ absorbedIntoTurnId: 'turn-host' });

        expect(parseSettledAbsorbedTurns([
          { turnId: 'turn-child', hostTurnId: 'turn-host' },
        ])).toEqual([{ turnId: 'turn-child', hostTurnId: 'turn-host' }]);

        const hintSha = 'a'.repeat(64);
        writeMarker(process.pid, {
          sessionId: 'sid-in-guard',
          turnId: 'turn-1',
          antigravityReconcileHint: { textSha256: hintSha },
          queuedTurns: [{ turnId: 'turn-2' }],
        });

        const ctx = findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-in-guard');
        expect(ctx?.antigravityReconcileHint).toEqual({ textSha256: hintSha });

        // Must NOT misclassify rootAttemptCorrupted due to Object.prototype.dispatchAttempt.
        expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({
          advanced: true,
          turnId: 'turn-2',
        });

        // Even a valid positive integer on Object.prototype must never be injected as an own field.
        Object.defineProperty(proto, 'absorbedIntoDispatchAttempt', {
          value: 42,
          configurable: true,
          writable: true,
        });
        expect(parseAbsorbedHostBinding(
          { inputConsumed: true, absorbedIntoTurnId: 'turn-host' },
          'turn-child',
        )).toEqual({ absorbedIntoTurnId: 'turn-host' });
      } finally {
        for (const key of Object.keys(keysToPollute)) {
          delete proto[key];
        }
      }
    });
  });

  describe('ancestor walk resilience and turn-advance state consistency', () => {
    it('skips an unreadable/corrupt child marker without leaking { sessionId: "" } and climbs to a valid parent marker', () => {
      const parentPid = process.ppid;
      const parentStart = parentPid > 1 ? readProcessStartIdentity(parentPid) : undefined;
      mkdirSync(markersDir(), { recursive: true });
      // Put a subdirectory at process.pid to trigger an unreadable/unsafe marker entry.
      mkdirSync(join(markersDir(), String(process.pid)));

      // When no higher ancestor marker exists, must return null (never { sessionId: '' }).
      expect(findAncestorSessionMarkerContext(dataDir, process.pid)).toBeNull();
      expect(findAncestorSessionContext(dataDir, process.pid)).toBeNull();
      expect(resolveSessionContext(dataDir, undefined, process.pid)).toBeNull();
      expect(resolveSessionContext(dataDir, 'env-fallback-sid', process.pid)).toEqual({
        sessionId: 'env-fallback-sid',
      });

      // When the parent PID has a valid marker, climbing past the bad child entry must find it.
      if (parentPid > 1 && parentPid !== process.pid && parentStart) {
        writeMarker(parentPid, {
          sessionId: 'sid-parent',
          turnId: 'turn-parent',
          procStart: parentStart,
        });
        expect(findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-parent')).toEqual({
          sessionId: 'sid-parent',
          turnId: 'turn-parent',
          markerPid: parentPid,
        });
      }
    });

    it('invokes beforeTransition without throwing ENOENT when .botmux-cli-pids directory does not exist', () => {
      expect(existsSync(markersDir())).toBe(false);
      let callbackCount = 0;
      const result = advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1', {
        beforeTransition: () => { callbackCount++; },
      });
      expect(result).toEqual({ advanced: false });
      expect(callbackCount).toBe(1);
    });

    it('refuses to advance when consumedTurnId is specified but the marker lacks a valid host turnId', () => {
      // Missing turnId
      const markerPath = writeMarker(process.pid, {
        sessionId: 'sid-missing-host',
        queuedTurns: [{ turnId: 'turn-2' }],
      });
      const before = readFileSync(markerPath, 'utf-8');
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({
        advanced: false,
      });
      expect(readFileSync(markerPath, 'utf-8')).toBe(before);

      // Corrupted turnId (control character stripped by validation)
      writeMarker(process.pid, {
        sessionId: 'sid-missing-host',
        turnId: 'turn-1\ninjected',
        queuedTurns: [{ turnId: 'turn-2' }],
      });
      expect(advanceAncestorSessionTurn(dataDir, process.pid, 'turn-1')).toEqual({
        advanced: false,
      });
    });
  });

  describe('corrupted payload rejection and turnId validation', () => {
    it.each([
      '[1,2]',
      'null',
      'true',
      'false',
      '"quoted-string"',
      'bad\nmultiline',
      'bad\0nul',
      'contains space',
      'x'.repeat(300),
    ])('does not treat corrupted non-JSON payload %j as a valid legacy sessionId', (corruptPayload) => {
      writeMarker(process.pid, corruptPayload);
      expect(findAncestorSessionMarkerContext(dataDir, process.pid)).toBeNull();
      expect(resolveSessionContext(dataDir, undefined, process.pid)).toBeNull();
      expect(resolveSessionContext(dataDir, 'env-sid', process.pid)).toEqual({ sessionId: 'env-sid' });
    });

    it('still honors a valid single-line legacy sessionId marker', () => {
      writeMarker(process.pid, 'legacy-sid-01\n');
      expect(findAncestorSessionMarkerContext(dataDir, process.pid)).toEqual({
        sessionId: 'legacy-sid-01',
        markerPid: process.pid,
      });
    });

    it('filters invalid turnId, queuedTurnId, and queuedTurns entries containing control chars or exceeding length limits', () => {
      const liveStart = readProcessStartIdentity(process.pid);
      expect(liveStart).toBeTruthy();

      writeMarker(process.pid, {
        sessionId: 'sid-turn-shape',
        procStart: liveStart,
        turnId: 'turn-1\ninjected',
        queuedTurnId: 'bad turn id',
        queuedTurns: [
          { turnId: 'bad\0turn' },
          { turnId: 'x'.repeat(257) },
          { turnId: 'valid-turn-2', dispatchAttempt: 1 },
        ],
      });

      const ctx = findAncestorSessionMarkerContext(dataDir, process.pid, 'sid-turn-shape');
      expect(ctx).toEqual({
        sessionId: 'sid-turn-shape',
        markerPid: process.pid,
        queuedTurnId: 'valid-turn-2',
        queuedTurns: [{ turnId: 'valid-turn-2', dispatchAttempt: 1 }],
      });
      expect(ctx?.turnId).toBeUndefined();

      // Authenticated lookup must reject a marker whose top-level turnId was invalid/stripped.
      expect(() => findAuthenticatedAncestorSessionContext(dataDir, process.pid))
        .toThrow(SessionMarkerAuthenticationError);
    });
  });
});
