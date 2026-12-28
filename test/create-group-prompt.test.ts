import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CREATE_GROUP_KICKOFF_MAX_BYTES,
  readCreateGroupKickoffPrompt,
} from '../src/cli/create-group-prompt.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'create-group-prompt-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('readCreateGroupKickoffPrompt', () => {
  it('reads a UTF-8 task file and preserves its internal newlines', () => {
    const path = join(dir, 'task.md');
    writeFileSync(path, '\n# 任务\n\n第一行\n第二行 ✅\n');
    expect(readCreateGroupKickoffPrompt({ promptFile: path })).toEqual({
      ok: true,
      prompt: '# 任务\n\n第一行\n第二行 ✅',
    });
  });

  it('reads UTF-8 bytes from fd 0 for --kickoff-prompt-file -', () => {
    const calls: Array<string | number> = [];
    const result = readCreateGroupKickoffPrompt({ promptFile: '-' }, {
      stdinIsTTY: () => false,
      readFile: path => { calls.push(path); return Buffer.from('来自 stdin\n第二行', 'utf8'); },
    });
    expect(result).toEqual({ ok: true, prompt: '来自 stdin\n第二行' });
    expect(calls).toEqual([0]);
  });

  it('does not wait for terminal EOF when stdin is a TTY', () => {
    let reads = 0;
    const result = readCreateGroupKickoffPrompt({ promptFile: '-' }, {
      stdinIsTTY: () => true,
      readFile: () => { reads++; return Buffer.alloc(0); },
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('管道或重定向') });
    expect(reads).toBe(0);
  });

  it('rejects empty and whitespace-only file/stdin content', () => {
    for (const [index, text] of ['', ' \n\t'].entries()) {
      const path = join(dir, `empty-${index}.md`);
      writeFileSync(path, text);
      expect(readCreateGroupKickoffPrompt({ promptFile: path }))
        .toMatchObject({ ok: false, error: expect.stringContaining('为空或只含空白') });
    }
    expect(readCreateGroupKickoffPrompt({ promptFile: '-' }, {
      stdinIsTTY: () => false, readFile: () => Buffer.from('\n'),
    })).toMatchObject({ ok: false, error: expect.stringContaining('为空或只含空白') });
  });

  it('fails before creation for oversized files and measures UTF-8 bytes', () => {
    const path = join(dir, 'large.md');
    writeFileSync(path, '界'.repeat(Math.floor(CREATE_GROUP_KICKOFF_MAX_BYTES / 3) + 1));
    const result = readCreateGroupKickoffPrompt({ promptFile: path });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(String(CREATE_GROUP_KICKOFF_MAX_BYTES)),
    });
  });

  it('rejects malformed UTF-8 and read failures with the source path', () => {
    const invalid = join(dir, 'invalid.md');
    writeFileSync(invalid, Buffer.from([0xc3, 0x28]));
    expect(readCreateGroupKickoffPrompt({ promptFile: invalid }))
      .toMatchObject({ ok: false, error: expect.stringContaining('UTF-8') });
    const missing = join(dir, 'missing.md');
    expect(readCreateGroupKickoffPrompt({ promptFile: missing }))
      .toMatchObject({ ok: false, error: expect.stringContaining(missing) });
  });

  it('keeps no-kickoff and inline prompt behavior', () => {
    expect(readCreateGroupKickoffPrompt({})).toEqual({ ok: true });
    expect(readCreateGroupKickoffPrompt({ prompt: '  inline task\n' }))
      .toEqual({ ok: true, prompt: 'inline task' });
    expect(readCreateGroupKickoffPrompt({ prompt: '   ' }).ok).toBe(false);
  });
});
