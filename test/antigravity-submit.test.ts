import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { delay } from '../src/utils/timing.js';

// HISTORY_PATH is computed at module import from os.homedir() (which honors
// $HOME on POSIX), so redirect HOME to a temp dir BEFORE importing the
// adapter. BOTMUX_TIME_SCALE collapses the real-time submit waits (300ms
// settle + 3.2s poll budget) to a few ms without changing which branch the
// code takes — the same trick write-input.test.ts uses for the other
// history-verified adapters.
const SCALE = 0.05;
const home = mkdtempSync(join(tmpdir(), 'agy-home-'));
const previousHome = process.env.HOME;
const previousScale = process.env.BOTMUX_TIME_SCALE;
process.env.HOME = home;
process.env.BOTMUX_TIME_SCALE = String(SCALE);

const {
  ANTIGRAVITY_UNCONFIRMED_SUBMIT_GRACE_MS,
  createAntigravityAdapter,
  isAntigravityProactiveFeedbackScreen,
  isAntigravityWorkingScreen,
} = await import(
  '../src/adapters/cli/antigravity.js'
);

const HISTORY_PATH = join(home, '.gemini', 'antigravity-cli', 'history.jsonl');

/** agy is Go and writes history.jsonl with encoding/json's default
 *  SetEscapeHTML(true), so `<` / `>` / `&` land as `<` / `>` /
 *  `&` on disk. The adapter's marker matches that encoding, so the
 *  fake appender must emit it too. */
function encodeDisplay(content: string): string {
  return JSON.stringify(content)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function appendHistory(content: string): void {
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  appendFileSync(
    HISTORY_PATH,
    `{"display":${encodeDisplay(content)},"timestamp":${Date.now()},"workspace":"/x"}\n`,
  );
}

function resetHistory(): void {
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(HISTORY_PATH, '');
}

interface FakePty {
  pty: PtyHandle;
  specialKeys: string[][];
  texts: string[];
  enterCount: () => number;
}

function makePty(opts: { enterThrows?: boolean; onEnter?: () => void } = {}): FakePty {
  const specialKeys: string[][] = [];
  const texts: string[] = [];
  const pty = {
    write: () => true,
    sendText: (t: string) => {
      texts.push(t);
      return true;
    },
    sendSpecialKeys: (...keys: string[]) => {
      if (opts.enterThrows && keys[0] === 'Enter') {
        throw new Error('tmux session gone');
      }
      specialKeys.push(keys);
      // agy appends history in response to Enter, after writeInput's baseByte
      // snapshot. Drive the fake the same way — a wall-clock setTimeout from
      // test start races the scaled poll budget (bun-test: the 80ms "slow"
      // timer slipped past ~160ms and writeInput returned submitted:false).
      if (keys[0] === 'Enter') opts.onEnter?.();
      return true;
    },
  } as unknown as PtyHandle;
  return {
    pty,
    specialKeys,
    texts,
    enterCount: () => specialKeys.filter((k) => k[0] === 'Enter').length,
  };
}

describe('antigravity writeInput — single-Enter submit', () => {
  const adapter = createAntigravityAdapter('/usr/local/bin/agy');

  beforeAll(() => {
    resetHistory();
  });

  afterAll(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE;
    else process.env.BOTMUX_TIME_SCALE = previousScale;
    rmSync(home, { recursive: true, force: true });
  });

  it('slow history append (past the old 800ms retry window) still confirms with exactly one Enter', async () => {
    resetHistory();
    const content = '<user_message>\n慢写入验证\n</user_message>';
    // After Enter, wait past the old per-attempt retry on the adapter's own
    // clock (`delay(800)`), then append. That is still well inside the
    // 32×delay(100) in-band budget, so a revert to "retry Enter every 800ms"
    // would double-submit while this path still confirms with one Enter.
    const fake = makePty({
      onEnter: () => { void delay(800).then(() => appendHistory(content)); },
    });
    const result = await adapter.writeInput(fake.pty, content);
    expect(result).toBeUndefined();
    expect(fake.enterCount()).toBe(1);
  });

  it('never appends within budget → submitted:false + recheck, still exactly one Enter', async () => {
    resetHistory();
    const fake = makePty();
    const content = '<user_message>\n永不确认\n</user_message>';
    const result = await adapter.writeInput(fake.pty, content);
    expect(result).toBeDefined();
    expect(result?.submitted).toBe(false);
    expect(typeof result?.recheck).toBe('function');
    expect(fake.enterCount()).toBe(1);
    // The deferred recheck closure resolves once agy finally appends.
    expect(result!.recheck!()).toBe(false);
    appendHistory(content);
    expect(result!.recheck!()).toBe(true);
  });

  it('fast history append confirms with exactly one Enter', async () => {
    resetHistory();
    const content = '<user_message>\n快速确认\n</user_message>';
    const fake = makePty({ onEnter: () => appendHistory(content) });
    const result = await adapter.writeInput(fake.pty, content);
    expect(result).toBeUndefined();
    expect(fake.enterCount()).toBe(1);
  });

  it('multi-line content uses M-Enter between lines and exactly one trailing Enter', async () => {
    resetHistory();
    const content = 'line1\nline2';
    const fake = makePty({ onEnter: () => appendHistory(content) });
    const result = await adapter.writeInput(fake.pty, content);
    expect(result).toBeUndefined();
    expect(fake.specialKeys).toContainEqual(['M-Enter']);
    expect(fake.enterCount()).toBe(1);
  });

  it('Enter send failure bails with submitted:false and no recheck', async () => {
    resetHistory();
    const fake = makePty({ enterThrows: true });
    // Own instance: a failed Enter leaves the typed text in the composer, and
    // the adapter then holds further writes until it sees the composer empty.
    const result = await createAntigravityAdapter('/usr/local/bin/agy').writeInput(fake.pty, 'anything');
    expect(result).toEqual({ submitted: false });
  });

  it('marker present only before the baseByte snapshot does not count as submitted', async () => {
    // A line written before writeInput snapshots baseByte must not satisfy
    // the delta scan — otherwise a stale history line would mask a dropped
    // submit.
    resetHistory();
    const content = '<user_message>\n旧行不算\n</user_message>';
    appendHistory(content);
    const fake = makePty();
    const result = await adapter.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    expect(typeof result?.recheck).toBe('function');
    expect(fake.enterCount()).toBe(1);
  });

  /** Build through the actual launch contract so capability is tied to this adapter instance. */
  function adapterForVersion(cliVersion?: string) {
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'agy-paste-test', resume: false, reattach: false, cliVersion });
    return selected;
  }

  it('submits long modern input as one framed PTY write with one trailing Enter', async () => {
    resetHistory();
    const selected = adapterForVersion('1.5.4');
    const content = '<user_message>\n中文🙂 input\n\n' + 'padding\n'.repeat(1000) + '</user_message>';
    const writes: string[] = [];
    const fake = makePty();
    fake.pty.write = data => { writes.push(data); appendHistory(content); return true; };
    await selected.writeInput(fake.pty, content);
    expect(writes).toEqual(['\x1b[200~' + content + '\x1b[201~\r']);
    expect(fake.texts).toEqual([]);
    expect(fake.specialKeys).toEqual([]);
  });

  it('uses an atomic backend paste+submit capability without sending another Enter', async () => {
    resetHistory();
    const content = 'atomic\n中文\n';
    const calls: string[] = [];
    const fake = makePty();
    fake.pty.submitBracketedPaste = text => { calls.push(text); appendHistory(text); return true; };
    fake.pty.write = () => { throw new Error('unexpected raw write'); };
    await adapterForVersion('1.5.4').writeInput(fake.pty, content);
    expect(calls).toEqual([content]);
    expect(fake.specialKeys).toEqual([]);
    expect(fake.texts).toEqual([]);
  });

  for (const version of [undefined, 'unknown', '1.5.3', '1.5.4-beta.1']) {
    it(`retains the legacy soft-newline path for version ${version}`, async () => {
      resetHistory();
      const content = 'legacy\n中文';
      const fake = makePty({ onEnter: () => appendHistory(content) });
      let atomicCalls = 0;
      fake.pty.submitBracketedPaste = () => { atomicCalls++; return true; };
      await adapterForVersion(version).writeInput(fake.pty, content);
      expect(fake.texts).toEqual(['legacy', '中文']);
      expect(fake.specialKeys).toEqual([['M-Enter'], ['Enter']]);
      expect(atomicCalls).toBe(0);
    });
  }

  for (const failure of ['false', 'throw'] as const) {
    it(`does not replay or switch input methods after an ambiguous modern write: ${failure}`, async () => {
      resetHistory();
      const content = 'ambiguous\nmessage';
      const fake = makePty();
      let calls = 0;
      fake.pty.submitBracketedPaste = () => {
        calls++;
        if (failure === 'throw') throw new Error('acknowledgement lost');
        return false;
      };
      const result = await adapterForVersion('1.5.4').writeInput(fake.pty, content);
      expect(result?.submitted).toBe(false);
      expect(calls).toBe(1);
      expect(fake.texts).toEqual([]);
      expect(fake.specialKeys).toEqual([]);
      appendHistory(content);
      expect(result?.recheck?.()).toEqual({ submitted: true, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
    });
  }

  it('accepts a late receipt after a modern write returned false, without retrying', async () => {
    resetHistory();
    const content = 'late paste receipt';
    let calls = 0;
    const fake = makePty();
    fake.pty.submitBracketedPaste = () => { calls++; void delay(800).then(() => appendHistory(content)); return false; };
    expect(await adapterForVersion('1.5.4').writeInput(fake.pty, content)).toEqual({ submitted: true, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
    expect(calls).toBe(1);
    expect(fake.specialKeys).toEqual([]);
  });

  it('normalizes pasted CRLF and refuses ESC before any terminal write', async () => {
    resetHistory();
    const selected = adapterForVersion('1.5.4');
    const writes: string[] = [];
    const fake = makePty();
    fake.pty.submitBracketedPaste = text => { writes.push(text); appendHistory(text); return true; };
    await selected.writeInput(fake.pty, 'one\r\ntwo\rthree');
    expect(writes).toEqual(['one\ntwo\nthree']);
    const blocked = await selected.writeInput(fake.pty, 'payload\x1b[201~\r/clear');
    expect(blocked?.submitted).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it('does not falsely confirm when a sibling session appends a prompt sharing the same 40-char reminder prefix', async () => {
    resetHistory();
    const sharedPrefix = '<botmux_reminder>需要回复的请求，结束前必须用 botmux send 发结论。</botmux_reminder>\n\n';
    const promptA = `${sharedPrefix}<message_location message_id="om_A" placement="chat" />\n\n<user_message>\nA\n</user_message>`;
    const promptB = `${sharedPrefix}<message_location message_id="om_B" placement="chat" />\n\n<user_message>\nB\n</user_message>`;
    const selected = adapterForVersion('1.5.4');
    // 1.5.4 submits through one bracketed-paste `pty.write(frame + '\r')` (not
    // sendSpecialKeys('Enter')), so the sibling's history line must be appended
    // from the write edge — wiring onEnter alone never fires on this path and
    // would leave the delta empty, making the assertion vacuous. Session A's own
    // Enter is dropped: only sibling B's line (same leading boilerplate,
    // different full content) lands in the shared history.jsonl delta.
    const fake = makePty();
    fake.pty.write = (data: string) => {
      expect(data).toContain('\x1b[200~');
      appendHistory(promptB);
      return true;
    };
    const res = await selected.writeInput(fake.pty, promptA);
    expect(res?.submitted).toBe(false);
    // Positive control for the full-content guard: B's prefix-sharing line must
    // not satisfy the recheck, while A's own exact line landing later does.
    expect(res?.recheck?.()).toBe(false);
    appendHistory(promptA);
    expect(res?.recheck?.()).toBeTruthy();
  });

  it('matches Go-escaped U+2028/U+2029 beyond the legacy 40-character prefix window', async () => {
    resetHistory();
    const prefix = 'x'.repeat(60);
    const content = `${prefix}before middle after`;
    // Explicit bytes produced by Go encoding/json, not the JS encoder above:
    // Go escapes these two codepoints even though JSON.stringify leaves them
    // literal. Keeping them after 60 ASCII chars proves the old 40-char prefix
    // matched while a full-content needle without these escapes does not.
    const goDisplay = `"${prefix}before\\u2028middle\\u2029after"`;
    const fake = makePty();
    fake.pty.write = () => {
      appendFileSync(HISTORY_PATH, `{"display":${goDisplay},"timestamp":1,"workspace":"/x"}\n`);
      return true;
    };
    const result = await adapterForVersion('1.5.4').writeInput(fake.pty, content);
    expect(result?.submitted ?? true).toBe(true);
  });

  it('keeps version selection local to each launch and resets it on unknown launches', async () => {
    resetHistory();
    const content = 'one\ntwo';
    const selected = adapterForVersion('1.5.4');
    selected.buildArgs({ sessionId: 'agy-new-generation', resume: true, cliVersion: 'unknown' });
    const fake = makePty({ onEnter: () => appendHistory(content) });
    await selected.writeInput(fake.pty, content);
    expect(fake.specialKeys).toEqual([['M-Enter'], ['Enter']]);
  });

  it('does not apply an upgraded installation version to a surviving older pane', async () => {
    resetHistory();
    const selected = adapterForVersion('1.5.4');
    selected.buildArgs({ sessionId: 'agy-existing-pane', resume: true, reattach: true, cliVersion: '1.5.4' });
    const content = 'surviving\nolder CLI';
    const fake = makePty({ onEnter: () => appendHistory(content) });
    await selected.writeInput(fake.pty, content);
    expect(fake.specialKeys).toEqual([['M-Enter'], ['Enter']]);
  });

  it('holds post-submit startup grace against premature +1s idle until transcript grows, screen interrupts, or grace expires', async () => {
    resetHistory();
    const convId = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(transcriptPath, '{"type":"USER_INPUT","status":"DONE"}\n{"type":"PLANNER_RESPONSE","status":"DONE","content":"ready"}\n');

    const selected = adapterForVersion('1.5.4');
    const content = 'run long deployment task';
    const fake = makePty();
    fake.pty.submitBracketedPaste = text => {
      mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
      appendFileSync(
        HISTORY_PATH,
        `{"display":${encodeDisplay(text)},"timestamp":${Date.now()},"workspace":"/x","conversationId":"${convId}"}\n`,
      );
      return true;
    };
    await selected.writeInput(fake.pty, content);

    const idleComposerScreen = [
      '────────────────────────',
      '>',
      '────────────────────────',
      '? for shortcuts                                          accept-edits · Gemini 3.8 Flash · high',
    ].join('\n');

    // Immediately after submit (simulating the worker's +1.0s post-submit probe before agy flushes
    // USER_INPUT to transcript_full.jsonl or before cliSessionId is bound), session must stay busy.
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleComposerScreen })).toBe(true);

    // Once transcript_full.jsonl grows with a completed turn and the composer is idle, grace clears immediately.
    appendFileSync(transcriptPath, '{"type":"USER_INPUT","status":"DONE"}\n{"type":"PLANNER_RESPONSE","status":"DONE","content":"done"}\n');
    expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleComposerScreen })).toBe(false);

    // Re-submit and verify an explicit native error / interrupted screen releases grace immediately.
    await selected.writeInput(fake.pty, 'second submit hitting immediate error');
    const errorScreen = '⚠ Request failed. Please try again.\nError ID: err-grace\n────────────────────────\n>\n────────────────────────\n';
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => errorScreen })).toBe(false);

    // Re-submit and verify grace expires cleanly after scaled 10s (10_000 * 0.05 = 500ms).
    await selected.writeInput(fake.pty, 'third submit timing out grace');
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 560));
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(false);
  });

  describe('post-submit busy grace baselines', () => {
    const idleScreen = [
      '● previous reply',
      '────────────────────────',
      '>',
      '────────────────────────',
      '? for shortcuts                                          accept-edits · Gemini 3.8 Flash · high',
    ].join('\n');
    const finishedTurn = '{"type":"USER_INPUT","status":"DONE"}\n{"type":"PLANNER_RESPONSE","status":"DONE","content":"done"}\n';

    function transcriptOf(convId: string): string {
      const dir = join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      return join(dir, 'transcript_full.jsonl');
    }

    function nativeLogOf(sessionId: string): string {
      return join(home, '.gemini', 'antigravity-cli', 'botmux', `${encodeURIComponent(sessionId)}.log`);
    }

    /** Fresh launch: agy is writing its --log-file but has streamed no conversation yet. */
    function freshLaunch(sessionId: string, convId: string, initialLog: 'started' | 'empty' | 'missing' = 'started') {
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({ sessionId, resume: false, reattach: false, cliVersion: '1.5.4' });
      const log = nativeLogOf(sessionId);
      if (initialLog !== 'missing') writeFileSync(log, initialLog === 'empty' ? '' : 'agy starting\n');
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => {
        appendHistory(text);
        appendFileSync(log, `Streaming conversation ${convId}\n`);
        return true;
      };
      return { selected, fake };
    }

    it('releases a fresh conversation whose first turn already finished before the first probe', async () => {
      resetHistory();
      const convId = 'aaaaaaaa-0000-4000-8000-000000000001';
      const { selected, fake } = freshLaunch('agy-grace-fresh-finished', convId);
      expect(await selected.writeInput(fake.pty, 'quick question')).toEqual({ submitted: true, cliSessionId: convId, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });

      // Before agy creates the transcript, the grace still holds the turn busy.
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(true);
      // agy creates the transcript and finishes the whole turn before the worker probes again.
      writeFileSync(transcriptOf(convId), finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(false);
    });

    it.each(['missing', 'empty'] as const)('releases the completed first turn when the native log was %s before submit', async initialLog => {
      resetHistory();
      const cid = initialLog === 'missing' ? 'aaaaaaaa-0000-4000-8000-000000000021' : 'aaaaaaaa-0000-4000-8000-000000000022';
      const { selected, fake } = freshLaunch(`lagged-${initialLog}`, cid, initialLog);
      const busy = () => selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleScreen });
      await selected.writeInput(fake.pty, 'finish first turn');
      expect(busy()).toBe(true);
      writeFileSync(transcriptOf(cid), finishedTurn);
      expect(busy()).toBe(false);

      // Previous-turn USER_INPUT and final still occupy the same file.
      await selected.writeInput(fake.pty, 'unconsumed follow-up');
      expect(busy()).toBe(true);
    });

    it('waits for the process to identify its conversation when transcript data arrives before its native log', async () => {
      resetHistory();
      const own = 'aaaaaaaa-0000-4000-8000-000000000023';
      const other = 'aaaaaaaa-0000-4000-8000-000000000024';
      const sessionId = 'lagged-native-binding';
      const { selected, fake } = freshLaunch(sessionId, own, 'missing');
      fake.pty.submitBracketedPaste = text => { appendHistory(text); return true; };
      await selected.writeInput(fake.pty, 'cold');
      writeFileSync(transcriptOf(own), finishedTurn);
      const check = (cliSessionId: string) => selected.isSessionBusy!({ cliSessionId, getCurrentScreen: () => idleScreen });
      expect(check(own)).toBe(true);
      writeFileSync(transcriptOf(other), finishedTurn);
      appendFileSync(nativeLogOf(sessionId), `Streaming conversation ${own}\n`);
      expect(check(other)).toBe(true);
      expect(check(own)).toBe(false);
    });

    it.each(['repeated', 'different', 'deferred recheck'] as const)('keeps the second cold submission busy before either gets native evidence: %s', async mode => {
      resetHistory();
      const ids = { repeated: '031', different: '032', 'deferred recheck': '033' };
      const cid = 'aaaaaaaa-0000-4000-8000-000000000' + ids[mode];
      const sessionId = `lagged-twice-${ids[mode]}`;
      const { selected, fake } = freshLaunch(sessionId, cid, 'missing');
      fake.pty.submitBracketedPaste = text => {
        if (mode !== 'deferred recheck' || text !== 'first') appendHistory(text);
        return true;
      };
      const first = await selected.writeInput(fake.pty, 'first');
      const second = await selected.writeInput(fake.pty, mode === 'repeated' ? 'first' : 'second');
      expect(second).toMatchObject({ submitted: true });
      if (mode === 'deferred recheck') {
        expect(first).toMatchObject({ submitted: false });
        appendHistory('first');
        expect((first as { recheck: () => unknown }).recheck()).toBeTruthy();
      }
      appendFileSync(nativeLogOf(sessionId), `Streaming conversation ${cid}\n`);
      writeFileSync(transcriptOf(cid), finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleScreen })).toBe(true);
    });

    it('keeps grace when the first native log reports two different conversations together', async () => {
      resetHistory();
      const first = 'aaaaaaaa-0000-4000-8000-000000000027';
      const next = 'aaaaaaaa-0000-4000-8000-000000000028';
      const sessionId = 'lagged-switched';
      const { selected, fake } = freshLaunch(sessionId, first, 'empty');
      fake.pty.submitBracketedPaste = text => {
        appendHistory(text);
        appendFileSync(nativeLogOf(sessionId), `Streaming conversation ${first}\nStreaming conversation ${next}\n`);
        return true;
      };
      await selected.writeInput(fake.pty, 'still queued in the original conversation');
      writeFileSync(transcriptOf(next), finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: next, getCurrentScreen: () => idleScreen })).toBe(true);
    });

    it('does not borrow cold-start evidence for a reattached pane', async () => {
      resetHistory();
      const cid = 'aaaaaaaa-0000-4000-8000-000000000029';
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({ sessionId: 'lagged-reattach', resume: false, reattach: true });
      const fake = makePty({ onEnter: () => {
        appendHistory('queued');
        appendFileSync(nativeLogOf('lagged-reattach'), `Streaming conversation ${cid}\n`);
      } });
      await selected.writeInput(fake.pty, 'queued');
      writeFileSync(transcriptOf(cid), finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleScreen })).toBe(true);
    });

    it('covers a preexisting conversation and keeps active work busy when the native log started late', async () => {
      resetHistory();
      const old = 'aaaaaaaa-0000-4000-8000-000000000025';
      writeFileSync(transcriptOf(old), finishedTurn);
      const first = freshLaunch('lagged-old', old, 'empty');
      await first.selected.writeInput(first.fake.pty, 'queued');
      expect(first.selected.isSessionBusy!({ cliSessionId: old, getCurrentScreen: () => idleScreen })).toBe(true);

      const own = 'aaaaaaaa-0000-4000-8000-000000000026';
      const second = freshLaunch('lagged-active', own, 'missing');
      await second.selected.writeInput(second.fake.pty, 'run a tool');
      const transcript = transcriptOf(own);
      writeFileSync(transcript, '{"type":"USER_INPUT","status":"DONE"}\n{"type":"RUN_COMMAND","status":"RUNNING"}\n');
      expect(second.selected.isSessionBusy!({ cliSessionId: own, getCurrentScreen: () => idleScreen })).toBe(true);
      appendFileSync(transcript, '{"type":"PLANNER_RESPONSE","status":"DONE","content":"finished"}\n');
      expect(second.selected.isSessionBusy!({ cliSessionId: own, getCurrentScreen: () => idleScreen })).toBe(false);
    });

    it('releases the finished first turn through pending promotion when history and the native stream both arrive late', async () => {
      resetHistory();
      const cid = 'aaaaaaaa-0000-4000-8000-000000000030';
      const sessionId = 'lagged-pending-promote';
      const { selected, fake } = freshLaunch(sessionId, cid, 'missing');
      // Neither history.jsonl nor the native stream is written during the
      // paste: the in-band confirmation budget expires and the write arms
      // the pending-unconfirmed grace instead of the fast confirmed path.
      fake.pty.submitBracketedPaste = () => true;
      const result = await selected.writeInput(fake.pty, 'cold late everything');
      expect(result?.submitted).toBe(false);
      expect(typeof result?.recheck).toBe('function');

      const busy = () => selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleScreen });
      // Nothing has landed yet: the pending grace must hold the turn busy.
      expect(busy()).toBe(true);

      // Late history promotion carries this cold write's sole-stream baseline;
      // the native log now identifies exactly this conversation and the
      // transcript already holds a terminal turn, so the same probe releases.
      appendHistory('cold late everything');
      appendFileSync(nativeLogOf(sessionId), `Streaming conversation ${cid}\n`);
      writeFileSync(transcriptOf(cid), finishedTurn);
      expect(busy()).toBe(false);
    });

    it('releases a conversation started by /new in a resumed session whose first turn already finished before the first probe', async () => {
      resetHistory();
      const oldId = 'aaaaaaaa-0000-4000-8000-000000000006';
      const newId = 'aaaaaaaa-0000-4000-8000-000000000007';
      writeFileSync(transcriptOf(oldId), finishedTurn);
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({ sessionId: 'agy-grace-new', resume: true, resumeSessionId: oldId, reattach: false, cliVersion: '1.5.4' });
      // agy streamed the resumed conversation, then /new switched to one with no transcript yet.
      writeFileSync(nativeLogOf('agy-grace-new'), `Streaming conversation ${oldId}\nStreaming conversation ${newId}\n`);
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => { appendHistory(text); return true; };
      expect(await selected.writeInput(fake.pty, 'first turn after new')).toEqual({ submitted: true, cliSessionId: newId, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
      writeFileSync(transcriptOf(newId), finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: newId, getCurrentScreen: () => idleScreen })).toBe(false);
    });

    it('keeps a fresh conversation busy until its new transcript records the USER_INPUT', async () => {
      resetHistory();
      const convId = 'aaaaaaaa-0000-4000-8000-000000000002';
      const { selected, fake } = freshLaunch('agy-grace-fresh-pending', convId);
      await selected.writeInput(fake.pty, 'pending question');
      const transcript = transcriptOf(convId);
      writeFileSync(transcript, '{"type":"CHECKPOINT","status":"DONE"}\n');
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(true);
      // More non-input records are not the submit being taken either, even when
      // their text mentions one.
      appendFileSync(transcript, '{"type":"CHECKPOINT","status":"DONE","content":"waiting for USER_INPUT"}\n');
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(true);
      appendFileSync(transcript, finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(false);
    });

    it('takes the pre-submit baseline from an id learned on an earlier probe', async () => {
      resetHistory();
      const convId = 'aaaaaaaa-0000-4000-8000-000000000003';
      const transcript = transcriptOf(convId);
      writeFileSync(transcript, finishedTurn);
      const selected = adapterForVersion('1.5.4');
      // The adapter itself cannot resolve the conversation (no native log, no pid);
      // the worker's probe tells it.
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(false);
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => { appendHistory(text); return true; };
      await selected.writeInput(fake.pty, 'second turn answered at once');
      appendFileSync(transcript, finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(false);
    });

    it('takes the pre-submit baseline from the resumed conversation id', async () => {
      resetHistory();
      const convId = 'aaaaaaaa-0000-4000-8000-000000000004';
      const transcript = transcriptOf(convId);
      writeFileSync(transcript, finishedTurn);
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({ sessionId: 'agy-grace-resume', resume: true, resumeSessionId: convId, reattach: false, cliVersion: '1.5.4' });
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => { appendHistory(text); return true; };
      await selected.writeInput(fake.pty, 'resumed turn answered at once');
      appendFileSync(transcript, finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(false);
    });

    it('hands back to the regular verdict when the transcript already shows the turn running', async () => {
      resetHistory();
      const convId = 'aaaaaaaa-0000-4000-8000-000000000005';
      const transcript = transcriptOf(convId);
      writeFileSync(transcript, finishedTurn);
      const selected = adapterForVersion('1.5.4');
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => { appendHistory(text); return true; };
      await selected.writeInput(fake.pty, 'turn with unknown id at submit');
      appendFileSync(transcript, '{"type":"USER_INPUT","status":"DONE"}\n');
      // The new USER_INPUT is live even while the type-ahead composer is visible.
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleScreen })).toBe(true);
      expect(selected.isSessionBusy!({ getCurrentScreen: () => idleScreen })).toBe(true);
    });

    it('stays busy during the grace when no viewport can be read', async () => {
      resetHistory();
      const selected = adapterForVersion('1.5.4');
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => { appendHistory(text); return true; };
      await selected.writeInput(fake.pty, 'no viewport');
      expect(selected.isSessionBusy!({ cliSessionId: undefined })).toBe(true);
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => { throw new Error('pane gone'); } })).toBe(true);
    });
  });

  describe('proactive feedback survey guard', () => {
    const surveyBanner = [
      '⚠ Individual quota reached. Please upgrade your subscription to increase your limits.',
      'Error ID: 9a295ca9-0fc2-4b27-8093-9edff973f739-151',
      '────────────────────────────────────────────────────────────',
      "How's the CLI experience so far? Help us improve:",
      '  [1] Bad   [2] Fine   [3] Good   [0] Dismiss',
      '────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n');

    it('detects the live survey banner at the viewport tail but ignores quoted scrollback above', () => {
      expect(isAntigravityProactiveFeedbackScreen(surveyBanner)).toBe(true);
      expect(isAntigravityProactiveFeedbackScreen(
        [
          "How's the CLI experience so far? Help us improve:",
          '  [1] Bad   [2] Fine   [3] Good   [0] Dismiss',
          ...Array.from({ length: 15 }, (_, i) => `tool output line ${i}`),
          '────────────────────────────────────────────────────────────',
          '>',
          '────────────────────────────────────────────────────────────',
          '? for shortcuts',
        ].join('\n'),
      )).toBe(false);
      expect(isAntigravityProactiveFeedbackScreen('>\n? for shortcuts\n')).toBe(false);
    });

    // agy 1.5.12 as captured live on 2026-12-14: the survey REPLACES the `>`
    // composer, so header + options sit directly above the idle footer.
    const liveSurvey = [
      '  BOTMUX_NOTHING_TO_SEND',
      '',
      '────────────────────────────────────────────────────────────',
      "How's the CLI experience so far? Help us improve:",
      '',
      '[1] Good  [2] Fine  [3] Bad  [0] Skip',
      '',
      '? for shortcuts                                         Gemini 4 Neon · high',
    ].join('\n');

    it('detects the live 1.5.12 survey that replaces the composer', () => {
      expect(isAntigravityProactiveFeedbackScreen(liveSurvey)).toBe(true);
      expect(isAntigravityProactiveFeedbackScreen(liveSurvey.replace('? for shortcuts', 'esc to cancel'))).toBe(false);
      // Survey text quoted in output above an ordinary empty composer is not the widget.
      expect(isAntigravityProactiveFeedbackScreen([
        "How's the CLI experience so far? Help us improve:",
        '[1] Good  [2] Fine  [3] Bad  [0] Skip',
        'that is what the widget looks like',
        '────────────────────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────────────────────',
        '? for shortcuts',
      ].join('\n'))).toBe(false);
    });

    it('detects the survey when a background task/subagent status strip sits above the footer', () => {
      // Native layout with an empty composer AND the bounded `● 1 task(s)` strip.
      const withComposerAndStrip = [
        "How's the CLI experience so far? Help us improve:",
        '',
        '[1] Good  [2] Fine  [3] Bad  [0] Skip',
        '',
        '>',
        '────────────────────────────────────────────────────────────',
        '● 1 task(s)',
        '────────────────────────────────────────────────────────────',
        '? for shortcuts',
      ].join('\n');
      expect(isAntigravityProactiveFeedbackScreen(withComposerAndStrip)).toBe(true);
      // 1.5.12 survey layout (no composer) plus a task/subagent status row.
      const stripNoComposer = [
        "How's the CLI experience so far? Help us improve:",
        '',
        '[1] Good  [2] Fine  [3] Bad  [0] Skip',
        '',
        '● 1 task(s) · 2 subagent(s)',
        '? for shortcuts',
      ].join('\n');
      expect(isAntigravityProactiveFeedbackScreen(stripNoComposer)).toBe(true);
      // The busy footer still vetoes regardless of the strip.
      expect(isAntigravityProactiveFeedbackScreen(withComposerAndStrip.replace('? for shortcuts', 'esc to cancel'))).toBe(false);
    });

    it('presses Escape before pasting over the live 1.5.12 survey', async () => {
      resetHistory();
      const events: string[] = [];
      const selected = adapterForVersion('1.5.12');
      let screen = liveSurvey;
      const fake = makePty();
      fake.pty.captureCurrentScreen = () => screen;
      fake.pty.sendSpecialKeys = (...keys: string[]) => {
        events.push(`key:${keys.join('+')}`);
        if (keys[0] === 'Escape') screen = '>\n? for shortcuts';
        return true;
      };
      fake.pty.submitBracketedPaste = text => {
        events.push(`paste:${text}`);
        appendHistory(text);
        return true;
      };

      await selected.writeInput(fake.pty, '有没有什么sim卡可以让用户自定义apn?');
      expect(events).toEqual(['key:Escape', 'paste:有没有什么sim卡可以让用户自定义apn?']);
    });

    it('dismisses a visible proactive feedback banner with Escape before bracketed paste', async () => {
      resetHistory();
      const events: string[] = [];
      const selected = adapterForVersion('1.5.17');
      let screen = surveyBanner;
      const fake = makePty();
      fake.pty.captureCurrentScreen = () => screen;
      fake.pty.sendSpecialKeys = (...keys: string[]) => {
        events.push(`key:${keys.join('+')}`);
        if (keys[0] === 'Escape') screen = '>\n? for shortcuts';
        return true;
      };
      fake.pty.submitBracketedPaste = text => {
        events.push(`paste:${text}`);
        appendHistory(text);
        return true;
      };

      const result = await selected.writeInput(fake.pty, '继续？');
      expect(result).toEqual({ submitted: true, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
      expect(events).toEqual(['key:Escape', 'paste:继续？']);
    });

    it('does not send Escape before pasting on a normal idle composer screen', async () => {
      resetHistory();
      const events: string[] = [];
      const selected = adapterForVersion('1.5.17');
      const fake = makePty();
      fake.pty.captureCurrentScreen = () => [
        '────────────────────────────────────────────────────────────',
        '>',
        '────────────────────────────────────────────────────────────',
        '? for shortcuts',
      ].join('\n');
      fake.pty.sendSpecialKeys = (...keys: string[]) => {
        events.push(`key:${keys.join('+')}`);
        return true;
      };
      fake.pty.submitBracketedPaste = text => {
        events.push(`paste:${text}`);
        appendHistory(text);
        return true;
      };

      const result = await selected.writeInput(fake.pty, '继续');
      expect(result).toEqual({ submitted: true, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
      expect(events).toEqual(['paste:继续']);
    });

    it('does not mistake survey-shaped text quoted on a busy working screen for the live survey', () => {
      const busyQuotedSurvey = [
        'Here is a replica of the feedback prompt:',
        "How's the CLI experience so far? Help us improve:",
        '  [1] Bad   [2] Fine   [3] Good   [0] Dismiss',
        'It renders inline while the turn keeps running.',
        '⠋ Thinking about the layout…',
        'esc to cancel',
      ].join('\n');
      expect(isAntigravityWorkingScreen(busyQuotedSurvey)).toBe(true);
      expect(isAntigravityProactiveFeedbackScreen(busyQuotedSurvey)).toBe(false);
    });

    it('still recognizes the real idle survey when upper scrollback quotes the busy footer phrase', () => {
      // The guard is tail-anchored: an `esc to cancel` phrase lingering in
      // upper output at idle must not suppress dismissal of the live widget.
      const surveyWithStaleScrollback = [
        'esc to cancel — this is the footer shown while a turn is running.',
        ...surveyBanner.split('\n'),
      ].join('\n');
      expect(isAntigravityWorkingScreen(surveyWithStaleScrollback)).toBe(true);
      expect(isAntigravityProactiveFeedbackScreen(surveyWithStaleScrollback)).toBe(true);
    });

    it('sends no Escape for a type-ahead paste while the busy screen quotes survey text', async () => {
      resetHistory();
      const events: string[] = [];
      const selected = adapterForVersion('1.5.17');
      const busyScreen = [
        'Here is a replica of the feedback prompt:',
        "How's the CLI experience so far? Help us improve:",
        '  [1] Bad   [2] Fine   [3] Good   [0] Dismiss',
        '⠋ Thinking about the layout…',
        'esc to cancel',
      ].join('\n');
      const fake = makePty();
      fake.pty.captureCurrentScreen = () => busyScreen;
      fake.pty.sendSpecialKeys = (...keys: string[]) => {
        events.push(`key:${keys.join('+')}`);
        return true;
      };
      fake.pty.submitBracketedPaste = text => {
        events.push(`paste:${text}`);
        appendHistory(text);
        return true;
      };

      const result = await selected.writeInput(fake.pty, 'please keep working');
      expect(result).toEqual({ submitted: true, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
      expect(events).toEqual(['paste:please keep working']);
    });

    it('still dismisses the real survey with Escape when a busy-footer phrase lingers in scrollback', async () => {
      resetHistory();
      const events: string[] = [];
      const selected = adapterForVersion('1.5.17');
      let screen = [
        'esc to cancel — this is the footer shown while a turn is running.',
        ...surveyBanner.split('\n'),
      ].join('\n');
      const fake = makePty();
      fake.pty.captureCurrentScreen = () => screen;
      fake.pty.sendSpecialKeys = (...keys: string[]) => {
        events.push(`key:${keys.join('+')}`);
        if (keys[0] === 'Escape') screen = '>\n? for shortcuts';
        return true;
      };
      fake.pty.submitBracketedPaste = text => {
        events.push(`paste:${text}`);
        appendHistory(text);
        return true;
      };

      const result = await selected.writeInput(fake.pty, '继续？');
      expect(result).toEqual({ submitted: true, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function) });
      expect(events).toEqual(['key:Escape', 'paste:继续？']);
    });
  });

  describe('reattachCliVersion bracketed-paste gating', () => {
    it('retains bracketed paste on reattach when reattachCliVersion proves the surviving pane is >= 1.5.4', async () => {
      resetHistory();
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId: 'agy-reattach-modern',
        resume: true,
        reattach: true,
        cliVersion: '1.5.23',
        reattachCliVersion: '1.5.18',
      });
      const content = 'reattached\nmodern pane';
      const pasted: string[] = [];
      const fake = makePty();
      fake.pty.submitBracketedPaste = text => {
        pasted.push(text);
        appendHistory(text);
        return true;
      };
      await selected.writeInput(fake.pty, content);
      expect(pasted).toEqual([content]);
      expect(fake.specialKeys).toEqual([]);
    });

    it('keeps legacy M-Enter on reattach when reattachCliVersion is < 1.5.4 even after an on-disk upgrade', async () => {
      resetHistory();
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId: 'agy-reattach-old',
        resume: true,
        reattach: true,
        cliVersion: '1.5.23',
        reattachCliVersion: '1.5.3',
      });
      const content = 'reattached\nolder pane';
      const fake = makePty({ onEnter: () => appendHistory(content) });
      let atomicCalls = 0;
      fake.pty.submitBracketedPaste = () => { atomicCalls++; return true; };
      await selected.writeInput(fake.pty, content);
      expect(atomicCalls).toBe(0);
      expect(fake.specialKeys).toEqual([['M-Enter'], ['Enter']]);
    });
  });

  describe('unconfirmed-submit busy grace', () => {
    const idleComposerScreen = [
      '────────────────────────',
      '>',
      '────────────────────────',
      '? for shortcuts                                          accept-edits · Gemini 3.8 Flash · high',
    ].join('\n');
    const finishedTurn = '{"type":"USER_INPUT","status":"DONE"}\n{"type":"PLANNER_RESPONSE","status":"DONE","content":"done"}\n';

    function transcriptPaths(convId: string) {
      const dir = join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      return {
        compact: join(dir, 'transcript.jsonl'),
        full: join(dir, 'transcript_full.jsonl'),
      };
    }

    it('holds busy while history.jsonl lags past the in-band budget, promotes on late history, and does not re-arm grace on late recheck', async () => {
      resetHistory();
      const convId = 'bbbbbbbb-0000-4000-8000-000000000001';
      const { compact, full } = transcriptPaths(convId);
      // Real sessions keep a larger transcript_full.jsonl next to a smaller compact transcript.jsonl.
      writeFileSync(full, finishedTurn + '{"type":"PLANNER_RESPONSE","status":"DONE","content":"' + 'x'.repeat(2000) + '"}\n');
      writeFileSync(compact, finishedTurn);

      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({ sessionId: 'agy-unconfirmed-slow', resume: true, resumeSessionId: convId, reattach: true, cliVersion: '1.5.23' });
      const fake = makePty();
      const content = 'slow legacy submit\nline 2';
      const result = await selected.writeInput(fake.pty, content);
      expect(result?.submitted).toBe(false);
      expect(typeof result?.recheck).toBe('function');

      // Before history.jsonl lands, post-submit idle probes must see the session as busy
      // so they cannot mark prompt_ready and revoke active turn authority.
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleComposerScreen })).toBe(true);

      // Once agy finishes ingesting the prompt and appends history.jsonl, isSessionBusy promotes
      // to the normal post-confirm grace until transcript.jsonl grows.
      appendHistory(content);
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleComposerScreen })).toBe(true);

      // Once the turn writes and finishes in compact transcript.jsonl (still smaller than full!),
      // grace releases immediately instead of waiting out 10s.
      appendFileSync(compact, finishedTurn);
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleComposerScreen })).toBe(false);

      // The worker's later deferred recheck still resolves true (suppressing the submit warning),
      // but must NOT re-arm the 10s busy grace for an already-completed turn.
      expect(result!.recheck!()).toBeTruthy();
      expect(selected.isSessionBusy!({ cliSessionId: convId, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    });

    it('releases unconfirmed-submit grace immediately on explicit error/interrupt and expires cleanly if Enter was dropped', async () => {
      resetHistory();
      const selected = adapterForVersion('1.5.23');
      const fake = makePty();
      fake.pty.submitBracketedPaste = () => true;

      const res1 = await selected.writeInput(fake.pty, 'unconfirmed then error');
      expect(res1?.submitted).toBe(false);
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(true);
      const errorScreen = '⚠ Request failed. Please try again.\nError ID: err-unconfirmed\n────────────────────────\n>\n────────────────────────\n';
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => errorScreen })).toBe(false);

      // A genuinely dropped Enter expires cleanly after scaled ANTIGRAVITY_UNCONFIRMED_SUBMIT_GRACE_MS.
      const res2 = await selected.writeInput(fake.pty, 'genuinely dropped enter');
      expect(res2?.submitted).toBe(false);
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(true);
      await new Promise(resolve => setTimeout(resolve, Math.round(ANTIGRAVITY_UNCONFIRMED_SUBMIT_GRACE_MS * SCALE) + 100));
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    });

    it('does not arm unconfirmed-submit grace when Enter fails before submission and clears it on respawn buildArgs', async () => {
      resetHistory();
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      const failingPty = makePty({ enterThrows: true });
      expect(await selected.writeInput(failingPty.pty, 'dead pane')).toEqual({ submitted: false });
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(false);

      const livePty = makePty();
      // The failed Enter left 'dead pane' typed; the composer now reads empty
      // via the authoritative fresh capture the fragment fence trusts.
      livePty.pty.captureViewportAsync = async () => idleComposerScreen;
      expect((await selected.writeInput(livePty.pty, 'slow then respawn'))?.submitted).toBe(false);
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(true);
      selected.buildArgs({ sessionId: 'agy-respawn', resume: false, reattach: false, cliVersion: '1.5.23' });
      expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    });
  });

describe('unconfirmed-submit grace hardening — attribution, I/O fence, screen generation, spawn outcome', () => {
  const idleComposerScreen = [
    '────────────────────────',
    '>',
    '────────────────────────',
    '? for shortcuts',
  ].join('\n');

  function logsDir(cid: string): string {
    return join(home, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
  }
  function writeTranscript(cid: string, name: 'transcript.jsonl' | 'transcript_full.jsonl', lines: string[]): void {
    const dir = logsDir(cid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `${lines.join('\n')}\n`);
  }
  function appendTranscript(cid: string, name: 'transcript.jsonl' | 'transcript_full.jsonl', line: string): void {
    mkdirSync(logsDir(cid), { recursive: true });
    appendFileSync(join(logsDir(cid), name), `${line}\n`);
  }
  /** agy's USER_INPUT envelope around the exact submitted payload (same shape
   *  as test/antigravity-submit-ownership.test.ts fixtures). */
  function userInputRecord(content: string): string {
    return JSON.stringify({
      type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    });
  }
  const plannerDone = JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' });
  const taskNotification = JSON.stringify({ type: 'TASK_NOTIFICATION', status: 'DONE', content: 'background task update' });

  it('isSessionBusy does not throw when history.jsonl is replaced by a directory and keeps the grace busy', async () => {
    resetHistory();
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r3-io-fence', resume: false, reattach: false, cliVersion: '1.5.23' });
    const fake = makePty();
    const result = await selected.writeInput(fake.pty, 'r3 io fence slow submit');
    expect(result?.submitted).toBe(false);
    // Rotate the history path into a directory: open/read fails with EISDIR.
    rmSync(HISTORY_PATH, { force: true });
    mkdirSync(HISTORY_PATH, { recursive: true });
    expect(() => selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).not.toThrow();
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    // Restore a regular empty history so later tests in this file start clean.
    rmSync(HISTORY_PATH, { recursive: true, force: true });
    resetHistory();
  });

  it('an unrelated TASK_NOTIFICATION growth must not release the unconfirmed grace', async () => {
    resetHistory();
    const cid = 'cccccccc-0000-4000-8000-000000000001';
    // A previous turn already completed in the compact transcript.
    writeTranscript(cid, 'transcript.jsonl', [
      JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: 'previous turn' }),
      plannerDone,
    ]);
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r3-notification', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r3 notification attribution submit';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    // Only a background notification is appended; the lifecycle reader skips it.
    appendTranscript(cid, 'transcript.jsonl', taskNotification);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    expect(result!.recheck!()).toBe(false);
  });

  it('this submit own USER_INPUT plus terminal record releases promptly and late recheck does not re-arm', async () => {
    resetHistory();
    const cid = 'cccccccc-0000-4000-8000-000000000002';
    writeTranscript(cid, 'transcript.jsonl', [plannerDone]);
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r3-fast-completion', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r3 fast attributed completion';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    // This submit's own USER_INPUT and its terminal planner record land fast.
    appendTranscript(cid, 'transcript.jsonl', userInputRecord(content));
    appendTranscript(cid, 'transcript.jsonl', plannerDone);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    // The worker's later history recheck still resolves and must not re-arm.
    appendHistory(content);
    expect(result!.recheck!()).toBeTruthy();
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
  });

  it('full-only baseline pinned across a late compact that already holds the finished new turn', async () => {
    resetHistory();
    const cid = 'cccccccc-0000-4000-8000-000000000004';
    const logs = logsDir(cid);
    mkdirSync(logs, { recursive: true });
    // At write time only the large full transcript from previous turns exists.
    writeFileSync(join(logs, 'transcript_full.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: 'old turn' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'x'.repeat(4000) }),
    ].join('\n') + '\n');
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r3-full-only', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r3 full only baseline late compact';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    // agy writes the new turn to both views; the compact is smaller than the
    // pinned full baseline, so the pinned-path comparison must stay authoritative.
    writeTranscript(cid, 'transcript.jsonl', [userInputRecord(content), plannerDone]);
    appendTranscript(cid, 'transcript_full.jsonl', userInputRecord(content));
    appendTranscript(cid, 'transcript_full.jsonl', plannerDone);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
  });

  it('predicted modern reattach downgraded to a fresh older process disables bracketed paste', async () => {
    resetHistory();
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({
      sessionId: 'r3-downgrade', resume: true, reattach: true,
      cliVersion: '1.5.3', reattachCliVersion: '1.5.18',
    });
    const content = 'r3 downgrade fresh old binary\nline two';
    const pasted: string[] = [];
    const fake = makePty();
    fake.pty.submitBracketedPaste = (text: string) => { pasted.push(text); appendHistory(content); return true; };
    // The backend reports the actual outcome: a fresh spawn running 1.5.3.
    selected.applySpawnOutcome?.({ reattach: false, cliVersion: '1.5.3', reattachCliVersion: '1.5.18' });
    await selected.writeInput(fake.pty, content);
    expect(pasted).toEqual([]);
    expect(fake.specialKeys).toEqual([['M-Enter'], ['Enter']]);
  });

  it('a true reattach backed by the persisted modern version keeps bracketed paste', async () => {
    resetHistory();
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({
      sessionId: 'r3-true-reattach', resume: true, reattach: true,
      cliVersion: '1.5.23', reattachCliVersion: '1.5.18',
    });
    const content = 'r3 true reattach modern pane';
    const pasted: string[] = [];
    const fake = makePty();
    fake.pty.submitBracketedPaste = (text: string) => { pasted.push(text); appendHistory(content); return true; };
    selected.applySpawnOutcome?.({ reattach: true, cliVersion: '1.5.23', reattachCliVersion: '1.5.18' });
    await selected.writeInput(fake.pty, content);
    expect(pasted).toEqual([content]);
    expect(fake.specialKeys).toEqual([]);
  });

  // ---- Additional overlap regressions for the grace state machine ----
  const staleErrorScreenFor = (id: string): string =>
    `⚠ Request failed. Please try again.\nError ID: ${id}\n────────────────────────\n>\n────────────────────────\n`;

  it('late history match plus only background-notification growth keeps busy', async () => {
    resetHistory();
    const cid = 'dddddddd-0000-4000-8000-000000000001';
    writeTranscript(cid, 'transcript.jsonl', [
      JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: 'previous turn' }),
      plannerDone,
    ]);
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r4-late-hist-notif', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r4 late history background only';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    // Late history lands (Enter recorded) but this submit's own USER_INPUT is
    // still absent; only a background notification grows the transcript.
    appendHistory(content);
    appendTranscript(cid, 'transcript.jsonl', taskNotification);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
  });

  it('late history followed by own USER_INPUT + terminal releases and recheck does not re-arm', async () => {
    resetHistory();
    const cid = 'dddddddd-0000-4000-8000-000000000002';
    writeTranscript(cid, 'transcript.jsonl', [plannerDone]);
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r4-late-hist-owned', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r4 late history owned final';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    appendHistory(content);
    appendTranscript(cid, 'transcript.jsonl', userInputRecord(content));
    appendTranscript(cid, 'transcript.jsonl', plannerDone);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    expect(result!.recheck!()).toBeTruthy();
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
  });

  it('short input proven by transcript ledger makes recheck succeed without history', async () => {
    resetHistory();
    const cid = 'dddddddd-0000-4000-8000-000000000003';
    writeTranscript(cid, 'transcript.jsonl', [plannerDone]);
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r4-short-proof', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r4 short owned proof';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    // The own USER_INPUT + terminal land in the transcript while history stays empty.
    appendTranscript(cid, 'transcript.jsonl', userInputRecord(content));
    appendTranscript(cid, 'transcript.jsonl', plannerDone);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    // The deferred recheck must reuse the ledger ownership proof for short input too.
    const rc = result!.recheck!();
    expect(rc).toMatchObject({ submitted: true, ownershipProven: true });
    expect(result!.recheck!()).toMatchObject({ submitted: true, ownershipProven: true });
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
  });

  it('a stale pre-write Error ID screen does not release the new submit', async () => {
    resetHistory();
    const stale = staleErrorScreenFor('stale-gen-err-0001');
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r4-stale-screen', resume: false, reattach: false, cliVersion: '1.5.23' });
    const fake = makePty();
    fake.pty.captureCurrentScreen = () => stale;
    const content = 'r4 stale error screen submit';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    // The same error viewport was already on screen before the write and never changed.
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => stale })).toBe(true);
    expect(result!.recheck!()).toBe(false);
  });

  it('a NEW error screen appearing after the write releases the grace (positive control)', async () => {
    resetHistory();
    const freshError = staleErrorScreenFor('fresh-gen-err-0002');
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r4-fresh-screen', resume: false, reattach: false, cliVersion: '1.5.23' });
    const fake = makePty();
    fake.pty.captureCurrentScreen = () => idleComposerScreen;
    const content = 'r4 fresh error screen submit';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    expect(selected.isSessionBusy!({ cliSessionId: undefined, getCurrentScreen: () => freshError })).toBe(false);
  });

  it('confirmed grace still expires at the 10s cap despite repeated unattributed growth', async () => {
    resetHistory();
    const cid = 'dddddddd-0000-4000-8000-000000000005';
    writeTranscript(cid, 'transcript.jsonl', [plannerDone]);
    const selected = createAntigravityAdapter('/usr/local/bin/agy');
    selected.buildArgs({ sessionId: 'r5-growth-cap', resume: true, resumeSessionId: cid, reattach: true, cliVersion: '1.5.23' });
    const fake = makePty();
    const content = 'r5 growth cap timeout';
    const result = await selected.writeInput(fake.pty, content);
    expect(result?.submitted).toBe(false);
    // Promote via late history plus one background-only growth (no own USER_INPUT).
    appendHistory(content);
    appendTranscript(cid, 'transcript.jsonl', taskNotification);
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    // The confirmed 10s grace is scaled to 500ms under BOTMUX_TIME_SCALE=0.05.
    // Repeated probes with the same growth must still hit the time cap and
    // release instead of holding forever on the unchanged baseline.
    await new Promise((resolve) => setTimeout(resolve, Math.round(10_000 * SCALE) + 150));
    expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
  });

  describe('truncated history fail-closed in isSessionBusy & reattach downgrade reconciliation', () => {
    const HISTORY_DISPLAY_BYTES = 8_192;

    function truncatedDisplay(content: string): string {
      return `${Buffer.from(content, 'utf8').subarray(0, HISTORY_DISPLAY_BYTES).toString('utf8')}…`;
    }

    function appendPrivateHistory(stateDir: string, display: string, conversationId?: string): void {
      mkdirSync(stateDir, { recursive: true });
      appendFileSync(
        join(stateDir, 'history.jsonl'),
        `{"display":${encodeDisplay(display)},"timestamp":${Date.now()},"workspace":"/x"${conversationId ? `,"conversationId":"${conversationId}"` : ''}}\n`,
      );
    }

    function privateLogsDir(stateDir: string, cid: string): string {
      return join(stateDir, 'brain', cid, '.system_generated', 'logs');
    }

    function appendPrivateTranscript(
      stateDir: string,
      cid: string,
      name: 'transcript.jsonl' | 'transcript_full.jsonl',
      line: string,
    ): void {
      const dir = privateLogsDir(stateDir, cid);
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, name), `${line}\n`);
    }

    function nativeLogPath(sessionId: string): string {
      return join(home, '.gemini', 'antigravity-cli', 'botmux', `${encodeURIComponent(sessionId)}.log`);
    }

    it('isSessionBusy fails closed on truncated private-history match and keeps pendingUnconfirmedSubmit until own USER_INPUT lands', async () => {
      const stateDir = mkdtempSync(join(home, 'agy-trunc-busy-'));
      writeFileSync(join(stateDir, 'history.jsonl'), '');
      const cid = 'eeeeeeee-0000-4000-8000-000000000001';
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', userInputRecord('previous turn'));
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', plannerDone);

      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId: 'f05-truncated-busy',
        resume: true,
        resumeSessionId: cid,
        reattach: false,
        cliVersion: '1.5.23',
        antigravityStateName: 'antigravity-cli/botmux-terminal/f05-truncated-busy',
        antigravityStateDir: stateDir,
      });

      const sharedPrefix = `<botmux_routing>shared group context</botmux_routing>\n${'共享长前缀上下文内容'.repeat(350)}`;
      const promptA = `${sharedPrefix}\n消息A独立尾部内容-ALPHA`;
      const promptB = `${sharedPrefix}\n消息B独立尾部内容-BETA`;
      expect(Buffer.byteLength(promptA, 'utf8')).toBeGreaterThan(HISTORY_DISPLAY_BYTES);
      expect(truncatedDisplay(promptA)).toBe(truncatedDisplay(promptB));

      const fake = makePty();
      fake.pty.submitBracketedPaste = () => true;
      const resA = await selected.writeInput(fake.pty, promptA);
      expect(resA?.submitted).toBe(false);
      expect(typeof resA?.recheck).toBe('function');

      // Another distinct long prompt B in the same conversation lands as a
      // truncated history line AND finishes its own turn in the transcript.
      // Because historyDeltaContains returns 'truncated' (not 'exact'),
      // isSessionBusy must NOT clear pendingUnconfirmedSubmit or release busy.
      appendPrivateHistory(stateDir, truncatedDisplay(promptB), cid);
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', userInputRecord(promptB));
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', plannerDone);

      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
      // Repeated probe must still stay busy (pendingUnconfirmedSubmit intact) and recheck stays false.
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
      expect(resA!.recheck!()).toBe(false);

      // Once A's own full-text USER_INPUT is written and its turn completes,
      // the submitLedger.tryClaim path attributes A and releases busy cleanly.
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', userInputRecord(promptA));
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', plannerDone);
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
      expect(resA!.recheck!()).toMatchObject({ submitted: true, cliSessionId: cid, ownershipProven: true });
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    });

    it('isSessionBusy still confirms pendingUnconfirmedSubmit normally when private history returns an exact match', async () => {
      const stateDir = mkdtempSync(join(home, 'agy-exact-busy-'));
      writeFileSync(join(stateDir, 'history.jsonl'), '');
      const cid = 'eeeeeeee-0000-4000-8000-000000000002';
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', userInputRecord('previous turn'));
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', plannerDone);

      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId: 'f05-exact-busy',
        resume: true,
        resumeSessionId: cid,
        reattach: false,
        cliVersion: '1.5.23',
        antigravityStateName: 'antigravity-cli/botmux-terminal/f05-exact-busy',
        antigravityStateDir: stateDir,
      });

      const fake = makePty();
      fake.pty.submitBracketedPaste = () => true;
      const content = 'short exact private history submit';
      const result = await selected.writeInput(fake.pty, content);
      expect(result?.submitted).toBe(false);
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);

      // Exact full display lands in private history and the turn completes.
      appendPrivateHistory(stateDir, content, cid);
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', userInputRecord('completed turn'));
      appendPrivateTranscript(stateDir, cid, 'transcript_full.jsonl', plannerDone);
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
      expect(result!.recheck!()).toMatchObject({ submitted: true, cliSessionId: cid });
      expect(selected.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);
    });

    it('applySpawnOutcome clears stale predecessor fragmentFenceWriteId when a predicted reattach downgrades to a fresh spawn', async () => {
      resetHistory();
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      // Generation 1 (legacy 1.5.3): a rejected Enter arms fragmentFenceWriteId.
      selected.buildArgs({
        sessionId: 'f05-fence-downgrade',
        resume: false,
        reattach: false,
        cliVersion: '1.5.3',
      });
      const failing = makePty({ enterThrows: true });
      expect(await selected.writeInput(failing.pty, 'stuck fragment')).toEqual({ submitted: false });

      // Without a fresh captureViewportAsync, a follow-up in the same generation is fenced.
      const blocked = makePty();
      expect(await selected.writeInput(blocked.pty, 'blocked in old gen')).toEqual({
        submitted: false,
        failureReason: 'antigravity_composer_holds_partial_input',
      });

      // Generation 2 predicts reattach (preserving the fence in buildArgs), then
      // the backend reports an actual fresh spawn (reattach: false).
      selected.buildArgs({
        sessionId: 'f05-fence-downgrade',
        resume: false,
        reattach: true,
        cliVersion: '1.5.18',
        reattachCliVersion: '1.5.3',
      });
      selected.applySpawnOutcome?.({
        reattach: false,
        cliVersion: '1.5.18',
        reattachCliVersion: '1.5.3',
      });

      const pasted: string[] = [];
      const freshPty = makePty();
      freshPty.pty.submitBracketedPaste = (text: string) => {
        pasted.push(text);
        appendHistory(text);
        return true;
      };
      const firstFresh = await selected.writeInput(freshPty.pty, 'clean cold start message');
      expect((firstFresh as { failureReason?: string } | undefined)?.failureReason).toBeUndefined();
      expect(pasted).toEqual(['clean cold start message']);
    });

    it('applySpawnOutcome preserves fragmentFenceWriteId when a predicted reattach actually reattaches', async () => {
      resetHistory();
      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId: 'f05-fence-true-reattach',
        resume: false,
        reattach: false,
        cliVersion: '1.5.3',
      });
      const failing = makePty({ enterThrows: true });
      expect(await selected.writeInput(failing.pty, 'stuck fragment')).toEqual({ submitted: false });

      selected.buildArgs({
        sessionId: 'f05-fence-true-reattach',
        resume: false,
        reattach: true,
        cliVersion: '1.5.18',
        reattachCliVersion: '1.5.3',
      });
      selected.applySpawnOutcome?.({
        reattach: true,
        cliVersion: '1.5.18',
        reattachCliVersion: '1.5.3',
      });

      const next = makePty();
      expect(await selected.writeInput(next.pty, 'must stay fenced')).toEqual({
        submitted: false,
        failureReason: 'antigravity_composer_holds_partial_input',
      });
    });

    it('applySpawnOutcome reconciles native log cursor and awaitNativeStreamLog when a fresh reattach downgrades to cold spawn', () => {
      const sessionId = 'f05-log-downgrade';
      const oldCid = 'eeeeeeee-0000-4000-8000-000000000011';
      const newCid = 'eeeeeeee-0000-4000-8000-000000000012';
      const logFile = nativeLogPath(sessionId);
      mkdirSync(join(logFile, '..'), { recursive: true });
      writeFileSync(logFile, `Streaming conversation ${oldCid}\n`);

      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId,
        resume: false,
        reattach: true,
        cliVersion: '1.5.18',
      });
      // Downgrade to cold spawn: stale predecessor stream in the log file must
      // not be adopted as the new process's active conversation.
      selected.applySpawnOutcome?.({
        reattach: false,
        cliVersion: '1.5.18',
      });
      expect(selected.resolveActiveSessionId?.({ cliPid: undefined, cliCwd: undefined })).toBeUndefined();

      // Once the fresh process streams its own conversation, the re-anchored log picks it up.
      appendFileSync(logFile, `Streaming conversation ${newCid}\n`);
      expect(selected.resolveActiveSessionId?.({ cliPid: undefined, cliCwd: undefined })).toBe(newCid);
    });

    it('applySpawnOutcome preserves a new conversation written between buildArgs and downgrade reconciliation', () => {
      const sessionId = 'f05-log-downgrade-early-write';
      const oldCid = 'eeeeeeee-0000-4000-8000-000000000013';
      const newCid = 'eeeeeeee-0000-4000-8000-000000000014';
      const logFile = nativeLogPath(sessionId);
      mkdirSync(join(logFile, '..'), { recursive: true });
      writeFileSync(logFile, `Streaming conversation ${oldCid}\n`);

      const selected = createAntigravityAdapter('/usr/local/bin/agy');
      selected.buildArgs({
        sessionId,
        resume: false,
        reattach: true,
        cliVersion: '1.5.18',
      });
      // Fresh process writes its stream line right after spawn, before applySpawnOutcome runs.
      appendFileSync(logFile, `Streaming conversation ${newCid}\n`);
      selected.applySpawnOutcome?.({
        reattach: false,
        cliVersion: '1.5.18',
      });
      expect(selected.resolveActiveSessionId?.({ cliPid: undefined, cliCwd: undefined })).toBe(newCid);
    });

    it('applySpawnOutcome reconciles coldResumeTail on resumed reattach downgrade vs true reattach', () => {
      const cid = 'eeeeeeee-0000-4000-8000-000000000020';
      writeTranscript(cid, 'transcript_full.jsonl', [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'old work' }),
        JSON.stringify({ step_index: 2, type: 'RUN_COMMAND', status: 'RUNNING', content: 'stuck tool' }),
      ]);

      // Downgraded cold resume: an idle composer dismisses the dead predecessor's unfinished step.
      const downgraded = createAntigravityAdapter('/usr/local/bin/agy');
      downgraded.buildArgs({
        sessionId: 'f05-cold-tail-downgrade',
        resume: true,
        resumeSessionId: cid,
        reattach: true,
        cliVersion: '1.5.18',
      });
      downgraded.applySpawnOutcome?.({
        reattach: false,
        cliVersion: '1.5.18',
      });
      expect(downgraded.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(false);

      // True reattach: the live process may still be executing that step between tool calls.
      const reattached = createAntigravityAdapter('/usr/local/bin/agy');
      reattached.buildArgs({
        sessionId: 'f05-cold-tail-reattach',
        resume: true,
        resumeSessionId: cid,
        reattach: true,
        cliVersion: '1.5.18',
      });
      reattached.applySpawnOutcome?.({
        reattach: true,
        cliVersion: '1.5.18',
      });
      expect(reattached.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => idleComposerScreen })).toBe(true);
    });
  });
});

});
