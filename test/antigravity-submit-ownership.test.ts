import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PtyHandle } from '../src/adapters/cli/types.js';

// history.jsonl / brain / --log-file roots all derive from os.homedir(): point
// HOME at a temp dir before importing the adapter. BOTMUX_TIME_SCALE shrinks the
// submit waits without changing which branch runs.
const home = mkdtempSync(join(tmpdir(), 'agy-owned-home-'));
const previousHome = process.env.HOME;
const previousScale = process.env.BOTMUX_TIME_SCALE;
process.env.HOME = home;
process.env.BOTMUX_TIME_SCALE = '0.05';

const { createAntigravityAdapter } = await import('../src/adapters/cli/antigravity.js');

const CLI_HOME = join(home, '.gemini', 'antigravity-cli');
const HISTORY = join(CLI_HOME, 'history.jsonl');

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE; else process.env.BOTMUX_TIME_SCALE = previousScale;
  rmSync(home, { recursive: true, force: true });
});

/** agy (Go encoding/json) escapes <, >, & in history.jsonl. */
function historyLine(display: string, conversationId?: string): string {
  const encoded = JSON.stringify(display).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return `{"display":${encoded},"timestamp":${Date.now()},"workspace":"/w"${conversationId ? `,"conversationId":"${conversationId}"` : ''}}\n`;
}

const HISTORY_DISPLAY_BYTES = 8_192;

/** agy truncates display at a raw UTF-8 byte offset, even inside a codepoint. */
function truncatedDisplay(content: string): string {
  return `${Buffer.from(content, 'utf8').subarray(0, HISTORY_DISPLAY_BYTES).toString('utf8')}…`;
}

/** The first Chinese character straddles byte 8,192 and becomes U+FFFD. */
function longInputWithSplitCodepoint(): string {
  const header = '<botmux_routing>cold first turn</botmux_routing>\n';
  return `${header}${'x'.repeat(HISTORY_DISPLAY_BYTES - 1 - Buffer.byteLength(header))}中文正文与独立结尾`;
}

function transcriptPath(cid: string): string {
  return join(CLI_HOME, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
}

/** agy's USER_INPUT envelope around the submitted payload. */
function userInput(cid: string, payload: string): void {
  const path = transcriptPath(cid);
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, JSON.stringify({
    type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
    content: `<USER_REQUEST>\n${payload}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is now.\n</ADDITIONAL_METADATA>`,
  }) + '\n');
}

function plannerStep(cid: string): void {
  const path = transcriptPath(cid);
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' }) + '\n');
}

/** The result without its deferred probe (a function), for structural asserts. */
function plain(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const { proveConsumed: _probe, settleConsumed: _settle, ...rest } = result as Record<string, unknown>;
  return rest;
}

/** Run the result's deferred consumption probe, as the worker's watcher would. */
function probe(result: unknown): unknown {
  const fn = (result as { proveConsumed?: () => unknown } | undefined)?.proveConsumed;
  return typeof fn === 'function' ? fn() : 'no-probe';
}

function makePty(onEnter: () => void): PtyHandle {
  return {
    write: () => true,
    sendText: () => true,
    sendSpecialKeys: (...keys: string[]) => { if (keys[0] === 'Enter') onEnter(); return true; },
  } as unknown as PtyHandle;
}

/** A managed (non-adopt) pane: buildArgs wires the process-scoped --log-file,
 * which agy fills with `Streaming conversation <id>` once it streams. */
function launch(opts: { resumeCid?: string } = {}) {
  const adapter = createAntigravityAdapter('/usr/local/bin/agy');
  const args = adapter.buildArgs({
    sessionId: `s-${randomUUID()}`,
    resume: !!opts.resumeCid,
    ...(opts.resumeCid ? { resumeSessionId: opts.resumeCid } : {}),
    reattach: false,
  } as any);
  const logPath = args[args.indexOf('--log-file') + 1]!;
  return {
    adapter,
    /** agy writes its log from startup, before any conversation exists. */
    startupLog: () => appendFileSync(logPath, 'I1127 10:00:00.000000 1 x.go:1] Listing conversations\n'),
    stream: (cid: string) => appendFileSync(logPath, `I1127 10:00:00.000000 1 x.go:1] Streaming conversation ${cid}\n`),
  };
}

beforeEach(() => {
  mkdirSync(CLI_HOME, { recursive: true });
  writeFileSync(HISTORY, '');
});

describe('antigravity writeInput — ownership of the submit proof', () => {
  it('proves a fresh first submit from the own conversation transcript even though history has no conversationId', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = '<botmux_routing>first turn</botmux_routing>\nhello';
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content));
      stream(cid);
      userInput(cid, content);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
  });

  it('does not prove a fresh first submit when the write-time conversation is unknowable', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn of a sibling-reused conversation');
    const { adapter, stream } = launch();
    const content = 'fresh launch before agy wrote its log';
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content));
      stream(cid);
      userInput(cid, content);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: cid });
    expect(probe(result)).toBeUndefined();
  });

  it('proves a resumed follow-up whose USER_INPUT lands after the write-time transcript baseline', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    plannerStep(cid);
    const { adapter, stream } = launch({ resumeCid: cid });
    const content = '<session_id>abc</session_id>\nfollow-up';
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      stream(cid);
      userInput(cid, content);
    }), content);
    expect(result).toMatchObject({ submitted: true, cliSessionId: cid, ownershipProven: true });
  });

  it('does not prove a same-text history line submitted by another agy window', async () => {
    const own = randomUUID();
    const foreign = randomUUID();
    userInput(own, 'older turn');
    const { adapter, stream } = launch({ resumeCid: own });
    const content = '<botmux_routing>identical opening across sessions</botmux_routing>';
    const result = await adapter.writeInput(makePty(() => {
      stream(own);
      // The sibling window consumed the identical text into ITS conversation.
      appendFileSync(HISTORY, historyLine(content, foreign));
      userInput(foreign, content);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: own });
    expect(probe(result)).toBeUndefined();
  });

  it('does not count a same-text USER_INPUT that predates this write', async () => {
    const cid = randomUUID();
    const content = '继续';
    userInput(cid, content);
    plannerStep(cid);
    const { adapter, stream } = launch({ resumeCid: cid });
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      stream(cid);
      // Queue mode: Enter is logged, but agy has not fed it to the model yet.
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: cid });
    expect(probe(result)).toBeUndefined();
  });

  it('does not accept a USER_INPUT whose payload only shares the prefix', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    const content = `${'x'.repeat(60)} tail A`;
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      stream(cid);
      userInput(cid, `${'x'.repeat(60)} tail B`);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: cid });
    expect(probe(result)).toBeUndefined();
  });

  it('proves late through the deferred recheck once history and the own USER_INPUT appear', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    const content = 'slow cold start payload';
    const result = await adapter.writeInput(makePty(() => {}), content);
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as { recheck: () => unknown }).recheck;
    expect(recheck()).toBe(false);
    appendFileSync(HISTORY, historyLine(content, cid));
    stream(cid);
    const unproven = recheck();
    expect(plain(unproven)).toEqual({ submitted: true, cliSessionId: cid });
    userInput(cid, content);
    expect(probe(unproven)).toEqual({ cliSessionId: cid });
    expect(recheck()).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
  });

  it('never lets one identical submit take another one\'s USER_INPUT while both are unresolved', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    stream(cid);
    const content = '继续';
    // agy is busy: both Enters are logged, nothing reaches the model yet.
    const first = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content, cid))), content);
    const second = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content, cid))), content);
    expect(plain(first)).toEqual({ submitted: true, cliSessionId: cid });
    expect(plain(second)).toEqual({ submitted: true, cliSessionId: cid });
    // One record appears: it may be either input's (agy can drop a queued one).
    userInput(cid, content);
    expect(probe(second)).toBeUndefined();
    expect(probe(first)).toBeUndefined();
    userInput(cid, content);
    expect(probe(first)).toBeUndefined();
    expect(probe(second)).toBeUndefined();
  });

  it('does not let a later identical submit reuse a record already claimed by an earlier one', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    stream(cid);
    const content = '继续';
    const a1 = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content, cid))), content);
    userInput(cid, content); // a1 dequeued
    expect(probe(a1)).toEqual({ cliSessionId: cid });
    const a2 = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      userInput(cid, content);
    }), content);
    expect(plain(a2)).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
    // a3 is queued: its Enter is logged, agy has not fed it.
    const a3 = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content, cid))), content);
    expect(plain(a3)).toEqual({ submitted: true, cliSessionId: cid });
    expect(probe(a3)).toBeUndefined();
    userInput(cid, content);
    expect(probe(a3)).toEqual({ cliSessionId: cid });
  });

  it('lets an identical submit prove again once the earlier unresolved one\'s turn finished', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    stream(cid);
    const content = '每小时巡检';
    // Dropped by agy (e.g. Esc on the queue); its turn ends without a record.
    const dropped = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content, cid))), content) as any;
    const blocked = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      userInput(cid, content);
    }), content);
    // The record could be the dropped one's: neither may take it.
    expect(plain(blocked)).toEqual({ submitted: true, cliSessionId: cid });
    expect(probe(dropped)).toBeUndefined();
    dropped.settleConsumed();
    expect(probe(dropped)).toBeUndefined();
    // `blocked` was written before that settle, so it stays ambiguous.
    expect(probe(blocked)).toBeUndefined();
    (blocked as any).settleConsumed();
    const next = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      userInput(cid, content);
    }), content);
    expect(plain(next)).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
  });

  it('a settled probe never proves, even when a matching record shows up afterwards', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    stream(cid);
    const content = 'finished without a record';
    const result = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content, cid))), content) as any;
    result.settleConsumed();
    // The pane's user typed the same text by hand after the turn ended.
    userInput(cid, content);
    expect(probe(result)).toBeUndefined();
  });

  it('does not prove a fresh first submit from an older conversation the user resumed into', async () => {
    const old = randomUUID();
    const content = '<botmux_routing>same first turn</botmux_routing>';
    userInput(old, content);
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content));
      // `/resume` in the pane: the log now streams the pre-existing conversation.
      stream(old);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: old });
    expect(probe(result)).toBeUndefined();
  });

  it('does not prove after /new when the user resumes into another conversation before the new one exists', async () => {
    const fresh = randomUUID();
    const other = randomUUID();
    const content = 'same text in another conversation';
    userInput(other, 'older');
    const { adapter, stream } = launch({ resumeCid: fresh });
    stream(fresh); // /new: brain file for `fresh` is created lazily
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, other));
      stream(other);
      userInput(other, content);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: other });
    expect(probe(result)).toBeUndefined();
  });

  it('returns without waiting for a busy agy and proves later through the deferred probe', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    const { adapter, stream } = launch({ resumeCid: cid });
    stream(cid);
    const content = 'type-ahead while agy works';
    let feed: () => void = () => {};
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      // agy feeds it only at its next step, after writeInput has returned.
      feed = () => userInput(cid, content);
    }), content);
    expect(plain(result)).toEqual({ submitted: true, cliSessionId: cid });
    expect(probe(result)).toBeUndefined();
    feed();
    expect(probe(result)).toEqual({ cliSessionId: cid });
  });

  it('keeps watching a fresh submit whose conversation id is not streamed yet', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = 'history lands before the conversation id';
    const first = await adapter.writeInput(makePty(() => appendFileSync(HISTORY, historyLine(content))), content);
    expect(plain(first)).toEqual({ submitted: true });
    expect(probe(first)).toBeUndefined();
    stream(cid);
    userInput(cid, content);
    expect(probe(first)).toEqual({ cliSessionId: cid });
    // The first entry is resolved, so an identical follow-up can prove its own record.
    const second = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      userInput(cid, content);
    }), content);
    expect(plain(second)).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
  });

  it('keeps the deferred recheck probe alive while its conversation id is unknown', async () => {
    const cid = randomUUID();
    const content = 'slow-fresh-recheck';
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const initial = await adapter.writeInput(makePty(() => {}), content);
    expect(initial).toMatchObject({
      submitted: false, proveConsumed: expect.any(Function), settleConsumed: expect.any(Function),
    });
    appendFileSync(HISTORY, historyLine(content));
    const confirmed = (initial as any).recheck();
    expect(plain(confirmed)).toEqual({ submitted: true });
    stream(cid);
    userInput(cid, content);
    expect(probe(confirmed)).toEqual({ cliSessionId: cid });
  });

  it('never proves on an adopted pane without a process-scoped log', async () => {
    const cid = randomUUID();
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    // The worker hands an adopted pane its guessed conversation id via the busy probe.
    adapter.isSessionBusy!({ cliSessionId: cid, getCurrentScreen: () => '' } as any);
    const content = 'adopted pane input';
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(content, cid));
      userInput(cid, content);
    }), content);
    expect((result as { ownershipProven?: boolean } | undefined)?.ownershipProven).toBeUndefined();
  });
});

describe('antigravity writeInput — history display truncated at 8 KiB', () => {
  it('confirms a cold first submit from the full USER_INPUT when the process log started before the write', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = longInputWithSplitCodepoint();
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(HISTORY_DISPLAY_BYTES);
    expect(truncatedDisplay(content).endsWith('�…')).toBe(true);

    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(truncatedDisplay(content)));
      stream(cid);
      userInput(cid, content);
    }), content);
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as { recheck: () => unknown }).recheck;
    expect(plain(recheck())).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
    // A worker may poll again while its activation and warning owners settle.
    expect(plain(recheck())).toEqual({ submitted: true, cliSessionId: cid, ownershipProven: true });
  });

  it('keeps proof eligible when the own cold native stream flushes after writeInput returns', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = longInputWithSplitCodepoint();
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(truncatedDisplay(content)));
      userInput(cid, content);
      // The native stream can flush after the in-band write has returned.
    }), content);
    expect(result).toMatchObject({ submitted: false });

    stream(cid);
    // A return-time CID cutoff would reject this legitimate late stream. The
    // indistinguishable manual-resume boundary is tracked separately in #4478.
    expect(plain((result as { recheck: () => unknown }).recheck())).toEqual({
      submitted: true, cliSessionId: cid, ownershipProven: true,
    });
  });

  it('uses an owned long transcript proof even when the shared history becomes unreadable', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = longInputWithSplitCodepoint();
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(truncatedDisplay(content)));
      stream(cid);
      userInput(cid, content);
    }), content);
    expect(result).toMatchObject({ submitted: false });

    rmSync(HISTORY);
    mkdirSync(HISTORY);
    try {
      expect(plain((result as { recheck: () => unknown }).recheck())).toEqual({
        submitted: true, cliSessionId: cid, ownershipProven: true,
      });
    } finally {
      rmSync(HISTORY, { recursive: true, force: true });
      writeFileSync(HISTORY, '');
    }
  });

  it('confirms a long follow-up from the full USER_INPUT after its existing transcript baseline', async () => {
    const cid = randomUUID();
    userInput(cid, 'older turn');
    plannerStep(cid);
    const { adapter, stream } = launch({ resumeCid: cid });
    const content = `${longInputWithSplitCodepoint()}\n续轮独立正文`;
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(truncatedDisplay(content), cid));
      stream(cid);
      userInput(cid, content);
    }), content);
    expect(result).toMatchObject({ submitted: false });
    expect(plain((result as { recheck: () => unknown }).recheck())).toEqual({
      submitted: true, cliSessionId: cid, ownershipProven: true,
    });
  });

  it('does not let concurrent long inputs with the same 8 KiB prefix claim each other', async () => {
    const own = launch();
    const sibling = launch();
    own.startupLog();
    sibling.startupLog();
    const ownCid = randomUUID();
    const siblingCid = randomUUID();
    const sharedPrefix = '<botmux_routing>same header</botmux_routing>\n' + 'x'.repeat(HISTORY_DISPLAY_BYTES);
    const ownContent = `${sharedPrefix}本会话独立正文`;
    const siblingContent = `${sharedPrefix}兄弟会话不同正文`;
    expect(ownContent.slice(0, 4_096)).toBe(siblingContent.slice(0, 4_096));
    expect(truncatedDisplay(ownContent)).toBe(truncatedDisplay(siblingContent));

    const ownResult = await own.adapter.writeInput(makePty(() => {}), ownContent);
    const siblingResult = await sibling.adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(truncatedDisplay(siblingContent)));
      sibling.stream(siblingCid);
      userInput(siblingCid, siblingContent);
    }), siblingContent);
    own.stream(ownCid);

    expect((ownResult as { recheck: () => unknown }).recheck()).toBe(false);
    expect(plain((siblingResult as { recheck: () => unknown }).recheck())).toEqual({
      submitted: true, cliSessionId: siblingCid, ownershipProven: true,
    });
  });

  it('does not infer ownership when a late log resumes a sibling conversation created after the write', async () => {
    const own = launch();
    const content = longInputWithSplitCodepoint();
    const result = await own.adapter.writeInput(makePty(() => {}), content);
    expect(result).toMatchObject({ submitted: false });

    // The sibling creates and consumes C after our baseline. A later /resume
    // makes C this pane's first and only logged stream, but still does not make
    // the sibling's USER_INPUT ours. Without native input→conversation
    // correlation, the late-log baseline must remain unusable.
    const siblingCid = randomUUID();
    appendFileSync(HISTORY, historyLine(truncatedDisplay(content)));
    userInput(siblingCid, content);
    own.stream(siblingCid);

    expect((result as { recheck: () => unknown }).recheck()).toBe(false);
    expect(probe(result)).toBeUndefined();
  });

  it('stays unconfirmed when neither history nor the own transcript contains the long input', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = longInputWithSplitCodepoint();
    const result = await adapter.writeInput(makePty(() => {
      stream(cid);
      plannerStep(cid);
    }), content);
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as { recheck: () => unknown }).recheck;
    for (let attempt = 0; attempt < 17; attempt++) expect(recheck()).toBe(false);
  });
});

describe('antigravity writeInput — characters agy leaves out of USER_INPUT', () => {
  it('proves ownership when agy dropped a private-use citation marker from the recorded input', async () => {
    // 2026-12-14: a quoted bot message carried U+E201; history.jsonl kept it,
    // USER_INPUT did not, and an 8-minute turn was reported as unconfirmed.
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = `<message_location message_id="om_private_use" placement="thread" root_message_id="om_root" />\n${longInputWithSplitCodepoint()}引用里的错误字符 </quote>`;
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(HISTORY, historyLine(truncatedDisplay(content)));
      stream(cid);
      userInput(cid, content.replace('', ''));
    }), content);
    expect(result).toMatchObject({ submitted: false });
    expect(plain((result as { recheck: () => unknown }).recheck())).toEqual({
      submitted: true, cliSessionId: cid, ownershipProven: true,
    });
  });

  it('does not let a Co-only USER_INPUT claim a dropped submit without the same envelope identity', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const dropped = `${longInputWithSplitCodepoint()}正文尾部`;
    const result = await adapter.writeInput(makePty(() => {}), dropped);
    expect(result).toMatchObject({ submitted: false });
    // An external successor without the dropped input's message_location has
    // the same Co-stripped text. Weak equality alone must never prove owned.
    stream(cid);
    userInput(cid, dropped.replace('', ''));
    expect((result as { recheck: () => unknown }).recheck()).toBe(false);
  });

  it('still refuses a USER_INPUT whose visible text differs', async () => {
    const cid = randomUUID();
    const { adapter, stream, startupLog } = launch();
    startupLog();
    const content = `${longInputWithSplitCodepoint()}原文`;
    const result = await adapter.writeInput(makePty(() => {
      stream(cid);
      userInput(cid, `${longInputWithSplitCodepoint()}改文`);
    }), content);
    expect((result as { recheck: () => unknown }).recheck()).toBe(false);
  });

  it('keeps raw identity exact and isolates Co stripping to the weak hash', async () => {
    const { hashAntigravitySubmittedText, hashAntigravitySubmittedTextWeak } = await import('../src/services/antigravity-transcript.js');
    // U+200D ZWJ joins a family; raw identity preserves all semantic chars.
    const joined = '角色 👨‍👩‍👧 结尾';
    const separate = '角色 👨👩👧 结尾';
    expect(joined).not.toBe(separate);
    expect(hashAntigravitySubmittedText(joined)).not.toBe(hashAntigravitySubmittedText(separate));
    // Co-only differences remain distinct in the raw identity. Only the
    // explicitly weak comparison may equate them, never the primary hash.
    expect(hashAntigravitySubmittedText('引用结尾'))
      .not.toBe(hashAntigravitySubmittedText('引用结尾'));
    expect(hashAntigravitySubmittedTextWeak('引用结尾'))
      .toBe(hashAntigravitySubmittedTextWeak('引用结尾'));
  });
});

describe('antigravity writeInput — truncated display in a pane-private history', () => {
  function launchPrivate() {
    const stateDir = mkdtempSync(join(home, 'agy-private-state-'));
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    adapter.buildArgs({
      sessionId: `s-${randomUUID()}`,
      resume: false,
      reattach: false,
      antigravityStateName: `antigravity-cli/botmux-terminal/${randomUUID()}`,
      antigravityStateDir: stateDir,
    } as any);
    const history = join(stateDir, 'history.jsonl');
    writeFileSync(history, '');
    return { adapter, history, stateDir };
  }

  /** Write this submit's own full USER_INPUT into the private brain transcript. */
  function privateUserInput(stateDir: string, cid: string, payload: string): void {
    const path = join(stateDir, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    mkdirSync(join(path, '..'), { recursive: true });
    appendFileSync(path, JSON.stringify({
      type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      content: `<USER_REQUEST>\n${payload}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    }) + '\n');
  }

  it('confirms a long input in-band from its truncated head plus owned USER_INPUT', async () => {
    const { adapter, history, stateDir } = launchPrivate();
    const cid = randomUUID();
    adapter.isSessionBusy?.({ cliSessionId: cid } as any);
    const content = longInputWithSplitCodepoint();
    expect(truncatedDisplay(content).endsWith('�…')).toBe(true);
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(history, historyLine(truncatedDisplay(content), cid));
      privateUserInput(stateDir, cid, content);
    }), content);
    expect(result).toMatchObject({ submitted: true, ownershipProven: true, cliSessionId: cid });
  });

  it('accepts the widest display Go can produce (three replaced bytes of a cut 4-byte character)', async () => {
    const { adapter, history, stateDir } = launchPrivate();
    const cid = randomUUID();
    adapter.isSessionBusy?.({ cliSessionId: cid } as any);
    const header = '<botmux_routing>emoji boundary</botmux_routing>\n';
    // The 4-byte emoji starts at byte 8,189, so 8,192 keeps three of its bytes.
    const content = `${header}${'x'.repeat(HISTORY_DISPLAY_BYTES - 3 - Buffer.byteLength(header))}😀 tail`;
    const head = Buffer.from(content, 'utf8').subarray(0, HISTORY_DISPLAY_BYTES - 3).toString('utf8');
    const display = `${head}���…`;
    expect(Buffer.byteLength(display, 'utf8')).toBe(8_201);
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(history, historyLine(display, cid));
      privateUserInput(stateDir, cid, content);
    }), content);
    expect(result).toMatchObject({ submitted: true, ownershipProven: true });
  });

  it('does not confirm from a truncated head recorded for another conversation', async () => {
    const { adapter, history, stateDir } = launchPrivate();
    const ownCid = randomUUID();
    // The worker reports the pane's conversation through the busy probe.
    adapter.isSessionBusy?.({ cliSessionId: ownCid } as any);
    const content = longInputWithSplitCodepoint();
    const foreignContent = `${longInputWithSplitCodepoint()}\n另一条完全不同的外部会话正文`;
    const foreign = await adapter.writeInput(makePty(() => {
      appendFileSync(history, historyLine(truncatedDisplay(foreignContent), randomUUID()));
    }), foreignContent);
    expect(foreign).toMatchObject({ submitted: false });
    const own = await adapter.writeInput(makePty(() => {
      appendFileSync(history, historyLine(truncatedDisplay(content), ownCid.toUpperCase()));
      privateUserInput(stateDir, ownCid, content);
    }), content);
    expect(own).toMatchObject({ submitted: true, ownershipProven: true });
  });

  it('does not confirm from a display that is not at the truncation limit', async () => {
    const { adapter, history } = launchPrivate();
    const content = longInputWithSplitCodepoint();
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(history, historyLine(`${content.slice(0, 4_000)}…`));
    }), content);
    expect(result).toMatchObject({ submitted: false });
  });

  it('does not acknowledge a dropped submit in-band from a same-prefix successor line during the poll', async () => {
    // A is swallowed; B's distinct truncated line (same 8 KiB head) lands while
    // A's 3.2s poll is still running. The in-band path must not return success
    // without A's own USER_INPUT; it arms the deferred recheck instead.
    const { adapter, history, stateDir } = launchPrivate();
    const cid = randomUUID();
    adapter.isSessionBusy?.({ cliSessionId: cid } as any);
    const sharedPrefix = `<botmux_routing>same large group context</botmux_routing>\n${'共同上下文内容'.repeat(400)}`;
    const dropped = `${sharedPrefix}\n第一个独有问题：评估方案甲的风险AAA`;
    const successor = `${sharedPrefix}\n第二个独有问题：评估方案乙的收益BBB`;
    const result = await adapter.writeInput(makePty(() => {
      appendFileSync(history, historyLine(truncatedDisplay(successor), cid));
    }), dropped);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as { recheck?: unknown }).recheck).toBe('function');
    // The successor's line still cannot claim A at the deferred recheck.
    expect((result as { recheck: () => unknown }).recheck()).toBe(false);
    // Once A's own full-text USER_INPUT exists, the recheck proves ownership.
    privateUserInput(stateDir, cid, dropped);
    expect(plain((result as { recheck: () => unknown }).recheck())).toEqual({
      submitted: true, cliSessionId: cid, ownershipProven: true,
    });
  });

  it('does not let a later same-conversation input sharing the 8 KiB head claim a dropped submit', async () => {
    // Two distinct long prompts in ONE private history can share the first
    // 8 KiB (large stable group-context/envelope prefix). A swallowed first
    // submit must not be acknowledged from the successor's truncated line, or
    // the unconfirmed warning is suppressed and the message is lost.
    const { adapter, history, stateDir } = launchPrivate();
    const cid = randomUUID();
    adapter.isSessionBusy?.({ cliSessionId: cid } as any);
    const sharedPrefix = `<botmux_routing>same large group context</botmux_routing>\n${'共同上下文内容'.repeat(400)}`;
    const dropped = `${sharedPrefix}\n第一个独有问题：评估方案甲的风险AAA`;
    const successor = `${sharedPrefix}\n第二个独有问题：评估方案乙的收益BBB`;
    expect(Buffer.byteLength(dropped, 'utf8')).toBeGreaterThan(HISTORY_DISPLAY_BYTES);
    expect(Buffer.from(dropped, 'utf8').subarray(0, HISTORY_DISPLAY_BYTES - 4))
      .toEqual(Buffer.from(successor, 'utf8').subarray(0, HISTORY_DISPLAY_BYTES - 4));

    // A's Enter is swallowed: its own line is never appended.
    const a = await adapter.writeInput(makePty(() => {}), dropped);
    expect(a).toMatchObject({ submitted: false });
    // Later distinct input B is accepted in the same conversation.
    appendFileSync(history, historyLine(truncatedDisplay(successor), cid));
    expect((a as { recheck: () => unknown }).recheck()).toBe(false);

    // Positive control: A's own full-text USER_INPUT proves A regardless of B's line.
    const brainTranscript = join(stateDir, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    mkdirSync(join(brainTranscript, '..'), { recursive: true });
    appendFileSync(brainTranscript, JSON.stringify({
      type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      content: `<USER_REQUEST>\n${dropped}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    }) + '\n');
    expect(plain((a as { recheck: () => unknown }).recheck())).toEqual({
      submitted: true, cliSessionId: cid, ownershipProven: true,
    });
  });
});
