import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';

describe('codex history.jsonl matching and resume lookup', () => {
  let home: string;
  let historyPath: string;
  let prevCodexHome: string | undefined;
  let prevScale: string | undefined;

  beforeEach(() => {
    prevScale = process.env.BOTMUX_TIME_SCALE;
    process.env.BOTMUX_TIME_SCALE = '0.01';
    prevCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), 'bmx-codex-history-'));
    process.env.CODEX_HOME = home;
    historyPath = join(home, 'history.jsonl');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (prevScale === undefined) delete process.env.BOTMUX_TIME_SCALE;
    else process.env.BOTMUX_TIME_SCALE = prevScale;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  describe('writeInput history match tolerates Codex trimming', () => {
    const SID = '019dd80d-d922-7a11-8339-0208d8c5b4ee';
    const historyLine = (text: string) => `${JSON.stringify({ session_id: SID, text, ts: 0 })}\n`;
    const fakePty = (onSubmit?: (content: string) => void): PtyHandle => ({
      write() {},
      pasteText() {},
      submitBracketedPaste(content: string) { onSubmit?.(content); },
    } as unknown as PtyHandle);

    beforeEach(() => { writeFileSync(historyPath, ''); });

    it.each([
      ['trailing newline', 'col1\tcol2\ntrailing newline\n'],
      ['leading indent', '  indented start'],
      ['both ends with CRLF', '\r\n  first line\r\nsecond line  \r\n'],
    ])('confirms in-band when Codex records the %s message trimmed', async (_label, content) => {
      const adapter = createCodexAdapter();
      const result = await adapter.writeInput!(
        fakePty((sent) => appendFileSync(historyPath, historyLine(sent.replace(/\r\n?/g, '\n').trim()))),
        content,
      );
      expect(result).toMatchObject({ submitted: true, cliSessionId: SID });
    });

    it('confirms late trimmed recheck and rejects interior/different/empty mismatches', async () => {
      const adapter = createCodexAdapter();
      const late = await adapter.writeInput!(fakePty(), 'late answer\n') as any;
      expect(late.submitted).toBe(false);
      expect(late.recheck()).toBe(false);
      appendFileSync(historyPath, historyLine('late answer'));
      expect(late.recheck()).toMatchObject({ submitted: true, cliSessionId: SID });

      for (const [written, sent] of [
        ['trailing newline', 'col1\tcol2\ntrailing newline\n'],
        ['a b', 'a  b\n'],
        ['', ' \n '],
      ] as const) {
        const res = await adapter.writeInput!(fakePty(() => appendFileSync(historyPath, historyLine(written))), sent) as any;
        expect(res.submitted, sent).toBe(false);
        expect(res.recheck(), sent).toBe(false);
      }
    });
  });

  describe('codex resume: history.jsonl lookup by botmux session id', () => {
    const adapter = createCodexAdapter('codex');
    const entry = (sid: string | undefined, text: string) =>
      JSON.stringify(sid === undefined ? { text } : { session_id: sid, text });
    const resumeFor = (botmuxSid: string) => adapter.buildResumeCommand!({ sessionId: botmuxSid } as never);

    it('returns newest mapping, prefers persisted id, scans beyond 4 MiB, handles symlinks/escaping/malformed lines', () => {
      writeFileSync(historyPath, [
        entry('codex-old', 'a <session_id>bm-1</session_id>'),
        entry('codex-other', 'unrelated'),
        entry('codex-new', 'b <session_id>bm-1</session_id>'),
      ].join('\n') + '\n');
      expect(resumeFor('bm-1')).toBe('codex resume codex-new');
      expect(adapter.buildResumeCommand!({ sessionId: 'bm-1', cliSessionId: 'persisted' } as never)).toBe('codex resume persisted');

      const filler = entry('pad', 'x'.repeat(1000));
      const padding = Array.from({ length: 4600 }, () => filler).join('\n');
      writeFileSync(historyPath, `${entry('codex-ancient', '<session_id>bm-old</session_id>')}\n${padding}\n`);
      expect(resumeFor('bm-old')).toBe('codex resume codex-ancient');

      writeFileSync(historyPath, [
        entry('codex-mapped', '<session_id>bm-2</session_id>'),
        entry(undefined, 'orphan <session_id>bm-2</session_id>'),
      ].join('\n') + '\n');
      expect(resumeFor('bm-2')).toBe('codex resume codex-mapped');

      writeFileSync(historyPath, [
        entry('codex-real', '<session_id>bm-3</session_id>'),
        'not json but mentions bm-3',
        JSON.stringify({ session_id: 'codex-decoy', text: 'nothing', note: 'bm-3' }),
        '',
      ].join('\n'));
      expect(resumeFor('bm-3')).toBe('codex resume codex-real');

      const odd = 'bm"quote\\slash';
      writeFileSync(historyPath, `${entry('codex-odd', `x ${odd} y`)}`);
      expect(resumeFor(odd)).toBe('codex resume codex-odd');

      rmSync(historyPath);
      expect(resumeFor('bm-none')).toBeNull();
      writeFileSync(historyPath, '');
      expect(resumeFor('bm-none')).toBeNull();
      writeFileSync(historyPath, `${entry('c', 'other')}\n`);
      expect(resumeFor('bm-none')).toBeNull();

      rmSync(historyPath);
      const real = join(home, 'real-history.jsonl');
      writeFileSync(real, `${entry('codex-linked', '<session_id>bm-4</session_id>')}\n`);
      symlinkSync(real, historyPath);
      expect(resumeFor('bm-4')).toBe('codex resume codex-linked');
    });
  });
});
