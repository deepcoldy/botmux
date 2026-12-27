import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PI_TURN_BOUNDARY_TIMEOUT_MS,
  adoptPiTranscriptIntoBotmuxDir,
  drainPiTranscript,
  findPiTranscriptBySessionId,
  piBotmuxSessionDirIn,
  piPreviousTranscriptDir,
  piProfileTranscriptDir,
  piSessionDirName,
  readPiSessionStateFile,
  resetPiPendingTurnState,
} from '../src/services/pi-transcript.js';
import { PI_TURN_BOUNDARY_CUSTOM_TYPE } from '../src/adapters/cli/pi-turn-boundary-extension.js';

const SID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const IS_POSIX = process.platform !== 'win32';

let root: string;

function makeFifo(fifoPath: string): void {
  const res = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`mkfifo failed (${res.status}): ${res.stderr}`);
  }
}

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `11111111-2222-4333-8444-${hex}`;
}

function sessionHeader(cwd: string, sid = SID) {
  return { type: 'session', version: 3, id: sid, timestamp: '2026-12-01T00:00:00.000Z', cwd };
}

function userRecord(text: string, id?: string, ts = '2026-12-01T00:00:01.000Z') {
  return {
    type: 'message',
    ...(id ? { id } : {}),
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function assistantRecord(
  stopReason: 'stop' | 'error' | 'aborted' | 'toolUse',
  text: string,
  opts?: { id?: string; errorMessage?: string; ts?: string },
) {
  return {
    type: 'message',
    ...(opts?.id ? { id: opts.id } : {}),
    timestamp: opts?.ts ?? '2026-12-01T00:00:02.000Z',
    message: {
      role: 'assistant',
      stopReason,
      content: text ? [{ type: 'text', text }] : [],
      ...(opts?.errorMessage !== undefined ? { errorMessage: opts.errorMessage } : {}),
    },
  };
}

function boundaryRecord(lastStopReason: string | null, ts = '2026-12-01T00:00:03.000Z') {
  return {
    type: 'custom',
    timestamp: ts,
    customType: PI_TURN_BOUNDARY_CUSTOM_TYPE,
    data: { lastStopReason },
  };
}

function writeJsonl(path: string, records: object[]): void {
  writeFileSync(path, `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-pi-hardening-')));
  resetPiPendingTurnState();
});

afterEach(() => {
  resetPiPendingTurnState();
  rmSync(root, { recursive: true, force: true });
});

describe('Pi transcript bounded non-blocking file readers', () => {
  it('readPiSessionStateFile parses valid files and rejects symlinks, oversized payloads, and FIFOs', () => {
    const validFile = join(root, 'pi-active-session.json');
    const transcriptFile = join(root, `2026-12-01_${SID}.jsonl`);
    writeFileSync(validFile, JSON.stringify({
      sessionId: SID,
      sessionFile: transcriptFile,
      sessionFileOffset: 128,
      reason: 'new',
      updatedAtMs: 1_700_000_000_000,
    }));
    expect(readPiSessionStateFile(validFile)).toEqual({
      sessionId: SID,
      sessionFile: transcriptFile,
      sessionFileOffset: 128,
      reason: 'new',
      updatedAtMs: 1_700_000_000_000,
    });

    // Reject leaf symlink even when pointing to a valid regular state file.
    const symlinkFile = join(root, 'symlink-state.json');
    symlinkSync(validFile, symlinkFile);
    expect(readPiSessionStateFile(symlinkFile)).toBeUndefined();

    // Reject oversized (>64 KiB) JSON payload.
    const hugeFile = join(root, 'oversized-state.json');
    writeFileSync(hugeFile, JSON.stringify({
      sessionId: SID,
      reason: 'new',
      padding: 'x'.repeat(70 * 1024),
    }));
    expect(readPiSessionStateFile(hugeFile)).toBeUndefined();

    // Reject directory and FIFO without blocking.
    const dirTarget = join(root, 'dir-as-state');
    mkdirSync(dirTarget);
    expect(readPiSessionStateFile(dirTarget)).toBeUndefined();

    if (IS_POSIX) {
      const fifoPath = join(root, 'fifo-state.json');
      makeFifo(fifoPath);
      const started = Date.now();
      expect(readPiSessionStateFile(fifoPath)).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('piPreviousTranscriptDir parses valid pointer files and rejects symlinks, oversized files, and FIFOs', () => {
    const dataDir = join(root, 'data');
    const sessionsDir = join(dataDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const targetDir = join(root, 'target-profile');
    mkdirSync(targetDir);

    const sidValid = makeUuid(1);
    writeFileSync(join(sessionsDir, `${sidValid}.pi-transcript-dir`), JSON.stringify(targetDir));
    expect(piPreviousTranscriptDir(dataDir, sidValid)).toBe(targetDir);

    // Leaf symlink must be rejected.
    const sidLink = makeUuid(2);
    symlinkSync(
      join(sessionsDir, `${sidValid}.pi-transcript-dir`),
      join(sessionsDir, `${sidLink}.pi-transcript-dir`),
    );
    expect(piPreviousTranscriptDir(dataDir, sidLink)).toBeUndefined();

    // Oversized (>16 KiB) pointer must be rejected.
    const sidHuge = makeUuid(3);
    writeFileSync(
      join(sessionsDir, `${sidHuge}.pi-transcript-dir`),
      JSON.stringify(`/${'a'.repeat(20 * 1024)}`),
    );
    expect(piPreviousTranscriptDir(dataDir, sidHuge)).toBeUndefined();

    // FIFO must fail closed immediately.
    if (IS_POSIX) {
      const sidFifo = makeUuid(4);
      makeFifo(join(sessionsDir, `${sidFifo}.pi-transcript-dir`));
      const started = Date.now();
      expect(piPreviousTranscriptDir(dataDir, sidFifo)).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('piProfileTranscriptDir honors symlinked settings.json while failing closed on FIFOs and oversized settings', () => {
    const home = join(root, 'home');
    const cwd = join(root, 'work');
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    mkdirSync(join(cwd, '.pi'), { recursive: true });

    // Symlinked settings.json (e.g. dotfile managers) remains supported.
    const stowTarget = join(root, 'stow-settings.json');
    writeFileSync(stowTarget, JSON.stringify({ sessionDir: join(root, 'stowed-sessions') }));
    symlinkSync(stowTarget, join(home, '.pi', 'agent', 'settings.json'));
    expect(piProfileTranscriptDir({ HOME: home }, cwd)).toBe(join(root, 'stowed-sessions'));

    // Project settings.json exceeding 1 MiB fails closed and falls back to profile settings.
    const projectSettings = join(cwd, '.pi', 'settings.json');
    writeFileSync(projectSettings, JSON.stringify({ sessionDir: 'ignored', pad: 'z'.repeat(1_100_000) }));
    expect(piProfileTranscriptDir({ HOME: home }, cwd)).toBe(join(root, 'stowed-sessions'));

    if (IS_POSIX) {
      rmSync(projectSettings);
      makeFifo(projectSettings);
      const started = Date.now();
      expect(piProfileTranscriptDir({ HOME: home }, cwd)).toBe(join(root, 'stowed-sessions'));
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('drainPiTranscript fails closed without blocking on FIFOs, FIFO symlinks, and directories', () => {
    const dirTarget = join(root, `2026-12-01_${SID}.jsonl`);
    mkdirSync(dirTarget);
    expect(drainPiTranscript(dirTarget, 42)).toEqual({ events: [], newOffset: 42, pendingTail: '' });

    if (IS_POSIX) {
      const fifoPath = join(root, `2026-12-02_${SID}.jsonl`);
      makeFifo(fifoPath);
      const fifoLink = join(root, `2026-12-03_${SID}.jsonl`);
      symlinkSync(fifoPath, fifoLink);

      const started = Date.now();
      expect(drainPiTranscript(fifoPath, 10)).toEqual({ events: [], newOffset: 10, pendingTail: '' });
      expect(drainPiTranscript(fifoLink, 20)).toEqual({ events: [], newOffset: 20, pendingTail: '' });
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

describe('Pi native discovery loop protection and safe transcript adoption', () => {
  it('findPiTranscriptBySessionId rejects directories, FIFOs, and dangling symlinks in cwd buckets and picks newest regular file', () => {
    const sessionsRoot = join(root, 'sessions');
    const cwd = join(root, 'project');
    mkdirSync(cwd, { recursive: true });
    const bucket = join(sessionsRoot, piSessionDirName(cwd));
    mkdirSync(bucket, { recursive: true });

    // Poison bucket with higher-sorting non-regular entries.
    mkdirSync(join(bucket, `2026-12-09T00-00-00-000Z_${SID}.jsonl`));
    symlinkSync(join(root, 'does-not-exist.jsonl'), join(bucket, `2026-12-08T00-00-00-000Z_${SID}.jsonl`));
    if (IS_POSIX) {
      makeFifo(join(bucket, `2026-12-07T00-00-00-000Z_${SID}.jsonl`));
    }

    // Without a regular file, discovery must return undefined (not the directory/dangling/FIFO).
    expect(findPiTranscriptBySessionId(SID, cwd, sessionsRoot)).toBeUndefined();

    const older = join(bucket, `2026-12-01T00-00-00-000Z_${SID}.jsonl`);
    const newer = join(bucket, `2026-12-05T00-00-00-000Z_${SID}.jsonl`);
    writeJsonl(older, [sessionHeader(cwd)]);
    writeJsonl(newer, [sessionHeader(cwd)]);
    expect(findPiTranscriptBySessionId(SID, cwd, sessionsRoot)).toBe(newer);
  });

  it('findPiTranscriptBySessionId terminates quickly on directory symlink cycles and never descends into symlinked directories', () => {
    const sessionsRoot = join(root, 'sessions');
    const cwd = join(root, 'project');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(sessionsRoot, 'nested'), { recursive: true });

    // Create parent and self symlink cycles that would hang an unguarded statSync DFS.
    symlinkSync('..', join(sessionsRoot, 'nested', 'loop-parent'));
    symlinkSync('.', join(sessionsRoot, 'nested', 'loop-self'));

    // Also create a symlinked directory pointing outside sessionsRoot containing a matching transcript.
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    writeJsonl(join(outsideDir, `2026-12-01_${SID}.jsonl`), [sessionHeader(cwd)]);
    symlinkSync(outsideDir, join(sessionsRoot, 'symlinked-dir'));

    // Must terminate quickly and NOT traverse symlinked-dir.
    const started = Date.now();
    expect(findPiTranscriptBySessionId(SID, cwd, sessionsRoot)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);

    // Real sibling directory transcript is still found cleanly alongside the cycles.
    const realSibling = join(sessionsRoot, '--custom-layout--');
    mkdirSync(realSibling, { recursive: true });
    const realFile = join(realSibling, `2026-12-02_${SID}.jsonl`);
    writeJsonl(realFile, [sessionHeader(cwd)]);
    expect(findPiTranscriptBySessionId(SID, cwd, sessionsRoot)).toBe(realFile);
  });

  it('adoptPiTranscriptIntoBotmuxDir blocks path-traversal sessionIds, resists FIFO/pre-planted temp symlinks, and enforces 0600 permissions', () => {
    const sessionsRoot = join(root, 'sessions');
    const cwd = join(root, 'work');
    mkdirSync(cwd, { recursive: true });
    const bucket = join(sessionsRoot, piSessionDirName(cwd));
    mkdirSync(bucket, { recursive: true });

    // Path traversal sessionId must be rejected before creating any directories.
    const escapeTarget = join(root, 'escaped');
    expect(adoptPiTranscriptIntoBotmuxDir('../../escaped', cwd, sessionsRoot, undefined, undefined, SID))
      .toEqual({ status: 'skipped', reason: 'not-found' });
    expect(existsSync(escapeTarget)).toBe(false);
    expect(adoptPiTranscriptIntoBotmuxDir('../evil', cwd, sessionsRoot))
      .toEqual({ status: 'skipped', reason: 'not-found' });

    // FIFO source in bucket must be skipped without blocking.
    if (IS_POSIX) {
      const fifoSource = join(bucket, `2026-12-01_${SID}.jsonl`);
      makeFifo(fifoSource);
      const started = Date.now();
      expect(adoptPiTranscriptIntoBotmuxDir(SID, cwd, sessionsRoot))
        .toEqual({ status: 'skipped', reason: 'not-found' });
      expect(Date.now() - started).toBeLessThan(1_000);
      rmSync(fifoSource);
    }

    // Valid source copy must ignore a pre-planted `.copying` symlink and write a 0600 regular file.
    const fileName = `2026-12-02_${SID}.jsonl`;
    const nativeFile = join(bucket, fileName);
    const payload = `${JSON.stringify(sessionHeader(cwd))}\n${JSON.stringify(userRecord('hello'))}\n`;
    writeFileSync(nativeFile, payload, 'utf8');

    const ownDir = piBotmuxSessionDirIn(sessionsRoot, SID);
    mkdirSync(ownDir, { recursive: true });
    const victimFile = join(root, 'victim.txt');
    writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');
    symlinkSync(victimFile, join(ownDir, `${fileName}.copying`));

    const adopted = adoptPiTranscriptIntoBotmuxDir(SID, cwd, sessionsRoot);
    expect(adopted).toEqual({
      status: 'copied',
      from: nativeFile,
      to: join(ownDir, fileName),
    });
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');
    expect(readFileSync(join(ownDir, fileName), 'utf8')).toBe(payload);
    if (IS_POSIX) {
      expect(statSync(join(ownDir, fileName)).mode & 0o777).toBe(0o600);
    }
  });
});

describe('drainPiTranscript bounded chunked reads and oversized line recovery', () => {
  it('drains >8 MiB multi-line UTF-8 transcripts across bounded calls with exact byte offsets and zero drops/duplicates', () => {
    const path = join(root, `2026-12-01_${SID}.jsonl`);
    const lines: string[] = [JSON.stringify(sessionHeader(root))];
    const expectedFinals: string[] = [];
    const expectedLineOffsets = new Map<string, number>();

    let byteCursor = Buffer.byteLength(lines[0], 'utf8') + 1;
    // Build ~9.5 MiB of valid records containing multi-byte UTF-8 characters.
    const pad = '中文载荷🚀'.repeat(400); // ~5.6 KiB UTF-8 per record
    const turnCount = 900;
    for (let i = 0; i < turnCount; i++) {
      const u = JSON.stringify(userRecord(`第${i}轮 ${pad}`, `u-${i}`));
      const aText = `结论-${i} ${pad}`;
      const a = JSON.stringify(assistantRecord('stop', aText, { id: `a-${i}` }));
      lines.push(u, a);
      byteCursor += Buffer.byteLength(u, 'utf8') + 1;
      expectedLineOffsets.set(`结论-${i}`, byteCursor);
      byteCursor += Buffer.byteLength(a, 'utf8') + 1;
      expectedFinals.push(aText);
    }
    const content = `${lines.join('\n')}\n`;
    const fileSize = Buffer.byteLength(content, 'utf8');
    expect(fileSize).toBeGreaterThan(9 * 1024 * 1024);
    writeFileSync(path, content, 'utf8');

    const first = drainPiTranscript(path, 0);
    expect(first.newOffset).toBeGreaterThan(0);
    expect(first.newOffset).toBeLessThan(fileSize);
    expect(first.pendingTail).toBe('');

    const allEvents = [...first.events];
    let offset = first.newOffset;
    let guard = 0;
    while (offset < fileSize && guard < 10) {
      guard += 1;
      const next = drainPiTranscript(path, offset);
      expect(next.newOffset).toBeGreaterThan(offset);
      allEvents.push(...next.events);
      offset = next.newOffset;
    }
    expect(offset).toBe(fileSize);

    const finals = allEvents.filter(ev => ev.kind === 'assistant_final');
    expect(finals.map(ev => ev.text)).toEqual(expectedFinals);
    // Verify multi-byte UTF-8 byte-offset UUIDs across the chunked boundary.
    const firstFinal = finals[0];
    const lastFinal = finals[finals.length - 1];
    expect(firstFinal.uuid).toBe(`${path}:${expectedLineOffsets.get('结论-0')}`);
    expect(lastFinal.uuid).toBe(`${path}:${expectedLineOffsets.get(`结论-${turnCount - 1}`)}`);

    // Subsequent drain at EOF yields nothing.
    expect(drainPiTranscript(path, offset).events).toEqual([]);
  });

  it('skips an oversized (>4 MiB) JSONL line cleanly and keeps exact offsets for surrounding valid lines', () => {
    const path = join(root, `2026-12-02_${SID}.jsonl`);
    const line0 = JSON.stringify(sessionHeader(root));
    const line1 = JSON.stringify(userRecord('before-huge', 'u-before'));
    const hugeCorrupt = `{"type":"message","blob":"${'X'.repeat(4_500_000)}"}`;
    const line3 = JSON.stringify(assistantRecord('stop', 'AFTER_HUGE'));
    const raw = `${line0}\n${line1}\n${hugeCorrupt}\n${line3}\n`;
    writeFileSync(path, raw, 'utf8');

    const expectedFinalOffset = Buffer.byteLength(`${line0}\n${line1}\n${hugeCorrupt}\n`, 'utf8');
    const res = drainPiTranscript(path, 0);
    expect(res.newOffset).toBe(Buffer.byteLength(raw, 'utf8'));
    expect(res.events.map(ev => [ev.kind, ev.text])).toEqual([
      ['user', 'before-huge'],
      ['assistant_final', 'AFTER_HUGE'],
    ]);
    expect(res.events[1].uuid).toBe(`${path}:${expectedFinalOffset}`);
  });

  it('does not wedge when an oversized line exceeds the per-call budget and later terminates with a newline', () => {
    const path = join(root, `2026-12-03_${SID}.jsonl`);
    const prefix = `${JSON.stringify(sessionHeader(root))}\n${JSON.stringify(userRecord('open-turn', 'u-open'))}\n`;
    const prefixBytes = Buffer.byteLength(prefix, 'utf8');
    // 9 MiB unterminated oversized line (>8 MiB per-call budget).
    writeFileSync(path, prefix, 'utf8');
    appendFileSync(path, 'A'.repeat(9 * 1024 * 1024), 'utf8');
    const sizeBeforeNewline = statSync(path).size;

    const first = drainPiTranscript(path, 0);
    expect(first.events.map(ev => ev.kind)).toEqual(['user']);
    expect(first.newOffset).toBeGreaterThan(prefixBytes);
    expect(first.newOffset).toBeLessThan(sizeBeforeNewline);
    expect(first.pendingTail).toBe('');

    const second = drainPiTranscript(path, first.newOffset);
    expect(second.events).toEqual([]);
    expect(second.newOffset).toBe(sizeBeforeNewline);
    expect(second.pendingTail).toBe('');

    // Even if the tail fragment itself looks like valid JSON before the newline,
    // it belongs to the discarded oversized line and must not be parsed.
    const fakeTailJson = `${JSON.stringify(assistantRecord('stop', 'MUST_NOT_EMIT'))}\n`;
    const realFinalLine = `${JSON.stringify(assistantRecord('stop', 'RECOVERED_FINAL'))}\n`;
    appendFileSync(path, fakeTailJson + realFinalLine, 'utf8');

    const third = drainPiTranscript(path, second.newOffset);
    expect(third.newOffset).toBe(statSync(path).size);
    expect(third.events.map(ev => [ev.kind, ev.text])).toEqual([
      ['assistant_final', 'RECOVERED_FINAL'],
    ]);
    expect(third.events[0].uuid).toBe(`${path}:${sizeBeforeNewline + Buffer.byteLength(fakeTailJson, 'utf8')}`);
  });

  it('bounds pendingTail length for large incomplete trailing lines while preserving offset for completion', () => {
    const path = join(root, `2026-12-04_${SID}.jsonl`);
    const line1 = `${JSON.stringify(userRecord('start', 'u-1'))}\n`;
    const fullSecondLine = JSON.stringify(assistantRecord('stop', 'B'.repeat(100 * 1024)));
    const splitAt = 90 * 1024;
    writeFileSync(path, line1 + fullSecondLine.slice(0, splitAt), 'utf8');

    const first = drainPiTranscript(path, 0);
    expect(first.events.map(ev => ev.kind)).toEqual(['user']);
    expect(first.newOffset).toBe(Buffer.byteLength(line1, 'utf8'));
    expect(Buffer.byteLength(first.pendingTail, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(first.pendingTail.length).toBeGreaterThan(0);

    appendFileSync(path, `${fullSecondLine.slice(splitAt)}\n`, 'utf8');
    const second = drainPiTranscript(path, first.newOffset);
    expect(second.events).toHaveLength(1);
    expect(second.events[0].kind).toBe('assistant_final');
    expect(second.events[0].text.length).toBe(100 * 1024);
    expect(second.pendingTail).toBe('');
  });
});

describe('piPendingTurnCache LRU, eviction priority, and file lifecycle state machine', () => {
  it('preserves an actively polled session with a held error across 600 other active sessions (true LRU)', () => {
    const t0 = 10_000_000;
    const hotPath = join(root, `2026-12-01_${makeUuid(0)}.jsonl`);
    writeJsonl(hotPath, [
      sessionHeader(root, makeUuid(0)),
      userRecord('hot-prompt', 'u-hot'),
      assistantRecord('error', 'partial', { errorMessage: 'upstream stream error: service unavailable' }),
    ]);
    const hotFirst = drainPiTranscript(hotPath, 0, t0);
    expect(hotFirst.events.filter(ev => ev.kind === 'assistant_final')).toEqual([]);

    // Churn 600 other active transcripts (>512 cache cap), polling hotPath periodically.
    for (let i = 1; i <= 600; i++) {
      const otherPath = join(root, `2026-12-01_${makeUuid(i)}.jsonl`);
      writeJsonl(otherPath, [
        sessionHeader(root, makeUuid(i)),
        userRecord(`other-${i}`, `u-${i}`),
        assistantRecord('error', '', { errorMessage: 'upstream stream error: service unavailable' }),
      ]);
      drainPiTranscript(otherPath, 0, t0 + i);
      if (i % 100 === 0) {
        // Idle poll refreshes LRU recency without prematurely firing timeout.
        expect(drainPiTranscript(hotPath, hotFirst.newOffset, t0 + i).events).toEqual([]);
      }
    }

    const flushed = drainPiTranscript(hotPath, hotFirst.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    const fails = flushed.events.filter(ev => ev.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].nativeTurnId).toBe('u-hot');
    expect(fails[0].terminalErrorCode).toBe('codex_upstream_error');
  });

  it('evicts idle marker-only sessions before untouched active sessions holding an error', () => {
    const t0 = 20_000_000;
    const activePath = join(root, `2026-12-01_${makeUuid(9000)}.jsonl`);
    writeJsonl(activePath, [
      sessionHeader(root, makeUuid(9000)),
      userRecord('long-running', 'u-active'),
      assistantRecord('error', '', { errorMessage: 'upstream stream error: service unavailable' }),
    ]);
    const first = drainPiTranscript(activePath, 0, t0);
    expect(first.events.filter(ev => ev.kind === 'assistant_final')).toEqual([]);

    // Drain 600 idle transcripts (markerSeen only, no error/turnOpen) without touching activePath.
    for (let i = 1; i <= 600; i++) {
      const idlePath = join(root, `2026-12-01_${makeUuid(9000 + i)}.jsonl`);
      writeJsonl(idlePath, [
        sessionHeader(root, makeUuid(9000 + i)),
        boundaryRecord(null),
      ]);
      drainPiTranscript(idlePath, 0, t0 + i);
    }

    // Active session must survive idle churn and still report on timeout.
    const late = drainPiTranscript(activePath, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    expect(late.events.filter(ev => ev.terminalStatus === 'failed')).toHaveLength(1);
  });

  it('clears cached error, turnOpen, openingUserEntryId, and markerSeen when a transcript is truncated to 0 bytes', () => {
    const t0 = 30_000_000;
    const path = join(root, `2026-12-01_${SID}.jsonl`);
    writeJsonl(path, [
      sessionHeader(root),
      boundaryRecord(null),
      userRecord('old-turn', 'u-old'),
      assistantRecord('error', 'old-partial', { errorMessage: 'upstream stream error: service unavailable' }),
    ]);
    const first = drainPiTranscript(path, 0, t0);
    expect(first.newOffset).toBeGreaterThan(0);

    // Truncate to 0 bytes: enters idle branch with reset=true and must NOT emit phantom failure.
    writeFileSync(path, '', 'utf8');
    const afterTruncate = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    expect(afterTruncate).toEqual({ events: [], newOffset: 0, pendingTail: '' });

    // Even later polls at offset 0 must not resurrect the old error.
    expect(drainPiTranscript(path, 0, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS * 2).events).toEqual([]);
  });

  it('clears stale cache state when a transcript is truncated and rewritten with smaller content', () => {
    const t0 = 40_000_000;
    const path = join(root, `2026-12-01_${SID}.jsonl`);
    writeJsonl(path, [
      sessionHeader(root),
      boundaryRecord(null),
      userRecord(`old-turn ${'padding '.repeat(40)}`, 'u-old-stale'),
      assistantRecord('error', 'old-partial', { errorMessage: 'upstream stream error: service unavailable' }),
    ]);
    const first = drainPiTranscript(path, 0, t0);
    expect(first.newOffset).toBeGreaterThan(400);

    // Rewrite same path with smaller content: new turn + markerless error + next user turn.
    // Because markerSeen was cleared by truncation reset, the new markerless error flushes on the next user turn,
    // and nativeTurnId uses the new user id rather than 'u-old-stale'.
    writeJsonl(path, [
      userRecord('new-1', 'u-new-1'),
      assistantRecord('error', '', { errorMessage: 'upstream stream error: service unavailable' }),
      userRecord('new-2', 'u-new-2'),
      assistantRecord('stop', 'CLEAN_NEW'),
    ]);
    expect(statSync(path).size).toBeLessThan(first.newOffset);

    const rewritten = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    const finals = rewritten.events.filter(ev => ev.kind === 'assistant_final');
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({
      terminalStatus: 'failed',
      nativeTurnId: 'u-new-1',
    });
    expect(finals[1]).toMatchObject({
      text: 'CLEAN_NEW',
      nativeTurnId: 'u-new-2',
    });
    expect(rewritten.events.some(ev => ev.nativeTurnId === 'u-old-stale')).toBe(false);
  });

  it('clears cached state when a transcript file is deleted so a recreated file starts clean', () => {
    const t0 = 50_000_000;
    const path = join(root, `2026-12-01_${SID}.jsonl`);
    writeJsonl(path, [
      sessionHeader(root),
      userRecord('ephemeral', 'u-deleted'),
      assistantRecord('error', 'stale', { errorMessage: 'upstream stream error: service unavailable' }),
    ]);
    const first = drainPiTranscript(path, 0, t0);

    rmSync(path);
    const missing = drainPiTranscript(path, first.newOffset, t0 + 1_000);
    expect(missing).toEqual({ events: [], newOffset: 0, pendingTail: '' });

    // Recreate a fresh file at the same path; old held error and openingUserEntryId must be gone.
    writeJsonl(path, [
      sessionHeader(root),
      userRecord('fresh-after-delete', 'u-recreated'),
      assistantRecord('stop', 'FRESH_OK'),
    ]);
    const recreated = drainPiTranscript(path, 0, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    expect(recreated.events.filter(ev => ev.terminalStatus === 'failed')).toEqual([]);
    const final = recreated.events.find(ev => ev.kind === 'assistant_final');
    expect(final).toMatchObject({ text: 'FRESH_OK', nativeTurnId: 'u-recreated' });
  });

  it('bounds held error text/message size and preserves retrying=true timeout exemption under cache pressure', () => {
    const t0 = 60_000_000;
    const pathBounded = join(root, `2026-12-01_${makeUuid(7001)}.jsonl`);
    const hugePartial = 'P'.repeat(40 * 1024);
    const hugeErrMsg = `upstream stream error: service unavailable ${'E'.repeat(40 * 1024)}`;
    writeJsonl(pathBounded, [
      sessionHeader(root, makeUuid(7001)),
      userRecord('prompt'),
      assistantRecord('error', hugePartial, { errorMessage: hugeErrMsg }),
      boundaryRecord('error'),
    ]);
    const boundedFail = drainPiTranscript(pathBounded, 0, t0).events.find(ev => ev.kind === 'assistant_final')!;
    expect(boundedFail.terminalStatus).toBe('failed');
    expect(boundedFail.terminalErrorCode).toBe('codex_upstream_error');
    expect(boundedFail.text.length).toBeLessThanOrEqual(16 * 1024);

    // Retried error (context_edit with replacement: null) remains exempt from PI_TURN_BOUNDARY_TIMEOUT_MS.
    const pathRetry = join(root, `2026-12-01_${makeUuid(7002)}.jsonl`);
    writeJsonl(pathRetry, [
      sessionHeader(root, makeUuid(7002)),
      userRecord('retry-turn', 'u-retry'),
      assistantRecord('error', '', { id: 'err-1', errorMessage: 'Stream ended without finish_reason' }),
      { type: 'context_edit', id: 'ce-1', timestamp: '2026-12-01T00:00:02.100Z', targetId: 'err-1', replacement: null },
    ]);
    const r1 = drainPiTranscript(pathRetry, 0, t0);
    expect(r1.events.filter(ev => ev.kind === 'assistant_final')).toEqual([]);
    const rLate = drainPiTranscript(pathRetry, r1.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS * 10);
    expect(rLate.events.filter(ev => ev.kind === 'assistant_final')).toEqual([]);
  });
});
