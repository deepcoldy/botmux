import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { fixture, rows, interruptionNote, interruptionNotices, modelOrderNoticeFragment, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model capacity recovery real Worker and PTY", () => {
  it('resumes exact native history through exhaustion, then runs the next input on the preferred model', async () => {
    // Composer repaint precedes the authoritative terminal by 2.4s (2x scaled
    // queueTimeoutMs). A follow-up stamped while capacity owns the pane must
    // survive that gap and still be submitted as its own turn after reset.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 2_400, 0, false, true);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    // Arrives during the queue: stays a distinct turn through both restarts.
    // A receipt on disk precedes the PTY redraw; require a visible queue frame.
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1590')), 'first model capacity viewport');
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('均持续排队')), 'exhaustion', 55_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    for (const launch of rows(f.launches)) {
      expect(launch.args[0]).toBe('resume');
      expect(launch.args.at(-1)).toBe(f.nativeId);
    }
    const notices = f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队')).length;
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(3);
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队'))).toHaveLength(notices);
    writeFileSync(f.release, 'go');
    // The preferred-model relaunch (4th launch row) and the re-submission are
    // written by different steps; waiting on the submission alone races the
    // launch record under load (the row can land seconds later). Wait for
    // both durabilities, with model attribution inside the predicate: an input
    // consumed by the pre-switch 'last' process can never satisfy this, so a
    // real misroute fails by timeout instead of flaking on the launch assert.
    await f.wait(() => {
      const nextSubmissions = rows(f.submissions).filter(row => row.text.startsWith('next ask'));
      return rows(f.launches).length === 4
        && nextSubmissions.length === 1
        && nextSubmissions[0]!.model === 'core';
    }, 'next ask relaunched on the preferred model after reset', 50_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toEqual([expect.objectContaining({ model: 'core' })]);
    expect(interruptionNotices(f.messages)).toHaveLength(0);
    await new Promise(resolveWait => setTimeout(resolveWait, 600));
    writeFileSync(f.crash, '1');
    await f.wait(() => f.messages.some(message => message.type === 'claude_exit'), 'preferred successor crash');
    f.child.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await f.wait(() => interruptionNotices(f.messages).length === 1, 'ordinary interruption after idle model reset');
    await f.wait(() => rows(f.submissions).length === 5, 'preferred successor restart continuation');
    expect(interruptionNotices(f.messages)[0]).toMatchObject({ turnId: 'om_next' });
    expect(rows(f.submissions)[4].text).toContain(interruptionNote());
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core', 'core']);
    expect(rows(f.submissions).filter(row => row.text.includes('next ask'))).toHaveLength(1);
  }, 100_000);
  it('keeps a follow-up arriving after exhaustion (but before the terminal) out of the degraded pane', async () => {
    // Both queue-walk-off branches clear queueSinceMs at the moment of
    // exhaustion, while the pane is STILL parked on the last fallback model
    // and the predecessor turn owns it. A follow-up arriving here must be
    // tagged from the latched exhausted state plus the live queued pane — not
    // type-ahead written into "last". Composer still precedes the terminal.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 2_400);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1590')), 'first model capacity viewport');
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('均持续排队')), 'exhaustion', 55_000);
    // Only now does the follow-up arrive: exhausted latch is set, queueSinceMs
    // is cleared, but the live pane still shows the queue at the last model.
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    const notices = f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队')).length;
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(3);
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes('均持续排队'))).toHaveLength(notices);
    writeFileSync(f.release, 'go');
    await f.wait(() => {
      const nextSubmissions = rows(f.submissions).filter(row => row.text.startsWith('next ask'));
      return rows(f.launches).length === 4
        && nextSubmissions.length === 1
        && nextSubmissions[0]!.model === 'core';
    }, 'next ask relaunched on the preferred model, never written to the fallback pane', 50_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toEqual([expect.objectContaining({ model: 'core' })]);
  }, 100_000);
  it('holds a follow-up stamped before the capacity latch until the preferred reset', async () => {
    // The follow-up arrives right after the submit, before any screen tick
    // has seen the queue, so nothing tags it to wait behind the active turn.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 2_400);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('均持续排队')), 'exhaustion', 55_000);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    writeFileSync(f.release, 'go');
    await f.wait(() => {
      const nextSubmissions = rows(f.submissions).filter(row => row.text.startsWith('next ask'));
      return rows(f.launches).length === 4
        && nextSubmissions.length === 1
        && nextSubmissions[0]!.model === 'core';
    }, 'next ask relaunched on the preferred model, never typed into the fallback pane', 50_000);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'core']);
  }, 100_000);
  it('writes a redelivered turn on an exhausted fallback model restored at idle', async () => {
    // The entry check keeps a redelivered turn on the current model. The
    // preferred-reset hold must not re-queue it: the idle composer that
    // admitted it never draws another ready edge.
    const f = await fixture(true, false, true, undefined, false, undefined, false, undefined, 0, 0, false, false,
      undefined, undefined, undefined, false, true);
    writeFileSync(f.release, 'go');
    f.child.send({ type: 'message', content: 'redelivered ask', turnId: 'om_redo', dispatchAttempt: 1 } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).some(row => row.text.startsWith('redelivered ask')), 'redelivered turn written');
    expect(rows(f.launches).map(row => row.model)).toEqual(['last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('redelivered ask')))
      .toEqual([expect.objectContaining({ model: 'last' })]);
  }, 60_000);});
