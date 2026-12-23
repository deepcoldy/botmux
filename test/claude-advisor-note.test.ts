/**
 * The live-card Advisor note (src/services/claude-advisor-note.ts): what one
 * `/advisor` output means, and reading the latest result from a real Claude
 * Code transcript file. Lines follow the shape Claude Code writes for a local
 * command: a `<command-name>` user line, then its `<local-command-stdout>`.
 */
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_ADVISOR_LOOKBACK_BYTES,
  CLAUDE_ADVISOR_READ_BYTES,
  CLAUDE_ADVISOR_STEP_BYTES,
  classifyClaudeAdvisorOutput,
  readLatestClaudeAdvisorReceipt,
  resetClaudeAdvisorReceiptCache,
} from '../src/services/claude-advisor-note.js';

describe('classifyClaudeAdvisorOutput', () => {
  it('a bare "Advisor set to" is on, with or without the session-only suffix', () => {
    expect(classifyClaudeAdvisorOutput('Advisor set to Fable 5.2')).toEqual({ kind: 'on', name: 'Fable 5.2' });
    expect(classifyClaudeAdvisorOutput('Advisor set to Opus 5.5 (this session only)')).toEqual({ kind: 'on', name: 'Opus 5.5' });
    expect(classifyClaudeAdvisorOutput('Advisor set to Opus 5.5 for this session — your default stays Fable 5.2'))
      .toEqual({ kind: 'on', name: 'Opus 5.5' });
  });

  it('extra lines mean the CLI will not use it as set: its own words are shown', () => {
    const raw = 'Advisor set to Fable 5.2\nNote: the advisor only runs with a supported main model.';
    expect(classifyClaudeAdvisorOutput(raw))
      .toEqual({ kind: 'text', text: 'Advisor set to Fable 5.2 Note: the advisor only runs with a supported main model.' });
    expect(classifyClaudeAdvisorOutput('Advisor disabled\nNote: this conversation keeps its current advisor.'))
      .toEqual({ kind: 'text', text: 'Advisor disabled Note: this conversation keeps its current advisor.' });
  });

  it('disabled and the off status are off (no note)', () => {
    expect(classifyClaudeAdvisorOutput('Advisor disabled')).toBeNull();
    expect(classifyClaudeAdvisorOutput('Advisor: off\nUsage: /advisor [fable|opus|sonnet|off]')).toBeNull();
  });

  it('the status form reports the current advisor', () => {
    expect(classifyClaudeAdvisorOutput('Advisor: Opus 5.5\nUsage: /advisor [fable|opus|sonnet|off]'))
      .toEqual({ kind: 'on', name: 'Opus 5.5' });
    expect(classifyClaudeAdvisorOutput('Advisor: Opus 5.5')).toEqual({ kind: 'on', name: 'Opus 5.5' });
    expect(classifyClaudeAdvisorOutput('Advisor: Opus 5.5\nNote: not used with the current model'))
      .toEqual({ kind: 'text', text: 'Advisor: Opus 5.5 Note: not used with the current model' });
  });

  it('other advisor messages and stderr are shown as text; unrelated output is ignored', () => {
    expect(classifyClaudeAdvisorOutput('Advisor is not available for this account'))
      .toEqual({ kind: 'text', text: 'Advisor is not available for this account' });
    expect(classifyClaudeAdvisorOutput('Advisor set to Fable 5.2', 'stderr'))
      .toEqual({ kind: 'text', text: 'Advisor set to Fable 5.2' });
    expect(classifyClaudeAdvisorOutput('Unknown model: foo')).toBeUndefined();
    expect(classifyClaudeAdvisorOutput('  \n ')).toBeUndefined();
  });

  it('long CLI text is cut short on one line', () => {
    const raw = `Advisor ${'x'.repeat(1000)}`;
    const note = classifyClaudeAdvisorOutput(raw);
    expect(note).toMatchObject({ kind: 'text' });
    const text = (note as { text: string }).text;
    expect(text.length).toBeLessThan(raw.length);
    expect(text.endsWith('…')).toBe(true);
    expect(classifyClaudeAdvisorOutput('Advisor set to\r\nFable')).toEqual({ kind: 'text', text: 'Advisor set to Fable' });
  });
});

describe('readLatestClaudeAdvisorReceipt', () => {
  const SID = 'c0314083-9cf2-4d75-b7f0-4803be23cf40';
  let dir: string;
  let path: string;
  let seq = 0;

  beforeEach(() => {
    resetClaudeAdvisorReceiptCache();
    dir = mkdtempSync(join(tmpdir(), 'claude-advisor-note-'));
    path = join(dir, `${SID}.jsonl`);
    seq = 0;
  });
  afterEach(() => {
    resetClaudeAdvisorReceiptCache();
    rmSync(dir, { recursive: true, force: true });
  });

  function userLine(content: unknown, extra: Record<string, unknown> = {}): string {
    seq += 1;
    return `${JSON.stringify({
      parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content },
      uuid: `uuid-${seq}`, timestamp: new Date(Date.UTC(2026, 11, 3, 5, 45, seq)).toISOString(), sessionId: SID, ...extra,
    })}\n`;
  }
  const command = (name: string, args = '', extra: Record<string, unknown> = {}) => userLine(
    `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`,
    extra,
  );
  const stdout = (text: string, extra: Record<string, unknown> = {}) =>
    userLine(`<local-command-stdout>${text}</local-command-stdout>`, extra);
  const assistant = (text: string) => `${JSON.stringify({
    type: 'assistant', sessionId: SID, uuid: `a-${++seq}`, message: { role: 'assistant', content: [{ type: 'text', text }] },
  })}\n`;
  const read = () => readLatestClaudeAdvisorReceipt(path, SID);

  it('pairs an /advisor command with the output line that follows it', () => {
    writeFileSync(path, userLine('hello') + assistant('hi') + command('advisor', 'fable') + stdout('Advisor set to Fable 5.2'));
    expect(read()).toEqual({ note: { kind: 'on', name: 'Fable 5.2' }, key: 'uuid-4', atMs: Date.UTC(2026, 11, 3, 5, 45, 4) });
  });

  it('the picker (no args) records the same output and counts too', () => {
    writeFileSync(path, command('advisor') + stdout('Advisor set to Opus 5.5'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Opus 5.5' });
  });

  it('never takes another command\'s output, even one that mentions the advisor', () => {
    writeFileSync(path, command('advisor', 'fable') + command('model', 'opus') + stdout('Advisor set to Fable 5.2'));
    expect(read()).toBeUndefined();
    writeFileSync(path, command('status') + stdout('Advisor: Opus 5.5'));
    resetClaudeAdvisorReceiptCache();
    expect(read()).toBeUndefined();
  });

  it('a later result replaces an earlier one; off is a result with no note', () => {
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2'));
    const first = read();
    expect(first?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });

    appendFileSync(path, userLine('next question') + assistant('answer'));
    expect(read()).toEqual(first);

    appendFileSync(path, command('advisor', 'off') + stdout('Advisor disabled'));
    const off = read();
    expect(off?.note).toBeNull();
    expect(off?.key).not.toBe(first?.key);
  });

  it('output it does not track leaves the last result in place', () => {
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2'));
    const first = read();
    appendFileSync(path, command('advisor', 'nope') + stdout('Unknown model: nope'));
    expect(read()).toEqual(first);
  });

  it('a command and its output split across two reads still pair', () => {
    writeFileSync(path, command('advisor', 'sonnet'));
    expect(read()).toBeUndefined();
    appendFileSync(path, stdout('Advisor set to Sonnet 5.5'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Sonnet 5.5' });
  });

  it('an unfinished last line is read once it is complete', () => {
    const line = stdout('Advisor set to Fable 5.2');
    writeFileSync(path, command('advisor', 'fable') + line.slice(0, 20));
    expect(read()).toBeUndefined();
    appendFileSync(path, line.slice(20));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });
  });

  it('ignores lines from another conversation, sub-agents and non-string content', () => {
    writeFileSync(path, [
      command('advisor', 'fable', { sessionId: 'other' }), stdout('Advisor set to Fable 5.2', { sessionId: 'other' }),
      command('advisor', 'fable', { isSidechain: true }), stdout('Advisor set to Fable 5.2', { isSidechain: true }),
      command('advisor', 'fable'), userLine([{ type: 'tool_result', content: '<local-command-stdout>Advisor set to Fable 5.2</local-command-stdout>' }]),
    ].join(''));
    expect(read()).toBeUndefined();
  });

  it('reads local-command records when message.content is a content-block array', () => {
    const cmdLine = userLine([{ type: 'text', text: '<command-name>/advisor</command-name>\n            <command-message>advisor</command-message>' }]);
    const outLine = userLine([{ type: 'text', text: '<local-command-stdout>Advisor set to Fable 5.2</local-command-stdout>' }]);
    writeFileSync(path, cmdLine + outLine);
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });
  });

  it('a user message quoting the tags is not a command', () => {
    writeFileSync(path, command('advisor', 'fable')
      + userLine('what does <command-name>/advisor</command-name> do?')
      + stdout('Advisor set to Fable 5.2'));
    expect(read()).toBeUndefined();
  });

  it('a truncated or replaced file is read again from the start', () => {
    writeFileSync(path, userLine('an earlier exchange, dropped when the file is cut back') + command('advisor', 'fable')
      + stdout('Advisor set to Fable 5.2'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });

    truncateSync(path, 0);
    appendFileSync(path, command('advisor', 'opus') + stdout('Advisor set to Opus 5.5'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Opus 5.5' });

    // A new file at the same path, longer than what was read, without a result.
    const replacement = join(dir, 'replacement.jsonl');
    writeFileSync(replacement, userLine(`fresh start ${'x'.repeat(4096)}`));
    renameSync(replacement, path);
    expect(read()).toBeUndefined();
  });

  it('only the output right after /advisor is its result', () => {
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2') + stdout('Advisor disabled'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });
  });

  it('a message quoting an output tag is not the output', () => {
    writeFileSync(path, command('advisor', 'fable') + userLine('it said <local-command-stdout>Advisor disabled</local-command-stdout>'));
    expect(read()).toBeUndefined();
  });

  it('a missing file has no result', () => {
    expect(read()).toBeUndefined();
  });

  it('a reader more than one step behind still answers with the newest result', () => {
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });
    appendFileSync(path, userLine('x'.repeat(CLAUDE_ADVISOR_STEP_BYTES)) + command('advisor', 'off') + stdout('Advisor disabled'));
    expect(read()?.note).toBeNull();
  });

  it('a fresh read (as after a daemon restart) finds the result far back, past long lines', () => {
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2'));
    for (let i = 0; i < 20; i++) {
      appendFileSync(path, userLine('x'.repeat(i % 3 === 0 ? 1_500_000 : 300_000)) + assistant('about command-name and <command-name>'));
    }
    resetClaudeAdvisorReceiptCache();
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });
  });

  it('a command and its output cut by a read boundary are read whole, wherever the cut falls', () => {
    /** One line of exactly `bytes` bytes. */
    const filler = (bytes: number) => {
      const overhead = Buffer.byteLength(userLine(''));
      seq -= 1;
      return userLine('x'.repeat(bytes - overhead));
    };
    const pairOf = () => {
      seq = 0;
      const cmd = command('advisor', 'fable');
      return { cmd, pair: cmd + stdout('Advisor set to Fable 5.2') };
    };
    const { cmd, pair } = pairOf();
    const cmdBytes = Buffer.byteLength(cmd);
    const pairBytes = Buffer.byteLength(pair);
    const cuts = [0, 1, cmdBytes - 1, cmdBytes, cmdBytes + 1, pairBytes - 1, pairBytes];
    for (let cut = 2; cut < pairBytes; cut += 37) cuts.push(cut);
    // The boundary one and two read sizes back from the end falls `cut` bytes into the file.
    for (const reads of [1, 2]) {
      for (const cut of cuts) {
        resetClaudeAdvisorReceiptCache();
        writeFileSync(path, pairOf().pair + filler(reads * CLAUDE_ADVISOR_READ_BYTES - pairBytes + cut));
        expect(read()?.note, `${reads} read(s) back, cut at ${cut}`).toEqual({ kind: 'on', name: 'Fable 5.2' });
      }
    }
  });

  it('a fresh read looks back no further than the lookback; later results are still read', () => {
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2'));
    const block = userLine('x'.repeat(256 * 1024));
    for (let written = 0; written <= CLAUDE_ADVISOR_LOOKBACK_BYTES; written += block.length) appendFileSync(path, block);
    resetClaudeAdvisorReceiptCache();
    expect(read()).toBeUndefined();
    appendFileSync(path, command('advisor', 'opus') + stdout('Advisor set to Opus 5.5'));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Opus 5.5' });
  });

  it('an unfinished last line longer than one read is left behind, and what follows it is read', () => {
    const long = userLine('y'.repeat(2 * 1024 * 1024));
    writeFileSync(path, command('advisor', 'fable') + stdout('Advisor set to Fable 5.2') + long.slice(0, -10));
    expect(read()?.note).toEqual({ kind: 'on', name: 'Fable 5.2' });
    appendFileSync(path, long.slice(-10) + command('advisor', 'off') + stdout('Advisor disabled'));
    expect(read()?.note).toBeNull();
  });

  it('fresh reads and reads as the file grows both follow the pairing rules, across read-size edges', () => {
    let state = 7;
    const rand = () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
    const OUTPUTS = [
      'Advisor set to Fable 5.2', 'Advisor set to Opus 5.5 (this session only)', 'Advisor disabled',
      'Advisor: off\nUsage: /advisor [fable|opus|sonnet|off]', 'Unknown model: nope',
      'Advisor set to Fable 5.2\nNote: the advisor only runs with a supported main model.',
    ];
    for (let round = 0; round < 6; round++) {
      resetClaudeAdvisorReceiptCache();
      writeFileSync(path, '');
      let pending = false;
      let expected: ReturnType<typeof read>;
      for (let i = 0; i < 50; i++) {
        const r = rand();
        if (r < 0.15) {
          appendFileSync(path, command('advisor', 'fable'));
          pending = true;
        } else if (r < 0.22) {
          appendFileSync(path, rand() < 0.5 ? command('model', 'opus') : userLine('what does <command-name>/advisor</command-name> do?'));
          pending = false;
        } else if (r < 0.4) {
          const text = OUTPUTS[Math.floor(rand() * OUTPUTS.length)]!;
          appendFileSync(path, stdout(text));
          if (pending) {
            pending = false;
            const note = classifyClaudeAdvisorOutput(text);
            if (note !== undefined) expected = { note, key: `uuid-${seq}`, atMs: Date.UTC(2026, 11, 3, 5, 45, seq) };
          }
        } else if (r < 0.45) {
          appendFileSync(path, command('advisor', 'fable', { sessionId: 'other' }) + stdout('Advisor disabled', { isSidechain: true }));
        } else {
          // Lines of every length, some longer than one read, some holding the search word.
          const size = Math.floor(rand() ** 3 * 1_600_000);
          appendFileSync(path, r < 0.5 ? assistant(`command-name ${'z'.repeat(size)}`) : userLine('x'.repeat(size)));
        }
        // Now and then the next read starts afresh from the end.
        if (rand() < 0.2) resetClaudeAdvisorReceiptCache();
        expect(read()).toEqual(expected);
      }
    }
  });
});
