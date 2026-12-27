import { afterEach, describe, expect, it } from 'vitest';
import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertOpenedInsideTree,
  inspectLastClaudeTurn,
  restoreRewoundTranscript,
  rewindClaudeTranscript,
  scanClaudeTranscriptCheckpoints,
  waitForTranscriptQuiet,
  withOpenTranscript,
  type RewindResult,
} from '../src/core/context-rewind.js';

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const userTurn = (text: string, uuid: string, at = '2026-11-20T01:00:00.000Z') => ({
  parentUuid: 'p0',
  isSidechain: false,
  type: 'user',
  uuid,
  timestamp: at,
  message: { role: 'user', content: `<user_message>\n${text}\n</user_message>` },
});

const assistantReply = (text: string, uuid = 'a1') => ({
  type: 'assistant',
  uuid,
  message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
});

const apiError = (status = 503, error = 'server_error') => ({
  type: 'assistant',
  uuid: `err-${status}`,
  error,
  isApiErrorMessage: true,
  apiErrorStatus: status,
  message: {
    role: 'assistant',
    model: '<synthetic>',
    content: [{ type: 'text', text: `API Error: ${status} upstream failed` }],
    stop_reason: 'stop_sequence',
  },
});

const turnDuration = { type: 'system', subtype: 'turn_duration', durationMs: 320 };

function writeTranscript(lines: unknown[], rawTail = ''): string {
  const dir = makeTempDir('botmux-rewind-hardening-');
  const filePath = join(dir, 'session.jsonl');
  writeFileSync(filePath, lines.map(line => `${JSON.stringify(line)}\n`).join('') + rawTail);
  return filePath;
}

function makeTreeFixture() {
  const base = makeTempDir('botmux-rewind-tree-hardening-');
  const root = join(base, 'tree');
  const projectDir = join(root, 'projects', 'proj-a');
  mkdirSync(projectDir, { recursive: true });
  const transcriptPath = join(projectDir, 'session.jsonl');
  const content = [
    userTurn('first turn', 'u1'),
    assistantReply('ok', 'a1'),
    userTurn('second turn', 'u2'),
    apiError(),
    turnDuration,
  ].map(l => `${JSON.stringify(l)}\n`).join('');
  writeFileSync(transcriptPath, content);

  const outside = join(base, 'outside');
  mkdirSync(join(outside, 'projects', 'proj-a'), { recursive: true });
  const outsideFile = join(outside, 'projects', 'proj-a', 'session.jsonl');
  writeFileSync(outsideFile, [
    userTurn('OUTSIDE_SECRET_1', 'u1'),
    assistantReply('ok', 'a1'),
    userTurn('OUTSIDE_SECRET_2', 'u2'),
  ].map(l => `${JSON.stringify(l)}\n`).join(''));

  const backupDir = join(base, 'backups');
  mkdirSync(backupDir, { recursive: true });

  return { base, root, projectDir, transcriptPath, outside, outsideFile, backupDir };
}

const pinnedCut = (result: RewindResult, offset: number) => ({
  ...result,
  offset,
  removed: result.removed!,
});

const noProc = () => {
  throw new Error('no /proc');
};

describe('tree root symlink containment and backupDir isolation', () => {
  it('assertOpenedInsideTree rejects a symlink root without pin on both /proc and no-/proc paths', () => {
    const base = makeTempDir('botmux-root-symlink-');
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    const outsideFile = join(outside, 'session.jsonl');
    writeFileSync(outsideFile, `${JSON.stringify(userTurn('HOST_SECRET', 'u1'))}\n`);

    const symlinkRoot = join(base, 'symlink-root');
    symlinkSync(outside, symlinkRoot);
    const viaLinkPath = join(symlinkRoot, 'session.jsonl');

    const fd = openSync(viaLinkPath, 'r');
    try {
      const procMock = () => realpathSync(outsideFile);
      expect(() => assertOpenedInsideTree(fd, viaLinkPath, symlinkRoot, procMock))
        .toThrow(/not a directory/);
      expect(() => assertOpenedInsideTree(fd, viaLinkPath, symlinkRoot, noProc))
        .toThrow(/not a directory/);
    } finally {
      closeSync(fd);
    }
  });

  it('scan and rewind refuse when writableTreeRoot itself is a symlink', () => {
    const { base, outside, outsideFile, backupDir } = makeTreeFixture();
    const symlinkRoot = join(base, 'sym-tree');
    symlinkSync(outside, symlinkRoot);
    const transcriptThroughSymRoot = join(symlinkRoot, 'projects', 'proj-a', 'session.jsonl');
    const before = readFileSync(outsideFile, 'utf8');
    const [latest] = scanClaudeTranscriptCheckpoints(outsideFile);

    expect(() => scanClaudeTranscriptCheckpoints(transcriptThroughSymRoot, 10, { writableTreeRoot: symlinkRoot }))
      .toThrow(/not a directory/);
    expect(() => rewindClaudeTranscript(transcriptThroughSymRoot, latest!.offset, Date.UTC(2026, 10, 20), {
      writableTreeRoot: symlinkRoot,
      backupDir,
    })).toThrow(/not a directory/);
    expect(readFileSync(outsideFile, 'utf8')).toBe(before);
    expect(readdirSync(backupDir)).toEqual([]);
  });

  it('rewind rejects backupDir equal to writableTreeRoot or transcript directory', () => {
    const { root, projectDir, transcriptPath } = makeTreeFixture();
    const before = readFileSync(transcriptPath, 'utf8');
    const [latest] = scanClaudeTranscriptCheckpoints(transcriptPath, 10, { writableTreeRoot: root });

    for (const badBackupDir of [root, projectDir]) {
      expect(() => rewindClaudeTranscript(transcriptPath, latest!.offset, Date.UTC(2026, 10, 20), {
        writableTreeRoot: root,
        backupDir: badBackupDir,
      })).toThrow(/cannot be the CLI-writable root or transcript directory/);
    }
    expect(readFileSync(transcriptPath, 'utf8')).toBe(before);
    expect(readdirSync(projectDir)).toEqual(['session.jsonl']);
  });

  it('rewind rejects backupDir resolving to writableTreeRoot or transcript directory via symlink or non-directory file', () => {
    const { base, root, projectDir, transcriptPath } = makeTreeFixture();
    const before = readFileSync(transcriptPath, 'utf8');
    const [latest] = scanClaudeTranscriptCheckpoints(transcriptPath, 10, { writableTreeRoot: root });

    const aliasToRoot = join(base, 'alias-to-tree');
    symlinkSync(root, aliasToRoot);
    const aliasToProject = join(base, 'alias-to-project');
    symlinkSync(projectDir, aliasToProject);
    const fileAsBackupDir = join(base, 'not-a-dir');
    writeFileSync(fileAsBackupDir, 'occupied');

    for (const badBackupDir of [aliasToRoot, aliasToProject, fileAsBackupDir]) {
      expect(() => rewindClaudeTranscript(transcriptPath, latest!.offset, Date.UTC(2026, 10, 20), {
        writableTreeRoot: root,
        backupDir: badBackupDir,
      })).toThrow(/not a directory|resolves to the CLI-writable root/);
    }
    expect(readFileSync(transcriptPath, 'utf8')).toBe(before);
    expect(readdirSync(projectDir)).toEqual(['session.jsonl']);
  });

  it('rewind rejects a symlink backupDir both upfront and when swapped during beforeBackup', () => {
    const { base, root, transcriptPath, backupDir } = makeTreeFixture();
    const before = readFileSync(transcriptPath, 'utf8');
    const [latest] = scanClaudeTranscriptCheckpoints(transcriptPath, 10, { writableTreeRoot: root });

    const attackerDir = join(base, 'attacker-target');
    mkdirSync(attackerDir, { recursive: true });
    const symlinkBackup = join(base, 'sym-backup');
    symlinkSync(attackerDir, symlinkBackup);

    expect(() => rewindClaudeTranscript(transcriptPath, latest!.offset, Date.UTC(2026, 10, 20), {
      writableTreeRoot: root,
      backupDir: symlinkBackup,
    })).toThrow(/not a directory/);
    expect(readdirSync(attackerDir)).toEqual([]);
    expect(readFileSync(transcriptPath, 'utf8')).toBe(before);

    // Swap a real backupDir for a symlink during the beforeBackup window.
    expect(() => rewindClaudeTranscript(transcriptPath, latest!.offset, Date.UTC(2026, 10, 20, 1), {
      writableTreeRoot: root,
      backupDir,
      beforeBackup: () => {
        rmSync(backupDir, { recursive: true });
        symlinkSync(attackerDir, backupDir);
      },
    })).toThrow(/not a directory/);
    expect(readdirSync(attackerDir)).toEqual([]);
    expect(readFileSync(transcriptPath, 'utf8')).toBe(before);
  });
});

describe('bounded budgets and TOCTOU verification in withOpenTranscript / scan / lastTurn', () => {
  it('withOpenTranscript.read rejects NaN, negative, and non-finite budgets', () => {
    const path = writeTranscript([userTurn('a', 'u1'), assistantReply('ok')]);
    withOpenTranscript(path, {}, transcript => {
      for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => transcript.read(bad)).toThrow(RangeError);
      }
    });
  });

  it('scanClaudeTranscriptCheckpoints and transcript.scan reject non-positive or non-integer limits', () => {
    const path = writeTranscript([userTurn('a', 'u1'), assistantReply('ok')]);
    for (const bad of [Number.NaN, 0, -3, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => scanClaudeTranscriptCheckpoints(path, bad)).toThrow(RangeError);
    }
    withOpenTranscript(path, {}, transcript => {
      for (const bad of [Number.NaN, 0, -1, 2.2]) {
        expect(() => transcript.scan(bad)).toThrow(RangeError);
      }
    });
  });

  it('withOpenTranscript rejects cut when the same inode is appended or overwritten after scan()', () => {
    const path = writeTranscript([userTurn('first', 'u1'), assistantReply('ok'), userTurn('second', 'u2')]);
    const appendedLine = `${JSON.stringify(userTurn('third', 'u3'))}\n`;
    expect(() => withOpenTranscript(path, {}, transcript => {
      const [latest] = transcript.scan(10);
      appendFileSync(path, appendedLine);
      return transcript.cut(latest!.offset, Date.UTC(2026, 10, 20));
    })).toThrow(/changed after inspection/);
    expect(readFileSync(path, 'utf8')).toContain('third');

    // Same-size in-place modification on the same inode is also caught.
    const path2 = writeTranscript([userTurn('first', 'u1'), assistantReply('ok'), userTurn('second', 'u2')]);
    const orig = readFileSync(path2);
    expect(() => withOpenTranscript(path2, {}, transcript => {
      const [latest] = transcript.scan(10);
      const patched = Buffer.from(orig);
      const idx = patched.indexOf('second');
      patched.write('SECOND', idx);
      const fd = openSync(path2, 'r+');
      try {
        writeSync(fd, patched, 0, patched.length, 0);
      } finally {
        closeSync(fd);
      }
      return transcript.cut(latest!.offset, Date.UTC(2026, 10, 20, 2));
    })).toThrow(/changed after inspection/);
    expect(readFileSync(path2, 'utf8')).toContain('SECOND');
  });

  it('withOpenTranscript rejects cut when the same inode changes after lastTurn() or during onBackupWritten', () => {
    const path = writeTranscript([
      userTurn('first', 'u1'),
      assistantReply('ok'),
      userTurn('failed', 'u2'),
      apiError(),
      turnDuration,
    ]);
    const extra = `${JSON.stringify(assistantReply('late arrival', 'a2'))}\n`;
    expect(() => withOpenTranscript(path, {}, transcript => {
      const turn = transcript.lastTurn();
      expect(turn.outcome).toBe('error_only');
      appendFileSync(path, extra);
      return transcript.cut(turn.offset!, Date.UTC(2026, 10, 20, 3), { backup: 'removed' });
    })).toThrow(/changed after inspection/);
    expect(readFileSync(path, 'utf8')).toContain('late arrival');

    // Also caught if appended between backup completion and ftruncate (onBackupWritten window).
    const path2 = writeTranscript([
      userTurn('first', 'u1'),
      assistantReply('ok'),
      userTurn('failed', 'u2'),
      apiError(),
      turnDuration,
    ]);
    expect(() => withOpenTranscript(path2, {
      onBackupWritten: () => {
        appendFileSync(path2, extra);
      },
    }, transcript => {
      const turn = transcript.lastTurn();
      return transcript.cut(turn.offset!, Date.UTC(2026, 10, 20, 4), { backup: 'removed' });
    })).toThrow(/changed after inspection/);
    expect(readFileSync(path2, 'utf8')).toContain('late arrival');
  });

  it('inspectLastClaudeTurn enforces exact sub-1MB byte budgets and fails closed on invalid limits', () => {
    const bigThinking = {
      type: 'assistant',
      uuid: 'a-think',
      message: { role: 'assistant', model: 'claude-x', content: [{ type: 'thinking', thinking: 't'.repeat(4096) }], stop_reason: 'end_turn' },
    };
    const path = writeTranscript([
      userTurn('earlier', 'u0'),
      assistantReply('done', 'a0'),
      userTurn('failed turn', 'u1'),
      bigThinking,
      apiError(),
      turnDuration,
    ]);

    // 200 bytes cannot reach the prompt behind a 4KB thinking record: must NOT over-read into 1MB chunk.
    expect(inspectLastClaudeTurn(path, 200).outcome).toBe('other');
    // Sufficient budget succeeds.
    expect(inspectLastClaudeTurn(path, 16_384)).toMatchObject({
      outcome: 'error_only',
      uuid: 'u1',
      resumable: true,
    });
    // Invalid limits fail closed to 'other'.
    for (const bad of [Number.NaN, 0, -100, 0.5, Number.POSITIVE_INFINITY]) {
      expect(inspectLastClaudeTurn(path, bad).outcome).toBe('other');
    }
  });
});

describe('streaming bounded scan and oversize line protection', () => {
  it('skips lines exceeding 16MB fail-closed while preserving exact offsets and removedBytes', () => {
    const dir = makeTempDir('botmux-oversize-line-');
    const path = join(dir, 'session.jsonl');
    const oversizePayload = 'x'.repeat((16 << 20) + 4096);
    const oversizeAssistantLine = `${JSON.stringify({
      type: 'assistant',
      uuid: 'a-giant',
      message: { role: 'assistant', content: [{ type: 'text', text: oversizePayload }] },
    })}\n`;
    const turn1Line = `${JSON.stringify(userTurn('turn one', 'u1'))}\n`;
    const turn2Line = `${JSON.stringify(userTurn('turn two', 'u2'))}\n`;
    writeFileSync(path, oversizeAssistantLine + turn1Line + turn2Line);

    const totalSize = statSync(path).size;
    const cps = scanClaudeTranscriptCheckpoints(path, 10);
    expect(cps).toHaveLength(2);
    // Oversize assistant line before u1 was skipped fail-closed, so u1 is NOT resumable.
    expect(cps[1]).toMatchObject({
      index: 2,
      uuid: 'u1',
      resumable: false,
      offset: Buffer.byteLength(oversizeAssistantLine),
      removedBytes: totalSize - Buffer.byteLength(oversizeAssistantLine),
    });
    expect(cps[0]).toMatchObject({
      index: 1,
      uuid: 'u2',
      resumable: true,
      offset: Buffer.byteLength(oversizeAssistantLine) + Buffer.byteLength(turn1Line),
      removedBytes: Buffer.byteLength(turn2Line),
    });

    // Rewinding to u2 cuts at the exact computed offset.
    const res = rewindClaudeTranscript(path, cps[0]!.offset, Date.UTC(2026, 10, 20, 5), { backup: 'removed' });
    expect(res.removedBytes).toBe(Buffer.byteLength(turn2Line));
    expect(statSync(path).size).toBe(cps[0]!.offset);
  }, 30_000);

  it('handles multi-chunk lines under the 16MB cap and bounded checkpoint ring window', () => {
    const dir = makeTempDir('botmux-multichunk-');
    const path = join(dir, 'session.jsonl');
    const mediumAssistant = `${JSON.stringify({
      type: 'assistant',
      uuid: 'a-med',
      message: { role: 'assistant', content: [{ type: 'text', text: 'm'.repeat(2_500_000) }] },
    })}\n`;
    const turns = Array.from({ length: 12 }, (_, i) => `${JSON.stringify(userTurn(`turn ${i + 1}`, `u${i + 1}`))}\n`);
    writeFileSync(path, mediumAssistant + turns.join(''));

    const cps = scanClaudeTranscriptCheckpoints(path, 3);
    expect(cps.map(cp => [cp.index, cp.uuid, cp.resumable])).toEqual([
      [1, 'u12', true],
      [2, 'u11', true],
      [3, 'u10', true],
    ]);
    expect(cps[0]!.removedBytes).toBe(Buffer.byteLength(turns[11]!));
  }, 15_000);
});

describe('whitespace-tolerant JSON prefiltering and fail-closed record validation', () => {
  it('recognizes standard JSON whitespace in scan and lastTurn resumability while keeping nested lookalikes fail-closed', () => {
    const dir = makeTempDir('botmux-json-ws-');
    const path = join(dir, 'spaced.jsonl');
    const lines = [
      '{"type": "assistant", "uuid": "a0", "message": {"role": "assistant", "content": [{"type": "text", "text": "hi"}]}}',
      '{"type": "user", "uuid": "u1", "message": {"role": "user", "content": "<user_message>first</user_message>"}}',
      '{"type": "system", "subtype": "compact_boundary", "uuid": "cb1"}',
      '{"type" : "user", "uuid": "u2", "message": {"role": "user", "content": "<user_message>second</user_message>"}}',
      JSON.stringify(apiError()),
      JSON.stringify(turnDuration),
    ];
    writeFileSync(path, `${lines.join('\n')}\n`);

    const cps = scanClaudeTranscriptCheckpoints(path, 10);
    expect(cps.map(cp => [cp.uuid, cp.resumable, cp.beforeCompaction])).toEqual([
      ['u2', true, false],
      ['u1', true, true],
    ]);
    expect(inspectLastClaudeTurn(path)).toMatchObject({
      outcome: 'error_only',
      uuid: 'u2',
      resumable: true,
    });

    // Nested lookalike with spaces must still NOT mark first turn as resumable.
    const nestedPath = join(dir, 'nested-spaced.jsonl');
    writeFileSync(nestedPath, [
      '{"type": "attachment", "attachment": {"type": "assistant", "text": "nested"}}',
      '{"type": "user", "uuid": "u1", "message": {"role": "user", "content": "<user_message>only</user_message>"}}',
    ].join('\n') + '\n');
    expect(scanClaudeTranscriptCheckpoints(nestedPath, 10).map(cp => [cp.uuid, cp.resumable]))
      .toEqual([['u1', false]]);
  });

  it('inspectLastClaudeTurn rejects array or typeless JSON objects fail-closed as other', () => {
    const history = [userTurn('prev', 'u0'), assistantReply('ok', 'a0'), turnDuration];
    for (const malformedBookkeeping of [
      ['unexpected'],
      [],
      {},
      { foo: 'bar' },
      { type: '' },
      { type: 42 },
    ]) {
      const path = writeTranscript([...history, userTurn('retry me', 'u1'), malformedBookkeeping, apiError(), turnDuration]);
      expect(inspectLastClaudeTurn(path).outcome).toBe('other');
    }
  });

  it('restoreRewoundTranscript rejects arrays, empty/typeless objects, and uuid-bearing metadata lines in the tail', () => {
    for (const badTailRecord of [
      ['unexpected'],
      [],
      {},
      { foo: 'bar' },
      { type: '' },
      { type: 123 },
      { type: 'cost-state', uuid: null },
      { type: 'cost-state', parentUuid: null },
    ]) {
      const path = writeTranscript([
        userTurn('prev', 'u0'),
        assistantReply('ok', 'a0'),
        userTurn('retry me', 'u1'),
        apiError(),
        turnDuration,
      ]);
      const { offset } = inspectLastClaudeTurn(path);
      const cut = pinnedCut(rewindClaudeTranscript(path, offset!, Date.UTC(2026, 10, 20, 6), { backup: 'removed' }), offset!);
      appendFileSync(path, `${JSON.stringify(badTailRecord)}\n`);
      const afterAppend = readFileSync(path);
      expect(restoreRewoundTranscript(path, cut)).toBe(false);
      expect(readFileSync(path).equals(afterAppend)).toBe(true);
    }
  });
});

describe('restoreRewoundTranscript boundary and concurrent write safety', () => {
  it('rejects non-positive, fractional, or NaN cut.offset fail-closed', () => {
    const path = writeTranscript([
      userTurn('prev', 'u0'),
      assistantReply('ok', 'a0'),
      userTurn('retry me', 'u1'),
      apiError(),
      turnDuration,
    ]);
    const { offset } = inspectLastClaudeTurn(path);
    const cut = pinnedCut(rewindClaudeTranscript(path, offset!, Date.UTC(2026, 10, 20, 7), { backup: 'removed' }), offset!);
    const afterCut = readFileSync(path);

    for (const badOffset of [Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY]) {
      expect(restoreRewoundTranscript(path, { ...cut, offset: badOffset })).toBe(false);
      expect(readFileSync(path).equals(afterCut)).toBe(true);
    }
  });

  it('rejects restore when the byte before cut.offset is no longer a newline', () => {
    const path = writeTranscript([
      userTurn('prev', 'u0'),
      assistantReply('ok', 'a0'),
      userTurn('retry me', 'u1'),
      apiError(),
      turnDuration,
    ]);
    const { offset } = inspectLastClaudeTurn(path);
    const cut = pinnedCut(rewindClaudeTranscript(path, offset!, Date.UTC(2026, 10, 20, 8), { backup: 'removed' }), offset!);

    // Corrupt the trailing '\n' at offset - 1 with a space of identical size.
    const fd = openSync(path, 'r+');
    try {
      writeSync(fd, Buffer.from(' '), 0, 1, offset! - 1);
    } finally {
      closeSync(fd);
    }
    const corrupted = readFileSync(path);
    expect(restoreRewoundTranscript(path, cut)).toBe(false);
    expect(readFileSync(path).equals(corrupted)).toBe(true);
  });

  it('rejects restore without overwriting when a short concurrent append arrives in beforeWrite', () => {
    const path = writeTranscript([
      userTurn('prev', 'u0'),
      assistantReply('ok', 'a0'),
      userTurn('retry me with enough bytes to exceed concurrent write', 'u1'),
      apiError(),
      turnDuration,
    ]);
    const { offset } = inspectLastClaudeTurn(path);
    const cut = pinnedCut(rewindClaudeTranscript(path, offset!, Date.UTC(2026, 10, 20, 9), { backup: 'removed' }), offset!);
    const concurrentShortLine = '{"k":"v"}\n';
    expect(concurrentShortLine.length).toBeLessThan(cut.removed.length);

    const restored = restoreRewoundTranscript(path, cut, {
      beforeWrite: () => {
        appendFileSync(path, concurrentShortLine);
      },
    });
    expect(restored).toBe(false);
    expect(readFileSync(path, 'utf8').endsWith(concurrentShortLine)).toBe(true);
    expect(readFileSync(path, 'utf8')).not.toContain('retry me with enough bytes');
  });

  it('rejects restore when pathname is swapped during beforeWrite', () => {
    const path = writeTranscript([
      userTurn('prev', 'u0'),
      assistantReply('ok', 'a0'),
      userTurn('retry me', 'u1'),
      apiError(),
      turnDuration,
    ]);
    const { offset } = inspectLastClaudeTurn(path);
    const cut = pinnedCut(rewindClaudeTranscript(path, offset!, Date.UTC(2026, 10, 20, 10), { backup: 'removed' }), offset!);
    const afterCut = readFileSync(path);
    const aside = `${path}.aside`;

    const restored = restoreRewoundTranscript(path, cut, {
      beforeWrite: () => {
        renameSync(path, aside);
        writeFileSync(path, afterCut);
      },
    });
    expect(restored).toBe(false);
    expect(readFileSync(aside).equals(afterCut)).toBe(true);
    expect(readFileSync(path).equals(afterCut)).toBe(true);
  });
});

describe('waitForTranscriptQuiet hardening', () => {
  const fakeSleep = (onTick?: (tick: number) => void) => {
    let ticks = 0;
    return async (_ms: number) => {
      ticks += 1;
      onTick?.(ticks);
    };
  };

  it('rejects non-positive or non-finite quietMs, timeoutMs, or pollMs with RangeError', async () => {
    const path = writeTranscript([userTurn('a', 'u1')]);
    for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(waitForTranscriptQuiet(path, { pollMs: bad, sleep: fakeSleep() })).rejects.toThrow(RangeError);
      await expect(waitForTranscriptQuiet(path, { quietMs: bad, sleep: fakeSleep() })).rejects.toThrow(RangeError);
      await expect(waitForTranscriptQuiet(path, { timeoutMs: bad, sleep: fakeSleep() })).rejects.toThrow(RangeError);
    }
  });

  it('refuses symlinks and directories instead of following them', async () => {
    const target = writeTranscript([userTurn('static', 'u1')]);
    const dir = dirname(target);
    const link = join(dir, 'link.jsonl');
    symlinkSync(target, link);

    await expect(waitForTranscriptQuiet(link, {
      quietMs: 100,
      pollMs: 50,
      timeoutMs: 300,
      sleep: fakeSleep(),
    })).rejects.toThrow(/non-regular/);

    await expect(waitForTranscriptQuiet(dir, {
      quietMs: 100,
      pollMs: 50,
      timeoutMs: 300,
      sleep: fakeSleep(),
    })).rejects.toThrow(/non-regular/);
  });

  it('does not treat same-size inode swaps or same-size in-place rewrites as quiet', async () => {
    const path = writeTranscript([userTurn('aaaa', 'u1')]);
    const initialSize = lstatSync(path).size;
    const baseContent = readFileSync(path, 'utf8');

    // Replace with a brand-new same-size file (different inode) on every poll.
    const swapQuiet = await waitForTranscriptQuiet(path, {
      quietMs: 200,
      pollMs: 100,
      timeoutMs: 600,
      sleep: fakeSleep(tick => {
        const tmp = `${path}.swap-${tick}`;
        writeFileSync(tmp, baseContent);
        expect(lstatSync(tmp).size).toBe(initialSize);
        renameSync(tmp, path);
      }),
    });
    expect(swapQuiet).toBe(false);

    // Same-size in-place overwrite with advancing mtime resets quiet timer.
    const path2 = writeTranscript([userTurn('bbbb', 'u1')]);
    const content2 = Buffer.from(readFileSync(path2));
    const baseEpochSec = Math.floor(Date.now() / 1000);
    const rewriteQuiet = await waitForTranscriptQuiet(path2, {
      quietMs: 200,
      pollMs: 100,
      timeoutMs: 600,
      sleep: fakeSleep(tick => {
        const fd = openSync(path2, 'r+');
        try {
          writeSync(fd, content2, 0, content2.length, 0);
        } finally {
          closeSync(fd);
        }
        utimesSync(path2, baseEpochSec + tick, baseEpochSec + tick);
      }),
    });
    expect(rewriteQuiet).toBe(false);
  });
});
