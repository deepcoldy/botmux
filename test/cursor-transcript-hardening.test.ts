import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __cursorTranscriptCacheSizeForTest,
  __hasCursorTranscriptCacheEntryForTest,
  baselineCursorTranscript,
  confirmCursorAllocatedTranscript,
  CURSOR_MAX_DRAIN_BYTES,
  CURSOR_MAX_LINE_BYTES,
  CURSOR_MAX_PENDING_TAIL_BYTES,
  cursorProjectSlug,
  drainCursorTranscript,
  findCursorChatBySessionMarker,
  findCursorTranscriptByChatId,
  MARKER_HEAD_CACHE_MAX_ENTRIES,
  readExactUpTo,
  recoverCursorAllocatedFollowUps,
  resetCursorTranscriptCache,
  scanCursorAdoptPreambleEvents,
} from '../src/services/cursor-transcript.js';

function line(obj: unknown): string {
  return `${JSON.stringify(obj)}\n`;
}

function userMsg(text: string) {
  return { role: 'user', message: { content: [{ type: 'text', text }] } };
}

function assistantFinal(text: string) {
  return { role: 'assistant', message: { content: [{ type: 'text', text }] } };
}

const FOOTER_OK = line({ type: 'turn_ended', status: 'success' });

function makeUuid(index: number): string {
  const tail = index.toString(16).padStart(12, '0');
  return `11111111-2222-4333-8444-${tail}`;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'cursor-transcript-hardening-'));
  resetCursorTranscriptCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetCursorTranscriptCache();
  rmSync(dir, { recursive: true, force: true });
});

describe('symlink, path-traversal, and FIFO non-blocking guards', () => {
  const sessionId = '0abd9031-96ef-4cda-8095-1ea4e27df20e';
  const chatId = 'beee2392-461e-4fc1-b0ae-8a58c4f517fb';
  const spawnMarker = '<botmux_routing>botmux_input_id: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</botmux_routing>';

  function openingRecord(): string {
    return line(userMsg(`hello\n<session_id>${sessionId}</session_id>\n${spawnMarker}`));
  }

  it('drainCursorTranscript refuses symlinks even without pinned identity', () => {
    const secretTarget = join(dir, 'secret.jsonl');
    const linkPath = join(dir, 'transcript-link.jsonl');
    writeFileSync(secretTarget, line(userMsg('secret prompt')) + line(assistantFinal('secret answer')));
    symlinkSync(secretTarget, linkPath);

    expect(drainCursorTranscript(linkPath, 0)).toEqual({ events: [], newOffset: 0, pendingTail: '' });
    expect(drainCursorTranscript(linkPath, 42)).toEqual({ events: [], newOffset: 42, pendingTail: '' });
  });

  it('baselineCursorTranscript refuses symlinks even without pinned identity', () => {
    const secretTarget = join(dir, 'secret.jsonl');
    const linkPath = join(dir, 'transcript-link.jsonl');
    writeFileSync(secretTarget, line(userMsg('secret prompt')) + FOOTER_OK);
    symlinkSync(secretTarget, linkPath);

    expect(baselineCursorTranscript(linkPath)).toBeUndefined();
    expect(baselineCursorTranscript(linkPath, { skipTail: true })).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('handles direct FIFO and symlink-to-FIFO without blocking', () => {
    const fifo = join(dir, 'no-writer.fifo');
    const mk = spawnSync('mkfifo', [fifo]);
    expect(mk.status, String(mk.stderr)).toBe(0);
    const linkToFifo = join(dir, 'link-to-fifo.jsonl');
    symlinkSync(fifo, linkToFifo);

    const started = Date.now();
    expect(drainCursorTranscript(fifo, 0)).toEqual({ events: [], newOffset: 0, pendingTail: '' });
    expect(baselineCursorTranscript(fifo)).toEqual({ newOffset: 0, pendingTail: '' });
    expect(drainCursorTranscript(linkToFifo, 5)).toEqual({ events: [], newOffset: 5, pendingTail: '' });
    expect(baselineCursorTranscript(linkToFifo)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('findCursorTranscriptByChatId rejects path traversal, symlink targets, symlink dirs, and non-regular files', () => {
    const projects = join(dir, 'projects');
    const slugDir = join(projects, 'proj-a');
    const validChatDir = join(slugDir, 'agent-transcripts', chatId);
    mkdirSync(validChatDir, { recursive: true });

    // Path traversal chatIds must fail closed before touching filesystem.
    const externalFile = join(dir, 'outside.jsonl');
    writeFileSync(externalFile, line(userMsg('outside')));
    expect(findCursorTranscriptByChatId('../../outside', projects)).toBeUndefined();
    expect(findCursorTranscriptByChatId(`../${chatId}`, projects)).toBeUndefined();
    expect(findCursorTranscriptByChatId(`${chatId}/../${chatId}`, projects)).toBeUndefined();
    expect(findCursorTranscriptByChatId('not-a-uuid', projects)).toBeUndefined();

    // Symlinked .jsonl target is rejected.
    const symlinkJsonl = join(validChatDir, `${chatId}.jsonl`);
    symlinkSync(externalFile, symlinkJsonl);
    expect(findCursorTranscriptByChatId(chatId, projects)).toBeUndefined();
    unlinkSync(symlinkJsonl);

    // Directory masquerading as .jsonl is rejected.
    mkdirSync(symlinkJsonl);
    expect(findCursorTranscriptByChatId(chatId, projects)).toBeUndefined();
    rmSync(symlinkJsonl, { recursive: true });

    // FIFO masquerading as .jsonl is rejected without blocking.
    if (process.platform !== 'win32') {
      const mk = spawnSync('mkfifo', [symlinkJsonl]);
      expect(mk.status, String(mk.stderr)).toBe(0);
      expect(findCursorTranscriptByChatId(chatId, projects)).toBeUndefined();
      unlinkSync(symlinkJsonl);
    }

    // Symlinked slug directory pointing outside projectsRoot is rejected.
    const outsideSlug = join(dir, 'outside-slug');
    const outsideChatDir = join(outsideSlug, 'agent-transcripts', chatId);
    mkdirSync(outsideChatDir, { recursive: true });
    writeFileSync(join(outsideChatDir, `${chatId}.jsonl`), line(userMsg('escaped')));
    symlinkSync(outsideSlug, join(projects, 'symlink-slug'));
    expect(findCursorTranscriptByChatId(chatId, projects)).toBeUndefined();
    unlinkSync(join(projects, 'symlink-slug'));

    // Symlinked chatId directory is rejected.
    const anotherChatId = makeUuid(99);
    const outsideAnotherDir = join(dir, 'outside-chat');
    mkdirSync(outsideAnotherDir, { recursive: true });
    writeFileSync(join(outsideAnotherDir, `${anotherChatId}.jsonl`), line(userMsg('escaped chat dir')));
    symlinkSync(outsideAnotherDir, join(slugDir, 'agent-transcripts', anotherChatId));
    expect(findCursorTranscriptByChatId(anotherChatId, projects)).toBeUndefined();

    // Legitimate regular file under non-symlink hierarchy succeeds.
    writeFileSync(symlinkJsonl, line(userMsg('legit')));
    expect(findCursorTranscriptByChatId(chatId, projects)).toBe(symlinkJsonl);
  });

  it('findCursorChatBySessionMarker rejects symlinked jsonl, symlinked chat dirs, and FIFOs', () => {
    const projects = join(dir, 'projects');
    const cwd = join(dir, 'workspace');
    mkdirSync(cwd, { recursive: true });
    const transcriptsDir = join(projects, cursorProjectSlug(cwd), 'agent-transcripts');
    mkdirSync(transcriptsDir, { recursive: true });

    const externalFile = join(dir, 'external-marker.jsonl');
    writeFileSync(externalFile, openingRecord());

    // 1) Symlinked .jsonl file inside valid chatId dir -> rejected.
    const symFileChatId = makeUuid(1);
    const symFileChatDir = join(transcriptsDir, symFileChatId);
    mkdirSync(symFileChatDir, { recursive: true });
    symlinkSync(externalFile, join(symFileChatDir, `${symFileChatId}.jsonl`));
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toBeUndefined();

    // 2) Symlinked <chatId> directory pointing outside -> rejected.
    const symDirChatId = makeUuid(2);
    const outsideChatDir = join(dir, 'outside-marker-dir');
    mkdirSync(outsideChatDir, { recursive: true });
    writeFileSync(join(outsideChatDir, `${symDirChatId}.jsonl`), openingRecord());
    symlinkSync(outsideChatDir, join(transcriptsDir, symDirChatId));
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toBeUndefined();

    // 3) FIFO in chatId dir -> rejected without blocking.
    if (process.platform !== 'win32') {
      const fifoChatId = makeUuid(3);
      const fifoChatDir = join(transcriptsDir, fifoChatId);
      mkdirSync(fifoChatDir, { recursive: true });
      const mk = spawnSync('mkfifo', [join(fifoChatDir, `${fifoChatId}.jsonl`)]);
      expect(mk.status, String(mk.stderr)).toBe(0);
      expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toBeUndefined();
    }

    // 4) Legitimate regular transcript still matches cleanly even alongside bad entries.
    const legitChatDir = join(transcriptsDir, chatId);
    mkdirSync(legitChatDir, { recursive: true });
    const legitPath = join(legitChatDir, `${chatId}.jsonl`);
    writeFileSync(legitPath, openingRecord());
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toEqual({
      chatId,
      path: legitPath,
    });
  });
});

describe('bounded chunked drain, oversized line skipping, and pendingTail cap', () => {
  it('drains multi-line increments larger than CURSOR_MAX_DRAIN_BYTES in bounded batches without losing events', () => {
    const transcript = join(dir, 'large-multi-line.jsonl');
    const payload = 'a'.repeat(32 * 1024);
    const count = Math.ceil((CURSOR_MAX_DRAIN_BYTES + 512 * 1024) / (payload.length + 80));
    const expectedTexts: string[] = [];
    const chunks: string[] = [];
    for (let i = 0; i < count; i++) {
      const text = `msg-${i}-${payload}`;
      expectedTexts.push(text);
      chunks.push(line(userMsg(text)));
    }
    chunks.push(FOOTER_OK);
    writeFileSync(transcript, chunks.join(''));
    const fileSize = statSync(transcript).size;
    expect(fileSize).toBeGreaterThan(CURSOR_MAX_DRAIN_BYTES);

    const first = drainCursorTranscript(transcript, 0);
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events.length).toBeLessThan(count);
    expect(first.newOffset).toBeGreaterThan(0);
    expect(first.newOffset).toBeLessThanOrEqual(CURSOR_MAX_DRAIN_BYTES);
    expect(first.pendingTail).toBe('');

    const allTexts = first.events.map(e => e.text);
    const seenUuids = new Set(first.events.map(e => e.uuid));
    let offset = first.newOffset;
    let batches = 1;
    while (allTexts.length < count && batches < 10) {
      const next = drainCursorTranscript(transcript, offset);
      expect(next.newOffset).toBeGreaterThan(offset);
      for (const ev of next.events) {
        expect(seenUuids.has(ev.uuid)).toBe(false);
        seenUuids.add(ev.uuid);
        allTexts.push(ev.text);
      }
      offset = next.newOffset;
      batches++;
    }
    expect(allTexts).toEqual(expectedTexts);
    expect(offset).toBe(fileSize - Buffer.byteLength(FOOTER_OK));
  });

  it('never prematurely consumes a valid JSON object cut right at a non-EOF maxDrainBytes boundary', () => {
    const transcript = join(dir, 'exact-cut.jsonl');
    const line1 = line(userMsg('first'));
    const line2Json = JSON.stringify(assistantFinal('second-at-cut'));
    const line2 = `${line2Json}\n`;
    const line3 = line(userMsg('third'));
    writeFileSync(transcript, line1 + line2 + line3);

    // Set maxDrainBytes so the window ends immediately after `}` of line2,
    // right BEFORE its '\n' (mid-file, not EOF).
    const cutRightAfterJson = Buffer.byteLength(line1) + Buffer.byteLength(line2Json);
    const r1 = drainCursorTranscript(transcript, 0, { maxDrainBytes: cutRightAfterJson });
    expect(r1.events.map(e => e.text)).toEqual(['first']);
    expect(r1.newOffset).toBe(Buffer.byteLength(line1));
    expect(r1.pendingTail).toBe('');

    // Next drain reads line2 and line3 cleanly with zero duplication.
    const r2 = drainCursorTranscript(transcript, r1.newOffset, { maxDrainBytes: 4096 });
    expect(r2.events.map(e => e.text)).toEqual(['second-at-cut', 'third']);
    expect(r2.newOffset).toBe(statSync(transcript).size);
  });

  it('skips an oversized complete line (> CURSOR_MAX_LINE_BYTES) and preserves exact offsets for subsequent records and footer', () => {
    const transcript = join(dir, 'oversized-line.jsonl');
    const before = line(userMsg('before-huge'));
    const huge = line(userMsg('H'.repeat(CURSOR_MAX_LINE_BYTES + 128 * 1024)));
    const afterUser = line(userMsg('after-huge'));
    const afterReply = line(assistantFinal('normal-reply'));
    writeFileSync(transcript, before + huge + afterUser + afterReply + FOOTER_OK);

    const expectedAfterUserOffset = Buffer.byteLength(before) + Buffer.byteLength(huge);
    const expectedFooterOffset = expectedAfterUserOffset + Buffer.byteLength(afterUser) + Buffer.byteLength(afterReply);

    const r = drainCursorTranscript(transcript, 0);
    expect(r.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'before-huge'],
      ['user', 'after-huge'],
      ['assistant_final', 'normal-reply'],
    ]);
    expect(r.events[1].uuid).toBe(`${transcript}:${expectedAfterUserOffset}`);
    expect(r.newOffset).toBe(expectedFooterOffset);
    expect(r.pendingTail).toBe('');
  });

  it('advances past a single oversized line larger than maxDrainBytes without livelocking (including after a footer)', () => {
    const transcript = join(dir, 'oversized-past-window.jsonl');
    const huge = `${JSON.stringify(userMsg('Z'.repeat(20_000)))}\n`;
    const followUp = line(assistantFinal('recovered-after-huge'));
    writeFileSync(transcript, FOOTER_OK + huge + followUp + FOOTER_OK);

    const afterHugeOffset = Buffer.byteLength(FOOTER_OK) + Buffer.byteLength(huge);
    const finalFooterOffset = afterHugeOffset + Buffer.byteLength(followUp);

    // Window (4 KiB) and line cap (8 KiB) are both smaller than `huge` (~20 KiB).
    const r1 = drainCursorTranscript(transcript, 0, {
      maxDrainBytes: 4 * 1024,
      maxLineBytes: 8 * 1024,
      maxPendingTailBytes: 512,
    });
    expect(r1.events).toEqual([]);
    expect(r1.newOffset).toBe(afterHugeOffset);
    expect(r1.pendingTail).toBe('');

    const r2 = drainCursorTranscript(transcript, r1.newOffset, {
      maxDrainBytes: 4 * 1024,
      maxLineBytes: 8 * 1024,
      maxPendingTailBytes: 512,
    });
    expect(r2.events.map(e => [e.kind, e.text])).toEqual([['assistant_final', 'recovered-after-huge']]);
    expect(r2.events[0].uuid).toBe(`${transcript}:${afterHugeOffset}`);
    expect(r2.newOffset).toBe(finalFooterOffset);
  });

  it('caps pendingTail for oversized and large unclosed EOF tails without corrupting UTF-8 boundaries', () => {
    const transcript = join(dir, 'unclosed-huge.jsonl');
    const valid = line(userMsg('ok'));
    const validBytes = Buffer.byteLength(valid);

    // Case A: unclosed tail > CURSOR_MAX_PENDING_TAIL_BYTES and > maxLineBytes (with 3-byte CJK chars).
    const cjkTail = '{"role":"user","message":{"content":[{"type":"text","text":"' + '中'.repeat(30_000);
    writeFileSync(transcript, valid + cjkTail);
    const rHuge = drainCursorTranscript(transcript, 0, {
      maxLineBytes: 32 * 1024,
      maxPendingTailBytes: 1024,
    });
    expect(rHuge.events.map(e => e.text)).toEqual(['ok']);
    expect(rHuge.newOffset).toBe(validBytes);
    expect(Buffer.byteLength(rHuge.pendingTail, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rHuge.pendingTail.length).toBeGreaterThan(0);
    expect(rHuge.pendingTail).not.toContain('\uFFFD');

    // Case B: unclosed unparseable tail <= maxLineBytes but > CURSOR_MAX_PENDING_TAIL_BYTES (default 64 KiB).
    const bigPartial = '{"role":"assistant","message":{"content":[{"type":"text","text":"' + '文'.repeat(30_000);
    writeFileSync(transcript, valid + bigPartial);
    const rPartial = drainCursorTranscript(transcript, 0);
    expect(rPartial.events.map(e => e.text)).toEqual(['ok']);
    expect(rPartial.newOffset).toBe(validBytes);
    expect(Buffer.byteLength(rPartial.pendingTail, 'utf8')).toBeLessThanOrEqual(CURSOR_MAX_PENDING_TAIL_BYTES);
    expect(rPartial.pendingTail).not.toContain('\uFFFD');
  });
});

describe('bounded full-history scan for the adopt preamble', () => {
  it('finds the latest completed turn beyond 4 MiB while returning only the folded pair', () => {
    const transcript = join(dir, 'adopt-preamble-large.jsonl');
    const earlierTurns = Array.from({ length: 128 }, (_, i) =>
      line(userMsg(`early question ${i}`)) + line(assistantFinal(`early answer ${i}`))).join('');
    const filler = line({
      role: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'x'.repeat(32 * 1024) },
          { type: 'tool_use', name: 'Read', input: {} },
        ],
      },
    }).repeat(Math.ceil((CURSOR_MAX_DRAIN_BYTES + 128 * 1024) / (32 * 1024)));
    writeFileSync(transcript,
      earlierTurns + filler + line(userMsg('LATEST_QUESTION')) + line(assistantFinal('LATEST_ANSWER')) + FOOTER_OK);
    expect(statSync(transcript).size).toBeGreaterThan(CURSOR_MAX_DRAIN_BYTES);

    const events = scanCursorAdoptPreambleEvents(transcript);
    expect(events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'LATEST_QUESTION'],
      ['assistant_final', 'LATEST_ANSWER'],
    ]);
  });

  it('keeps the earlier usable answer across an unanswered tail and an empty failed EOF footer', () => {
    const transcript = join(dir, 'adopt-preamble-fold-semantics.jsonl');
    const usable = line(userMsg('usable question')) + line(assistantFinal('usable answer'));
    const failedFooter = line({ type: 'turn_ended', status: 'error', error: 'provider failed' }).trimEnd();
    writeFileSync(transcript, usable + line(userMsg('unanswered question')) + failedFooter);

    expect(scanCursorAdoptPreambleEvents(transcript).map(event => [event.kind, event.text])).toEqual([
      ['user', 'usable question'],
      ['assistant_final', 'usable answer'],
    ]);
  });
});

describe('strict offset validation and short-read drift prevention', () => {
  it('drainCursorTranscript fails closed on negative, NaN, fractional, and non-safe offsets without -1 drift', () => {
    const transcript = join(dir, 'offset-guard.jsonl');
    writeFileSync(transcript, line(userMsg('hello')) + line(assistantFinal('world')));

    for (const badOffset of [-1, -100, Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const r = drainCursorTranscript(transcript, badOffset);
      expect(r).toEqual({ events: [], newOffset: 0, pendingTail: '' });
    }

    // Valid 0 offset still drains normally afterwards.
    const ok = drainCursorTranscript(transcript, 0);
    expect(ok.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'hello'],
      ['assistant_final', 'world'],
    ]);
    expect(ok.events[0].uuid).toBe(`${transcript}:0`);
  });

  it('recoverCursorAllocatedFollowUps fails closed on invalid offsets without propagating NaN or negatives', () => {
    const projectsRoot = join(dir, 'projects');
    const workingDir = join(dir, 'work');
    mkdirSync(workingDir, { recursive: true });
    const chatId = makeUuid(7);
    const slug = cursorProjectSlug(workingDir);
    const chatDir = join(projectsRoot, slug, 'agent-transcripts', chatId);
    mkdirSync(chatDir, { recursive: true });
    const transcript = join(chatDir, `${chatId}.jsonl`);
    const opening = line(userMsg('opening prompt'));
    const followUp = line(userMsg('next prompt')) + line(assistantFinal('next reply'));
    writeFileSync(transcript, opening + followUp);

    const confirmed = confirmCursorAllocatedTranscript({
      chatId,
      workingDir,
      openingInput: 'opening prompt',
      projectsRoot,
    });
    expect(confirmed).toBeDefined();

    const validMark = [{ offsetAtMark: confirmed!.openingEnd, matches: (t: string) => t === 'next prompt' }];
    for (const bad of [-1, Number.NaN, 2.5, Number.POSITIVE_INFINITY]) {
      expect(recoverCursorAllocatedFollowUps({ ...confirmed!, openingEnd: bad }, validMark, () => false)).toBeUndefined();
      expect(recoverCursorAllocatedFollowUps(confirmed!, [{ offsetAtMark: bad, matches: (t: string) => t === 'next prompt' }], () => false)).toBeUndefined();
      expect(recoverCursorAllocatedFollowUps(confirmed!, validMark, () => false, { offset: bad, collecting: true })).toBeUndefined();
    }

    // Valid offsets still recover cleanly.
    const recovered = recoverCursorAllocatedFollowUps(confirmed!, validMark, () => false);
    expect(recovered?.offset).toBe(confirmed!.openingEnd);
    expect(recovered?.snapshot.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'next prompt'],
      ['assistant_final', 'next reply'],
    ]);
  });

  it('readExactUpTo loops across short reads and distinguishes full reads from EOF', () => {
    const filePath = join(dir, 'short-read.jsonl');
    const content = Buffer.from(line(userMsg('多字节中文短读验证 🚀')) + line(assistantFinal('完整内容')), 'utf8');
    writeFileSync(filePath, content);

    const fd = openSync(filePath, 'r');
    try {
      let calls = 0;
      const chunkedRead = ((f, buf, offset, length, position) => {
        calls++;
        return readSync(f, buf, offset, Math.min(length, 7), position);
      }) as typeof readSync;

      const exact = readExactUpTo(fd, 0, content.length, chunkedRead);
      expect(calls).toBeGreaterThan(5);
      expect(exact.eof).toBe(false);
      expect(exact.data.equals(content)).toBe(true);

      const pastEof = readExactUpTo(fd, 0, content.length + 64, chunkedRead);
      expect(pastEof.eof).toBe(true);
      expect(pastEof.data.equals(content)).toBe(true);
    } finally {
      closeSync(fd);
    }
  });

  it('maintains zero byte-offset drift across multi-byte UTF-8 turns and footer rewrites under small chunks', () => {
    const transcript = join(dir, 'utf8-footer-turns.jsonl');
    const turns: Array<[string, string]> = [
      ['第一轮：你好世界 🌍', '回复一：收到 ✅'],
      ['第二轮：检查边界条件', '回复二：全部精确 🎯'],
      ['第三轮：最终确认', '回复三：零漂移'],
    ];

    let offset = 0;
    const seen: Array<[string, string]> = [];
    for (const [u, a] of turns) {
      if (offset > 0) truncateSync(transcript, offset);
      appendFileSync(transcript, line(userMsg(u)) + line(assistantFinal(a)) + FOOTER_OK);
      const r = drainCursorTranscript(transcript, offset, { maxDrainBytes: 4096 });
      seen.push(...r.events.map(e => [e.kind, e.text] as [string, string]));
      offset = r.newOffset;
      expect(offset).toBe(statSync(transcript).size - Buffer.byteLength(FOOTER_OK));
    }
    expect(seen).toEqual([
      ['user', '第一轮：你好世界 🌍'],
      ['assistant_final', '回复一：收到 ✅'],
      ['user', '第二轮：检查边界条件'],
      ['assistant_final', '回复二：全部精确 🎯'],
      ['user', '第三轮：最终确认'],
      ['assistant_final', '回复三：零漂移'],
    ]);
  });
});

describe('markerHeadCache bounded LRU, failure eviction, and explicit reset', () => {
  const sessionId = '0abd9031-96ef-4cda-8095-1ea4e27df20e';
  const spawnMarker = '<botmux_routing>botmux_input_id: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</botmux_routing>';
  const otherMarker = '<botmux_routing>botmux_input_id: cccccccccccccccccccccccccccccccc</botmux_routing>';

  function opening(marker = otherMarker): string {
    return line(userMsg(`prompt\n<session_id>${sessionId}</session_id>\n${marker}`));
  }

  it('caps markerHeadCache at MARKER_HEAD_CACHE_MAX_ENTRIES with LRU eviction and refreshes order on hit', () => {
    const projects = join(dir, 'projects');
    const hotCwd = join(dir, 'hot-cwd');
    const coldCwd = join(dir, 'cold-cwd');
    const fillerCwd = join(dir, 'filler-cwd');
    mkdirSync(hotCwd, { recursive: true });
    mkdirSync(coldCwd, { recursive: true });
    mkdirSync(fillerCwd, { recursive: true });

    const hotDir = join(projects, cursorProjectSlug(hotCwd), 'agent-transcripts');
    const coldDir = join(projects, cursorProjectSlug(coldCwd), 'agent-transcripts');
    const fillerDir = join(projects, cursorProjectSlug(fillerCwd), 'agent-transcripts');
    mkdirSync(hotDir, { recursive: true });
    mkdirSync(coldDir, { recursive: true });
    mkdirSync(fillerDir, { recursive: true });

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

    const hotId = makeUuid(1000);
    const coldId = makeUuid(1001);
    mkdirSync(join(hotDir, hotId), { recursive: true });
    mkdirSync(join(coldDir, coldId), { recursive: true });
    const hotPath = join(hotDir, hotId, `${hotId}.jsonl`);
    const coldPath = join(coldDir, coldId, `${coldId}.jsonl`);
    writeFileSync(hotPath, opening(spawnMarker));
    writeFileSync(coldPath, opening(otherMarker));
    utimesSync(hotPath, new Date(now), new Date(now));
    utimesSync(coldPath, new Date(now), new Date(now));

    // Insert hotPath first, then coldPath second.
    expect(findCursorChatBySessionMarker(sessionId, hotCwd, projects, { spawnMarker })?.path).toBe(hotPath);
    expect(findCursorChatBySessionMarker(sessionId, coldCwd, projects, { spawnMarker })).toBeUndefined();
    expect(__cursorTranscriptCacheSizeForTest()).toBe(2);

    // Advance clock past grace window and hit hotPath -> refreshes hotPath to MRU (after coldPath).
    clock.mockReturnValue(now + 5_000);
    expect(findCursorChatBySessionMarker(sessionId, hotCwd, projects, { spawnMarker })?.path).toBe(hotPath);

    // Scan MARKER_HEAD_CACHE_MAX_ENTRIES - 1 filler entries -> total 513 distinct paths;
    // must cap at MARKER_HEAD_CACHE_MAX_ENTRIES, evict coldPath (LRU), and keep hotPath (MRU).
    for (let i = 1; i <= MARKER_HEAD_CACHE_MAX_ENTRIES - 1; i++) {
      const id = makeUuid(i);
      const chatDir = join(fillerDir, id);
      mkdirSync(chatDir, { recursive: true });
      writeFileSync(join(chatDir, `${id}.jsonl`), opening(otherMarker));
    }

    findCursorChatBySessionMarker(sessionId, fillerCwd, projects, { spawnMarker });
    expect(__cursorTranscriptCacheSizeForTest()).toBe(MARKER_HEAD_CACHE_MAX_ENTRIES);
    expect(__hasCursorTranscriptCacheEntryForTest(coldPath)).toBe(false);
    expect(__hasCursorTranscriptCacheEntryForTest(hotPath)).toBe(true);
  });

  it('evicts stale cache entries immediately when a cached path is replaced by a symlink, directory, or FIFO', () => {
    const projects = join(dir, 'projects');
    const cwd = join(dir, 'evict-cwd');
    mkdirSync(cwd, { recursive: true });
    const chatId = makeUuid(50);
    const chatDir = join(projects, cursorProjectSlug(cwd), 'agent-transcripts', chatId);
    mkdirSync(chatDir, { recursive: true });
    const transcript = join(chatDir, `${chatId}.jsonl`);
    writeFileSync(transcript, opening(spawnMarker));

    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })?.path).toBe(transcript);
    expect(__hasCursorTranscriptCacheEntryForTest(transcript)).toBe(true);

    // Replace with symlink -> must fail closed AND evict stale cache entry.
    const external = join(dir, 'ext.jsonl');
    writeFileSync(external, opening(spawnMarker));
    unlinkSync(transcript);
    symlinkSync(external, transcript);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toBeUndefined();
    expect(__hasCursorTranscriptCacheEntryForTest(transcript)).toBe(false);

    // Restore regular file, re-cache, then replace with directory -> must evict.
    unlinkSync(transcript);
    writeFileSync(transcript, opening(spawnMarker));
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })?.path).toBe(transcript);
    expect(__hasCursorTranscriptCacheEntryForTest(transcript)).toBe(true);
    unlinkSync(transcript);
    mkdirSync(transcript);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toBeUndefined();
    expect(__hasCursorTranscriptCacheEntryForTest(transcript)).toBe(false);

    // Restore regular file, re-cache, then replace with FIFO -> must evict without blocking.
    if (process.platform !== 'win32') {
      rmSync(transcript, { recursive: true });
      writeFileSync(transcript, opening(spawnMarker));
      expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })?.path).toBe(transcript);
      expect(__hasCursorTranscriptCacheEntryForTest(transcript)).toBe(true);
      unlinkSync(transcript);
      const mk = spawnSync('mkfifo', [transcript]);
      expect(mk.status, String(mk.stderr)).toBe(0);
      expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })).toBeUndefined();
      expect(__hasCursorTranscriptCacheEntryForTest(transcript)).toBe(false);
    }
  });

  it('resetCursorTranscriptCache evicts a single path or clears the entire cache', () => {
    const projects = join(dir, 'projects');
    const cwd = join(dir, 'reset-cwd');
    mkdirSync(cwd, { recursive: true });
    const transcriptsDir = join(projects, cursorProjectSlug(cwd), 'agent-transcripts');
    const idA = makeUuid(61);
    const idB = makeUuid(62);
    mkdirSync(join(transcriptsDir, idA), { recursive: true });
    mkdirSync(join(transcriptsDir, idB), { recursive: true });
    const pathA = join(transcriptsDir, idA, `${idA}.jsonl`);
    const pathB = join(transcriptsDir, idB, `${idB}.jsonl`);
    writeFileSync(pathA, opening(spawnMarker));
    writeFileSync(pathB, opening(otherMarker));

    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker })?.path).toBe(pathA);
    expect(__cursorTranscriptCacheSizeForTest()).toBe(2);
    expect(__hasCursorTranscriptCacheEntryForTest(pathA)).toBe(true);
    expect(__hasCursorTranscriptCacheEntryForTest(pathB)).toBe(true);

    resetCursorTranscriptCache(pathA);
    expect(__hasCursorTranscriptCacheEntryForTest(pathA)).toBe(false);
    expect(__hasCursorTranscriptCacheEntryForTest(pathB)).toBe(true);
    expect(__cursorTranscriptCacheSizeForTest()).toBe(1);

    resetCursorTranscriptCache();
    expect(__cursorTranscriptCacheSizeForTest()).toBe(0);
    expect(__hasCursorTranscriptCacheEntryForTest(pathB)).toBe(false);
  });
});
