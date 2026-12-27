import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import {
  __testOnly_ownerRecordNames,
  __testOnly_readTraexRolloutMeta,
  createTraexHistoryDeltaCursor,
  drainTraexRollout,
  findTraexRolloutBySessionId,
  findTraexWriterLockSessionIdsByPid,
  traexHistoryMatchDelta,
  traexHistorySize,
} from '../src/services/traex-transcript.js';

const SID = '01a1f81d-0000-7000-8000-000000000101';
const SID_ALT = '01a1f81d-0000-7000-8000-000000000202';
const hasMkfifo = process.platform !== 'win32'
  && spawnSync('mkfifo', ['--help'], { stdio: 'ignore' }).error === undefined;

let rootDir: string;

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function userMsg(text: string, turnId?: string, timestamp = '2026-06-04T12:00:01.000Z') {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'user_message',
      message: text,
      ...(turnId ? { turn_id: turnId } : {}),
    },
  };
}

function userItemCompleted(
  text: string,
  turnId: string,
  id = 'user-item-1',
  timestamp = '2026-06-04T12:00:01.500Z',
) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: SID,
      turn_id: turnId,
      item: {
        type: 'UserMessage',
        id,
        content: [{ type: 'text', text }],
      },
    },
  };
}

function agentFinalMsg(text: string, turnId?: string, timestamp = '2026-06-04T12:00:02.000Z') {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'agent_message',
      message: text,
      phase: 'final_answer',
      ...(turnId ? { turn_id: turnId } : {}),
    },
  };
}

function taskCompleteMsg(
  turnId: string,
  lastAgentMessage = '',
  timestamp = '2026-06-04T12:00:03.000Z',
) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: turnId,
      last_agent_message: lastAgentMessage,
    },
  };
}

function histLine(sessionId: string, text: string): string {
  return `${JSON.stringify({ session_id: sessionId, ts: 1785900000, text })}\n`;
}

function createFifo(fifoPath: string): boolean {
  if (!hasMkfifo) return false;
  return spawnSync('mkfifo', [fifoPath], { stdio: 'ignore' }).status === 0;
}

function devMajorMinor(dev: bigint): { major: number; minor: number } {
  return {
    major: Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)),
    minor: Number((dev & 0xffn) | ((dev >> 12n) & ~0xffn)),
  };
}

function writeThreadsIndex(dbPath: string, rows: Array<{ id: string; rolloutPath: string }>): void {
  const db = openDatabaseSyncNow(dbPath);
  if (!db) throw new Error('failed to open test sqlite db');
  db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
  const stmt = db.prepare('INSERT OR REPLACE INTO threads (id, rollout_path) VALUES (?, ?)');
  for (const row of rows) {
    stmt.run(row.id, row.rolloutPath);
  }
  db.close();
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'traex-hardening-'));
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe('traex-transcript hardening: symlink, FIFO and non-regular file guards', () => {
  it('drainTraexRollout rejects leaf symlinks, directories and FIFOs without blocking', () => {
    const realFile = join(rootDir, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    writeFileSync(realFile, jsonLine(userMsg('secret', 'turn-1')) + jsonLine(taskCompleteMsg('turn-1', 'done')));

    const linkPath = join(rootDir, `rollout-2026-06-04T12-00-01-${SID}.jsonl`);
    symlinkSync(realFile, linkPath);
    const linkRes = drainTraexRollout(linkPath, 12);
    expect(linkRes).toEqual({ events: [], newOffset: 12, pendingTail: '', readKind: 'skip' });

    const dirTarget = join(rootDir, `rollout-dir-${SID}.jsonl`);
    mkdirSync(dirTarget);
    const dirRes = drainTraexRollout(dirTarget, 5);
    expect(dirRes).toEqual({ events: [], newOffset: 5, pendingTail: '', readKind: 'skip' });

    const fifoPath = join(rootDir, `rollout-fifo-${SID}.jsonl`);
    if (createFifo(fifoPath)) {
      const startedAt = Date.now();
      const fifoRes = drainTraexRollout(fifoPath, 0);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(fifoRes).toEqual({ events: [], newOffset: 0, pendingTail: '', readKind: 'skip' });
    }
  });

  it('history helpers (size, stateless delta, stateful cursor) fail closed on symlinks, directories and FIFOs', () => {
    const realHist = join(rootDir, 'real-history.jsonl');
    writeFileSync(realHist, histLine(SID, 'secret submit'));

    const linkHist = join(rootDir, 'link-history.jsonl');
    symlinkSync(realHist, linkHist);
    expect(traexHistorySize(linkHist)).toBe(0);
    expect(traexHistoryMatchDelta(linkHist, 0, 'secret submit')).toEqual({ found: false });
    const linkCursor = createTraexHistoryDeltaCursor(linkHist, 0);
    expect(linkCursor.match('secret submit')).toEqual({ found: false });
    expect(linkCursor.bytesRead()).toBe(0);

    const dirHist = join(rootDir, 'dir-history.jsonl');
    mkdirSync(dirHist);
    expect(traexHistorySize(dirHist)).toBe(0);
    expect(traexHistoryMatchDelta(dirHist, 0, 'secret submit')).toEqual({ found: false });
    expect(createTraexHistoryDeltaCursor(dirHist, 0).match('secret submit')).toEqual({ found: false });

    const fifoHist = join(rootDir, 'fifo-history.jsonl');
    if (createFifo(fifoHist)) {
      const startedAt = Date.now();
      expect(traexHistorySize(fifoHist)).toBe(0);
      expect(traexHistoryMatchDelta(fifoHist, 0, 'secret submit')).toEqual({ found: false });
      expect(createTraexHistoryDeltaCursor(fifoHist, 0).match('secret submit')).toEqual({ found: false });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    }
  });

  it('findTraexRolloutBySessionId rejects symlinks at YYYY, MM, DD, or leaf level and path traversal, while allowing canonical macOS parent symlinks', () => {
    const traeHome = join(rootDir, 'trae-home');
    const sessionsRoot = join(traeHome, 'cli', 'sessions');
    const dbPath = join(traeHome, 'cli', 'state_5.sqlite');
    const outsideDir = join(rootDir, 'outside');
    const outsideRollout = join(outsideDir, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideRollout, jsonLine(userMsg('outside', 't-out')));

    // 1. Canonical path works (including when rootDir lives under macOS /var -> /private/var).
    const canonicalDay = join(sessionsRoot, '2026', '06', '04');
    const canonicalRollout = join(canonicalDay, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    mkdirSync(canonicalDay, { recursive: true });
    writeFileSync(canonicalRollout, jsonLine(userMsg('canonical', 't-1')));
    writeThreadsIndex(dbPath, [{ id: SID, rolloutPath: canonicalRollout }]);
    expect(findTraexRolloutBySessionId(SID, traeHome)).toBe(canonicalRollout);

    // 1b. Realpath-canonicalized indexed path also resolves when traeHome uses a non-canonical parent (e.g. /var vs /private/var).
    const realRollout = realpathSync(canonicalRollout);
    writeThreadsIndex(dbPath, [{ id: SID, rolloutPath: realRollout }]);
    expect(findTraexRolloutBySessionId(SID, traeHome)).toBe(realRollout);

    // 2. Leaf symlink to outside file is rejected (index rejected AND fallback tree skips symlinks).
    const leafSymlinkHome = join(rootDir, 'home-leaf-link');
    const leafDay = join(leafSymlinkHome, 'cli', 'sessions', '2026', '06', '04');
    const leafLink = join(leafDay, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    mkdirSync(leafDay, { recursive: true });
    symlinkSync(outsideRollout, leafLink);
    writeThreadsIndex(join(leafSymlinkHome, 'cli', 'state_5.sqlite'), [{ id: SID, rolloutPath: leafLink }]);
    expect(findTraexRolloutBySessionId(SID, leafSymlinkHome)).toBeUndefined();

    // 2b. Leaf symlink to another regular file inside the same directory is also rejected.
    const siblingReal = join(leafDay, `rollout-2026-06-04T12-00-00-${SID_ALT}.jsonl`);
    writeFileSync(siblingReal, jsonLine(userMsg('sibling', 't-sib')));
    unlinkSync(leafLink);
    symlinkSync(siblingReal, leafLink);
    writeThreadsIndex(join(leafSymlinkHome, 'cli', 'state_5.sqlite'), [{ id: SID, rolloutPath: leafLink }]);
    expect(findTraexRolloutBySessionId(SID, leafSymlinkHome)).toBeUndefined();

    // 3. DD directory symlink is rejected.
    const dayLinkHome = join(rootDir, 'home-day-link');
    const dayLinkParent = join(dayLinkHome, 'cli', 'sessions', '2026', '06');
    mkdirSync(dayLinkParent, { recursive: true });
    symlinkSync(outsideDir, join(dayLinkParent, '04'));
    const viaDayLink = join(dayLinkParent, '04', `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    writeThreadsIndex(join(dayLinkHome, 'cli', 'state_5.sqlite'), [{ id: SID, rolloutPath: viaDayLink }]);
    expect(findTraexRolloutBySessionId(SID, dayLinkHome)).toBeUndefined();

    // 4. MM directory symlink is rejected.
    const monthLinkHome = join(rootDir, 'home-month-link');
    const monthTarget = join(rootDir, 'month-target');
    mkdirSync(join(monthTarget, '04'), { recursive: true });
    writeFileSync(join(monthTarget, '04', `rollout-2026-06-04T12-00-00-${SID}.jsonl`), jsonLine(userMsg('m', 't-m')));
    const monthLinkParent = join(monthLinkHome, 'cli', 'sessions', '2026');
    mkdirSync(monthLinkParent, { recursive: true });
    symlinkSync(monthTarget, join(monthLinkParent, '06'));
    const viaMonthLink = join(monthLinkParent, '06', '04', `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    writeThreadsIndex(join(monthLinkHome, 'cli', 'state_5.sqlite'), [{ id: SID, rolloutPath: viaMonthLink }]);
    expect(findTraexRolloutBySessionId(SID, monthLinkHome)).toBeUndefined();

    // 5. YYYY directory symlink is rejected.
    const yearLinkHome = join(rootDir, 'home-year-link');
    const yearTarget = join(rootDir, 'year-target');
    mkdirSync(join(yearTarget, '06', '04'), { recursive: true });
    writeFileSync(join(yearTarget, '06', '04', `rollout-2026-06-04T12-00-00-${SID}.jsonl`), jsonLine(userMsg('y', 't-y')));
    const yearLinkParent = join(yearLinkHome, 'cli', 'sessions');
    mkdirSync(yearLinkParent, { recursive: true });
    symlinkSync(yearTarget, join(yearLinkParent, '2026'));
    const viaYearLink = join(yearLinkParent, '2026', '06', '04', `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    writeThreadsIndex(join(yearLinkHome, 'cli', 'state_5.sqlite'), [{ id: SID, rolloutPath: viaYearLink }]);
    expect(findTraexRolloutBySessionId(SID, yearLinkHome)).toBeUndefined();

    // 6. Traversal segments (`..`) are rejected even if they normalize back into a valid file.
    const traversalHome = join(rootDir, 'home-traversal');
    const travDay = join(traversalHome, 'cli', 'sessions', '2026', '06', '04');
    mkdirSync(travDay, { recursive: true });
    const travTarget = join(travDay, `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    writeFileSync(travTarget, jsonLine(userMsg('trav', 't-trav')));
    const indexedWithDotDot = join(traversalHome, 'cli', 'sessions', '2026', '06', '05', '..', '04', `rollout-2026-06-04T12-00-00-${SID}.jsonl`);
    writeThreadsIndex(join(traversalHome, 'cli', 'state_5.sqlite'), [{ id: SID, rolloutPath: indexedWithDotDot }]);
    // Indexed path must be rejected (would not return the raw `..` string); fallback returns the clean canonical path.
    expect(findTraexRolloutBySessionId(SID, traversalHome)).toBe(travTarget);
  });

  it('scanTraexWriterLocks ignores symlinked .lock files that spoof (dev, ino)', () => {
    const lockDir = join(rootDir, 'thread-writer-locks');
    mkdirSync(lockDir, { recursive: true });

    const realLock = join(lockDir, `${SID}.lock`);
    writeFileSync(realLock, '');

    const foreignTarget = join(rootDir, 'foreign-held.lock');
    writeFileSync(foreignTarget, '');
    const spoofedSymlinkLock = join(lockDir, `${SID_ALT}.lock`);
    symlinkSync(foreignTarget, spoofedSymlinkLock);

    const realSt = lstatSync(realLock, { bigint: true });
    const foreignSt = lstatSync(foreignTarget, { bigint: true });
    const realDev = devMajorMinor(realSt.dev);
    const foreignDev = devMajorMinor(foreignSt.dev);
    const pid = 424242;

    const procLocks = join(rootDir, 'proc-locks');
    writeFileSync(procLocks, [
      `1: FLOCK  ADVISORY  WRITE ${pid} ${realDev.major.toString(16)}:${realDev.minor.toString(16)}:${realSt.ino.toString()} 0 EOF`,
      `2: FLOCK  ADVISORY  WRITE ${pid} ${foreignDev.major.toString(16)}:${foreignDev.minor.toString(16)}:${foreignSt.ino.toString()} 0 EOF`,
    ].join('\n') + '\n');

    const sids = findTraexWriterLockSessionIdsByPid(pid, { procLocksPath: procLocks, lockDir });
    expect(sids).toEqual([SID]);
  });

  it('ownerRecordNames rejects symlinks, FIFOs and oversized (>64 KiB) owner files', () => {
    const lockDir = join(rootDir, 'owner-locks');
    mkdirSync(lockDir, { recursive: true });
    const startId = 'linux:123456';

    // Valid small regular owner file passes.
    writeFileSync(join(lockDir, `${SID}.owner.json`), JSON.stringify({ process_start_id: startId }));
    expect(__testOnly_ownerRecordNames(lockDir, SID, startId)).toBe(true);

    // Symlink owner file is rejected even when pointing to a valid JSON file.
    const externalOwner = join(rootDir, 'external-owner.json');
    writeFileSync(externalOwner, JSON.stringify({ process_start_id: startId }));
    const symlinkId = '01a1f81d-0000-7000-8000-000000000303';
    symlinkSync(externalOwner, join(lockDir, `${symlinkId}.owner.json`));
    expect(__testOnly_ownerRecordNames(lockDir, symlinkId, startId)).toBe(false);

    // Oversized (>64 KiB) owner file is rejected.
    const hugeId = '01a1f81d-0000-7000-8000-000000000404';
    writeFileSync(
      join(lockDir, `${hugeId}.owner.json`),
      JSON.stringify({ process_start_id: startId, pad: 'x'.repeat(65 * 1024) }),
    );
    expect(__testOnly_ownerRecordNames(lockDir, hugeId, startId)).toBe(false);

    // FIFO owner file fails closed without blocking.
    const fifoId = '01a1f81d-0000-7000-8000-000000000505';
    const fifoOwner = join(lockDir, `${fifoId}.owner.json`);
    if (createFifo(fifoOwner)) {
      const startedAt = Date.now();
      expect(__testOnly_ownerRecordNames(lockDir, fifoId, startId)).toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    }
  });

  it('traexRolloutMeta rejects symlinks and FIFOs without blocking', () => {
    const realFile = join(rootDir, `rollout-meta-real-${SID}.jsonl`);
    writeFileSync(realFile, jsonLine({
      timestamp: '2026-06-04T12:00:00.000Z',
      type: 'session_meta',
      payload: { id: SID, thread_source: 'user', timestamp: '2026-06-04T12:00:00.000Z' },
    }));

    const linkFile = join(rootDir, `rollout-meta-link-${SID}.jsonl`);
    symlinkSync(realFile, linkFile);
    expect(__testOnly_readTraexRolloutMeta(linkFile)).toEqual({ kind: 'empty' });

    const fifoFile = join(rootDir, `rollout-meta-fifo-${SID}.jsonl`);
    if (createFifo(fifoFile)) {
      const startedAt = Date.now();
      expect(__testOnly_readTraexRolloutMeta(fifoFile)).toEqual({ kind: 'empty' });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    }
  });
});

describe('traex-transcript hardening: bounded streaming reads, oversized lines, and offset normalization', () => {
  it('drainTraexRollout normalizes negative/NaN/Infinity offsets and streams UTF-8 across 64 KiB chunk boundaries', () => {
    const rollout = join(rootDir, `rollout-utf8-${SID}.jsonl`);
    // Craft a line whose multibyte Chinese characters straddle the 65536-byte boundary.
    const prefixPad = 'a'.repeat(65_500);
    const multibytePayload = `${prefixPad}边界中文🚀测试`;
    const firstLine = jsonLine(userMsg(multibytePayload, 'turn-utf8'));
    const secondLine = jsonLine(taskCompleteMsg('turn-utf8', 'ok-utf8'));
    writeFileSync(rollout, firstLine + secondLine);

    for (const badOffset of [-10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = drainTraexRollout(rollout, badOffset, { probe: true });
      expect(res.readKind).toBe('read');
      expect(res.newOffset).toBe(Buffer.byteLength(firstLine + secondLine, 'utf8'));
      expect(res.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
      expect(res.events[0]!.text).toBe(multibytePayload);
      expect(res.events[1]!.text).toBe('ok-utf8');
      expect(res.events[1]!.uuid).toBe(`${rollout}:${Buffer.byteLength(firstLine, 'utf8')}`);
    }
  });

  it('drainTraexRollout skips >8 MiB oversized lines while keeping exact byte offsets for following records', () => {
    const rollout = join(rootDir, `rollout-oversized-${SID}.jsonl`);
    const before = jsonLine(userMsg('before giant', 'turn-before'));
    const giantPayload = `${'x'.repeat(8 * 1024 * 1024 + 128 * 1024)}\n`;
    const after = jsonLine(taskCompleteMsg('turn-before', 'after giant'));

    const beforeBytes = Buffer.byteLength(before, 'utf8');
    const giantBytes = Buffer.byteLength(giantPayload, 'utf8');
    const afterBytes = Buffer.byteLength(after, 'utf8');

    writeFileSync(rollout, before);
    appendFileSync(rollout, giantPayload);
    appendFileSync(rollout, after);

    const res = drainTraexRollout(rollout, 0);
    expect(res.readKind).toBe('read');
    expect(res.pendingTail).toBe('');
    expect(res.newOffset).toBe(beforeBytes + giantBytes + afterBytes);
    expect(res.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    expect(res.events[0]!.text).toBe('before giant');
    expect(res.events[1]!.text).toBe('after giant');
    // Line offset of the post-oversized line must reflect the exact skipped bytes.
    expect(res.events[1]!.uuid).toBe(`${rollout}:${beforeBytes + giantBytes}`);

    // A subsequent drain from newOffset sees idle with no re-parse.
    const next = drainTraexRollout(rollout, res.newOffset);
    expect(next.readKind).toBe('idle');
    expect(next.newOffset).toBe(res.newOffset);
  });

  it('drainTraexRollout caps returned pendingTail to 64 KiB for both normal and oversized unterminated tails', () => {
    const rollout = join(rootDir, `rollout-tail-cap-${SID}.jsonl`);
    const complete = jsonLine(userMsg('complete line', 'turn-tail'));
    const completeBytes = Buffer.byteLength(complete, 'utf8');

    // 100 KiB unterminated UTF-8 partial line (with multibyte characters across the 64 KiB cap).
    const partialMedium = `{"partial":"${'中'.repeat(35_000)}`;
    writeFileSync(rollout, complete + partialMedium);

    const medRes = drainTraexRollout(rollout, 0);
    expect(medRes.newOffset).toBe(completeBytes);
    expect(medRes.pendingTail.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(medRes.pendingTail, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(medRes.pendingTail.includes('\uFFFD')).toBe(false);

    // >8 MiB unterminated partial line also stays bounded <= 64 KiB and advances once newline lands.
    const hugePartial = `{"huge":"${'z'.repeat(8 * 1024 * 1024 + 4096)}`;
    writeFileSync(rollout, complete + hugePartial);
    const hugeRes = drainTraexRollout(rollout, completeBytes);
    expect(hugeRes.newOffset).toBe(completeBytes);
    expect(hugeRes.pendingTail.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(hugeRes.pendingTail, 'utf8')).toBeLessThanOrEqual(64 * 1024);

    // Complete the oversized line with '\n' followed by a normal terminal line.
    const follow = jsonLine(taskCompleteMsg('turn-tail', 'recovered after huge tail'));
    appendFileSync(rollout, '"\n' + follow);
    const finalRes = drainTraexRollout(rollout, hugeRes.newOffset);
    expect(finalRes.pendingTail).toBe('');
    expect(finalRes.newOffset).toBe(statSync(rollout).size);
    expect(finalRes.events.map(e => [e.kind, e.text])).toEqual([
      ['assistant_final', 'recovered after huge tail'],
    ]);
  });

  it('traexHistoryMatchDelta normalizes invalid offsets, skips >1 MiB oversized lines, and matches following lines', () => {
    const histPath = join(rootDir, 'history-oversized.jsonl');
    const oversized = `{"session_id":"${SID_ALT}","ts":1,"text":"${'a'.repeat(1024 * 1024 + 4096)}"}\n`;
    const target = histLine(SID, 'needle after giant line');
    writeFileSync(histPath, oversized + target);

    for (const badFrom of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(traexHistoryMatchDelta(histPath, badFrom, 'needle after giant line')).toEqual({
        found: true,
        cliSessionId: SID,
      });
    }
    // The >1 MiB line itself is dropped, never matched.
    expect(traexHistoryMatchDelta(histPath, 0, 'a'.repeat(1024 * 1024 + 4096)).found).toBe(false);
  });

  it('createTraexHistoryDeltaCursor normalizes invalid fromByte, stops reading after a matching chunk, and survives >1 MiB oversized lines across polls and resets', () => {
    const histPath = join(rootDir, 'cursor-hardening.jsonl');
    const target = 'cursor target text';

    // 1. Negative / NaN fromByte normalizes to 0 and chunked match stops before reading trailing chunks.
    const firstChunkTarget = histLine(SID, target);
    const trailingNoise = histLine(SID_ALT, 'n'.repeat(200 * 1024));
    writeFileSync(histPath, firstChunkTarget + trailingNoise);
    const totalSize = statSync(histPath).size;

    const cursorEarly = createTraexHistoryDeltaCursor(histPath, -123);
    expect(cursorEarly.match(target)).toEqual({ found: true, cliSessionId: SID });
    // Matched in the first 64 KiB chunk — must not read the entire ~200 KiB file.
    expect(cursorEarly.bytesRead()).toBeLessThan(totalSize);

    // 2. Oversized (>1 MiB) line split across multiple polls triggers discardingOversizedLine,
    // then cleanly resumes matching the next normal line after '\n'.
    const histPath2 = join(rootDir, 'cursor-oversized.jsonl');
    writeFileSync(histPath2, '');
    const cursor2 = createTraexHistoryDeltaCursor(histPath2, Number.NaN);

    const chunk256k = 'b'.repeat(256 * 1024);
    appendFileSync(histPath2, `{"session_id":"${SID_ALT}","text":"` + chunk256k);
    expect(cursor2.match(target).found).toBe(false);
    // Push past 1 MiB without a newline.
    for (let i = 0; i < 4; i += 1) {
      appendFileSync(histPath2, chunk256k);
      expect(cursor2.match(target).found).toBe(false);
    }
    // Finish oversized line and append real receipt.
    appendFileSync(histPath2, '"}\n' + histLine(SID, target));
    expect(cursor2.match(target)).toEqual({ found: true, cliSessionId: SID });

    // 3. Truncate/rewrite while mid-discard resets discardingOversizedLine so the rewritten file matches.
    const histPath3 = join(rootDir, 'cursor-oversized-reset.jsonl');
    writeFileSync(histPath3, 'c'.repeat(1024 * 1024 + 8192));
    const cursor3 = createTraexHistoryDeltaCursor(histPath3, 0);
    expect(cursor3.match(target).found).toBe(false);

    // Truncate and write a small valid receipt at byte 0.
    writeFileSync(histPath3, histLine(SID, target));
    expect(cursor3.match(target)).toEqual({ found: true, cliSessionId: SID });
  });
});

describe('traex-transcript hardening: metadata cache eviction and rollout reset/delete state cleanup', () => {
  it('traexRolloutMeta evicts legacy entries at the 512-entry cap and reads large files by first newline only', () => {
    const batchDir = join(rootDir, 'meta-cache');
    mkdirSync(batchDir, { recursive: true });

    // Seed p0 as a legacy file (no session_meta header).
    const p0 = join(batchDir, `rollout-0000-${SID}.jsonl`);
    writeFileSync(p0, jsonLine(userMsg('legacy first line', 'turn-0')));
    expect(__testOnly_readTraexRolloutMeta(p0)).toEqual({ kind: 'legacy' });

    // Overwrite p0 on disk to a user session_meta; while still cached it must stay 'legacy'.
    const userMetaLine = jsonLine({
      timestamp: '2026-06-04T12:00:00.000Z',
      type: 'session_meta',
      payload: { id: SID, thread_source: 'user', timestamp: '2026-06-04T12:00:00.000Z' },
    });
    writeFileSync(p0, userMetaLine);
    expect(__testOnly_readTraexRolloutMeta(p0)).toEqual({ kind: 'legacy' });

    // Insert 512 distinct legacy rollout paths — if the legacy branch enforces the 512-cap
    // eviction, p0 must be evicted and re-read as 'user'.
    for (let i = 1; i <= 512; i += 1) {
      const pi = join(batchDir, `rollout-${String(i).padStart(4, '0')}-${SID}.jsonl`);
      writeFileSync(pi, jsonLine(userMsg(`legacy-${i}`, `turn-${i}`)));
      expect(__testOnly_readTraexRolloutMeta(pi)).toEqual({ kind: 'legacy' });
    }

    const refreshed = __testOnly_readTraexRolloutMeta(p0);
    expect(refreshed.kind).toBe('user');
    expect(refreshed.startedAtMs).toBe(Date.parse('2026-06-04T12:00:00.000Z'));

    // Large (5 MiB) file with a small session_meta first line resolves cleanly from the first chunk.
    const bigFile = join(batchDir, `rollout-big-${SID}.jsonl`);
    writeFileSync(bigFile, userMetaLine + 'y'.repeat(5 * 1024 * 1024) + '\n');
    expect(__testOnly_readTraexRolloutMeta(bigFile)).toEqual({
      kind: 'user',
      startedAtMs: Date.parse('2026-06-04T12:00:00.000Z'),
    });
  });

  it('drainTraexRollout clears seen turn_id, pending final_answer, and pending mirrors on truncation (reset)', () => {
    const rollout = join(rootDir, `rollout-reset-${SID}.jsonl`);
    // Populate traexSeenUserTurns, traexPendingAgentCache, and traexPendingUserMirrors.
    const initial = [
      jsonLine(userMsg('reused prompt', 'turn-reused')),
      jsonLine(agentFinalMsg('STALE_SECRET_FINAL', 'turn-reused')),
      jsonLine(userMsg('mirror text')),
      // Pad so the truncated replacement is strictly smaller than newOffset.
      jsonLine({ timestamp: '2026-06-04T12:00:02.500Z', type: 'note', payload: { pad: 'p'.repeat(1024) } }),
    ].join('');
    writeFileSync(rollout, initial);

    const first = drainTraexRollout(rollout, 0);
    expect(first.newOffset).toBe(Buffer.byteLength(initial, 'utf8'));
    expect(first.events.filter(e => e.kind === 'user')).toHaveLength(2);

    // Truncate/rotate to a smaller file that:
    // 1. reuses 'turn-reused' with an empty task_complete (must NOT leak STALE_SECRET_FINAL),
    // 2. reuses 'turn-reused' user_message (must NOT be deduplicated away),
    // 3. emits an item_completed UserMessage with 'mirror text' (must emit 'user', NOT 'turn_bind').
    const rotated = [
      jsonLine(userMsg('fresh prompt', 'turn-reused')),
      jsonLine(taskCompleteMsg('turn-reused', '')),
      jsonLine(userItemCompleted('mirror text', 'turn-mirror-new', 'item-fresh')),
    ].join('');
    expect(Buffer.byteLength(rotated, 'utf8')).toBeLessThan(first.newOffset);
    writeFileSync(rollout, rotated);

    const afterReset = drainTraexRollout(rollout, first.newOffset);
    expect(afterReset.readKind).toBe('read');
    expect(afterReset.events.map(e => [e.kind, e.text, e.sourceTurnId])).toEqual([
      ['user', 'fresh prompt', 'turn-reused'],
      ['assistant_final', '', 'turn-reused'],
      ['user', 'mirror text', 'turn-mirror-new'],
    ]);
  });

  it('drainTraexRollout clears state when truncated to zero bytes and when file disappears (ENOENT)', () => {
    // Part A: Truncated to 0 bytes (idle after reset).
    const truncPath = join(rootDir, `rollout-trunc0-${SID}.jsonl`);
    const seeded = jsonLine(userMsg('seed', 'turn-zero')) + jsonLine(agentFinalMsg('OLD_ZERO_FINAL', 'turn-zero'));
    writeFileSync(truncPath, seeded);
    const d1 = drainTraexRollout(truncPath, 0);
    expect(d1.newOffset).toBeGreaterThan(0);

    writeFileSync(truncPath, '');
    const d2 = drainTraexRollout(truncPath, d1.newOffset);
    expect(d2).toEqual({ events: [], newOffset: 0, pendingTail: '', readKind: 'idle' });

    writeFileSync(truncPath, jsonLine(userMsg('after zero', 'turn-zero')) + jsonLine(taskCompleteMsg('turn-zero', '')));
    const d3 = drainTraexRollout(truncPath, d2.newOffset);
    expect(d3.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'after zero'],
      ['assistant_final', ''],
    ]);

    // Part B: Deleted (ENOENT) then recreated with the same path and turn id.
    const enoentPath = join(rootDir, `rollout-enoent-${SID}.jsonl`);
    writeFileSync(
      enoentPath,
      jsonLine(userMsg('before unlink', 'turn-enoent'))
        + jsonLine(agentFinalMsg('OLD_ENOENT_FINAL', 'turn-enoent'))
        + jsonLine(userMsg('ghost mirror')),
    );
    const e1 = drainTraexRollout(enoentPath, 0);
    expect(e1.newOffset).toBeGreaterThan(0);

    unlinkSync(enoentPath);
    const e2 = drainTraexRollout(enoentPath, e1.newOffset);
    expect(e2).toEqual({ events: [], newOffset: 0, pendingTail: '', readKind: 'skip' });

    writeFileSync(
      enoentPath,
      jsonLine(userMsg('after recreate', 'turn-enoent'))
        + jsonLine(taskCompleteMsg('turn-enoent', ''))
        + jsonLine(userItemCompleted('ghost mirror', 'turn-ghost-new', 'item-ghost')),
    );
    const e3 = drainTraexRollout(enoentPath, e2.newOffset);
    expect(e3.events.map(e => [e.kind, e.text, e.sourceTurnId])).toEqual([
      ['user', 'after recreate', 'turn-enoent'],
      ['assistant_final', '', 'turn-enoent'],
      ['user', 'ghost mirror', 'turn-ghost-new'],
    ]);
  });

  it('drainTraexRollout probe mode does not clear live rollout state on reset or ENOENT', () => {
    const rollout = join(rootDir, `rollout-probe-safe-${SID}.jsonl`);
    const backup = join(rootDir, `rollout-probe-safe-${SID}.jsonl.bak`);
    const part1 = jsonLine(userMsg('live prompt', 'turn-live'))
      + jsonLine(agentFinalMsg('LIVE_FINAL_ANSWER', 'turn-live'));
    writeFileSync(rollout, part1);

    const first = drainTraexRollout(rollout, 0);
    expect(first.events.map(e => e.kind)).toEqual(['user']);

    // Probe with an oversized offset (triggers size < start reset inside probe) must NOT wipe live state.
    const probeReset = drainTraexRollout(rollout, first.newOffset + 9999, { probe: true });
    expect(probeReset.readKind).toBe('read');

    // Probe while file is temporarily absent (triggers ENOENT inside probe) must NOT wipe live state.
    renameSync(rollout, backup);
    const probeMissing = drainTraexRollout(rollout, first.newOffset, { probe: true });
    expect(probeMissing).toEqual({ events: [], newOffset: 0, pendingTail: '', readKind: 'skip' });
    renameSync(backup, rollout);

    // Live terminal arrives with empty last_agent_message — must still recover LIVE_FINAL_ANSWER!
    appendFileSync(rollout, jsonLine(taskCompleteMsg('turn-live', '')));
    const second = drainTraexRollout(rollout, first.newOffset);
    expect(second.events.map(e => [e.kind, e.text])).toEqual([
      ['assistant_final', 'LIVE_FINAL_ANSWER'],
    ]);
  });
});
