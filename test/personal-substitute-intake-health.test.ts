import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  boundedDelivery,
  CredentialBackoff,
  FailingDeliveries,
  PersonalSubstituteIntakeWatch,
  PersonalSubstituteUnansweredAlerts,
  type PersonalSubstituteIntakeSource,
  type PersonalSubstituteIntakeState,
} from '../src/core/personal-substitute-intake-health.js';

const MINUTE = 60_000;
const OK: PersonalSubstituteIntakeState = { state: 'ok' };
const WORKING: PersonalSubstituteIntakeState = { state: 'working' };
const DOWN: PersonalSubstituteIntakeState = { state: 'stalled', problem: 'provider' };
const UNAUTHORIZED: PersonalSubstituteIntakeState = { state: 'stalled', problem: 'authorization' };
const directories: string[] = [];

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'botmux-intake-'));
  directories.push(value);
  return value;
}

function fixture() {
  const dataDir = directory();
  const sent: Array<{ key: string; content: string }> = [];
  const attempts: string[] = [];
  const state = { now: Date.parse('2026-12-29T08:00:00.000Z'), sendable: true };
  const create = (customNotify?: (content: string, key: string) => Promise<unknown>) => new PersonalSubstituteIntakeWatch({
    larkAppId: 'cli_target', dataDir, locale: () => 'zh', now: () => state.now,
    notify: async (content, key) => {
      if (customNotify) { await customNotify(content, key); return; }
      attempts.push(key);
      if (!state.sendable) throw new Error('offline');
      sent.push({ key, content });
    },
  });
  /** Let time pass while the given sources keep reporting the same thing. */
  const pass = async (
    watch: PersonalSubstituteIntakeWatch, minutes: number,
    reports: Partial<Record<PersonalSubstituteIntakeSource, PersonalSubstituteIntakeState>>,
  ) => {
    for (let step = 0; step < minutes * 2; step += 1) {
      for (const [source, report] of Object.entries(reports)) watch.note(source as PersonalSubstituteIntakeSource, report);
      state.now += MINUTE / 2;
      await watch.check();
    }
  };
  return { dataDir, state, sent, attempts, create, pass };
}

describe('AI Twin intake watch', () => {
  it('tells the owner once about a lasting outage and once when it is over', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 30, { group: OK, p2p: OK });
    expect(sent).toHaveLength(0);
    await pass(watch, 60, { group: DOWN, p2p: OK });
    expect(sent).toHaveLength(1);
    await pass(watch, 60, { group: OK, p2p: OK });
    expect(sent).toHaveLength(2);
    expect(sent[1].content).not.toBe(sent[0].content);
    await pass(watch, 60, { group: DOWN, p2p: OK });
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(notice => notice.key)).size).toBe(3);
  });

  it('reports sources that fail together in one notice', async () => {
    const { sent, create, pass } = fixture();
    await pass(create(), 30, { group: DOWN, p2p: DOWN });
    expect(sent).toHaveLength(1);
  });

  it('stays quiet about interruptions that end by themselves', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    for (let round = 0; round < 10; round += 1) {
      await pass(watch, 3, { plugin: DOWN });
      await pass(watch, 1, { plugin: OK });
    }
    expect(sent).toHaveLength(0);
  });

  it('does not announce recovery until it lasts', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 20, { plugin: DOWN });
    for (let round = 0; round < 5; round += 1) {
      await pass(watch, 2, { plugin: OK });
      await pass(watch, 10, { plugin: DOWN });
    }
    expect(sent).toHaveLength(1);
  });

  it('does not repeat itself when the daemon restarts during an outage, and still reports the recovery', async () => {
    const { sent, create, pass } = fixture();
    await pass(create(), 20, { group: DOWN });
    await pass(create(), 20, { group: DOWN });
    expect(sent).toHaveLength(1);
    await pass(create(), 20, { group: OK });
    expect(sent).toHaveLength(2);
    await pass(create(), 20, { group: OK });
    expect(sent).toHaveLength(2);
  });

  it('notices a reader that stopped reporting altogether', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 5, { group: OK, p2p: OK });
    await pass(watch, 30, { p2p: OK });
    expect(sent).toHaveLength(1);
  });

  it('notices a reader that hangs in its very first round', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    watch.note('group', WORKING);
    await pass(watch, 30, {});
    expect(sent).toHaveLength(1);
  });

  it('does not take a long round for a hanging one while messages are being handled', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 5, { group: OK });
    for (let message = 0; message < 10; message += 1) {
      watch.note('group', WORKING);
      await pass(watch, 4, {});
    }
    expect(sent).toHaveLength(0);
  });

  it('does not take work without a result for a recovery', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 20, { group: DOWN });
    await pass(watch, 60, { group: WORKING });
    await pass(create(), 60, { group: WORKING });
    expect(sent).toHaveLength(1);
  });

  it('announces a reader that only reports now and then once, not every time', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    for (let round = 0; round < 10; round += 1) {
      watch.note('group', OK);
      await pass(watch, 12, {});
    }
    expect(sent).toHaveLength(1);
    await pass(watch, 10, { group: OK });
    expect(sent).toHaveLength(2);
  });

  it('tells the owner when the same outage turns out to need something else', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 20, { group: DOWN });
    await pass(watch, 2, { group: UNAUTHORIZED });
    expect(sent).toHaveLength(1);
    await pass(watch, 20, { group: UNAUTHORIZED });
    expect(sent).toHaveLength(2);
    for (let round = 0; round < 5; round += 1) {
      await pass(watch, 20, { group: DOWN });
      await pass(watch, 20, { group: UNAUTHORIZED });
    }
    await pass(create(), 20, { group: UNAUTHORIZED });
    expect(sent).toHaveLength(2);
  });

  it('reports an outage afterwards when the notice could not be sent during it', async () => {
    const { state, sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 5, { group: OK, p2p: OK });
    state.sendable = false;
    await pass(watch, 60, { group: DOWN, p2p: OK });
    await pass(watch, 60, { p2p: OK });
    state.sendable = true;
    await pass(watch, 60, { group: OK, p2p: OK });
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('120');
    await pass(watch, 60, { group: DOWN, p2p: OK });
    await pass(watch, 60, { group: OK, p2p: OK });
    expect(sent).toHaveLength(3);
  });

  it('does not mistake a suspended machine or a changed clock for an outage', async () => {
    const { state, sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 5, { group: OK });
    for (const jump of [8 * 60 * MINUTE, -2 * 60 * MINUTE]) {
      state.now += jump;
      await watch.check();
      await pass(watch, 5, { group: OK });
    }
    expect(sent).toHaveLength(0);
  });

  it('still notices an outage after the clock was set back', async () => {
    const { state, sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 1, { group: DOWN });
    state.now -= 2 * 60 * MINUTE;
    await pass(watch, 20, { group: DOWN });
    expect(sent).toHaveLength(1);
  });

  it('does not let a persisted future outage timestamp suppress alerts after an in-process clock rollback', async () => {
    const { state, sent, create, pass } = fixture();
    const watch = create();
    state.sendable = false;
    await pass(watch, 6, { group: DOWN });
    state.now -= 60 * MINUTE;
    state.sendable = true;
    await pass(watch, 6, { group: DOWN });
    expect(sent).toHaveLength(1);
  });

  it('does not let a persisted future outage timestamp suppress alerts after a restart', async () => {
    const { state, sent, create, pass } = fixture();
    state.sendable = false;
    await pass(create(), 6, { group: DOWN });
    state.now -= 60 * MINUTE;
    state.sendable = true;
    await pass(create(), 6, { group: DOWN });
    expect(sent).toHaveLength(1);
  });

  it('sends a notice that did not get through again under the same key', async () => {
    const { state, sent, attempts, create, pass } = fixture();
    const watch = create();
    state.sendable = false;
    await pass(watch, 20, { group: DOWN });
    expect(attempts.length).toBeGreaterThan(1);
    state.sendable = true;
    await pass(watch, 20, { group: DOWN });
    expect(sent).toHaveLength(1);
    expect(new Set(attempts)).toEqual(new Set([sent[0].key]));
    await pass(watch, 60, { group: OK });
    expect(sent).toHaveLength(2);
  });

  it('persists an in-flight outage before restart so recovery can still be reported', async () => {
    const { state, sent, create, pass } = fixture();
    const interrupted = create(async () => new Promise<void>(() => {}));
    interrupted.note('group', DOWN);
    state.now += 5 * MINUTE;
    void interrupted.check();
    interrupted.stop();
    state.sendable = true;
    await pass(create(), 6, { group: OK });
    expect(sent).toHaveLength(1);
  });

  it('keeps the original notification identity when an in-flight outage retries after restart', async () => {
    const { state, create } = fixture();
    const attempts: string[] = [];
    const interrupted = create(async (_content, key) => {
      attempts.push(key);
      return new Promise<void>(() => {});
    });
    interrupted.note('group', DOWN);
    state.now += 5 * MINUTE;
    void interrupted.check();
    interrupted.stop();
    const restarted = create(async (_content, key) => { attempts.push(key); });
    restarted.note('group', DOWN);
    await restarted.check();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
  });

  it('persists an outage whose notice never got through so recovery can still be reported after a restart', async () => {
    const { state, sent, create, pass } = fixture();
    state.sendable = false;
    await pass(create(), 6, { group: DOWN });
    state.sendable = true;
    await pass(create(), 6, { group: OK });
    expect(sent).toHaveLength(1);
    // A second restart must not replay the completed recovery summary.
    await pass(create(), 6, { group: OK });
    expect(sent).toHaveLength(1);
  });

  it('does not acknowledge changed outage content under an earlier idempotency key', async () => {
    const { state, create } = fixture();
    const delivered = new Map<string, string>();
    const attempts: string[] = [];
    let uncertain = true;
    const watch = create(async (content, key) => {
      attempts.push(key);
      if (delivered.has(key)) return;
      delivered.set(key, content);
      if (uncertain) { uncertain = false; throw new Error('response lost after commit'); }
    });
    watch.note('plugin', DOWN);
    state.now += 5 * MINUTE;
    await watch.check();
    watch.note('plugin', UNAUTHORIZED);
    state.now += 5 * MINUTE;
    await watch.check();
    expect(delivered.size).toBe(2);
    expect(new Set(attempts).size).toBe(2);
    expect(new Set(delivered.values()).size).toBe(2);
  });

  it('does not resurrect a cleared announcement when a source is disabled during notification', async () => {
    const { state, sent, attempts, create, pass } = fixture();
    let releaseFirst: (() => void) | undefined;
    let first = true;
    const watch = create(async (content, key) => {
      attempts.push(key);
      if (!first) { sent.push({ content, key }); return; }
      first = false;
      await new Promise<void>(resolve => {
        releaseFirst = () => { sent.push({ content, key }); resolve(); };
      });
    });
    watch.note('plugin', DOWN);
    state.now += 5 * MINUTE;
    const notifying = watch.check();
    expect(attempts).toHaveLength(1);
    watch.note('plugin', { state: 'off' });
    releaseFirst!();
    await notifying;
    state.now += 60 * MINUTE;
    await watch.check();
    watch.note('plugin', WORKING);
    await pass(watch, 5, { plugin: DOWN });
    expect(sent).toHaveLength(2);
    expect(new Set(attempts).size).toBe(2);
  });

  it('does not commit a late failure into a source that was immediately reenabled', async () => {
    const { state, sent, attempts, create, pass } = fixture();
    let releaseFirst: (() => void) | undefined;
    let first = true;
    const watch = create(async (content, key) => {
      attempts.push(key);
      if (!first) { sent.push({ content, key }); return; }
      first = false;
      await new Promise<void>((_resolve, reject) => {
        releaseFirst = () => reject(new Error('offline'));
      });
    });
    watch.note('plugin', DOWN);
    state.now += 5 * MINUTE;
    const notifying = watch.check();
    watch.note('plugin', { state: 'off' });
    watch.note('plugin', WORKING);
    releaseFirst!();
    await notifying;
    await pass(watch, 6, { plugin: OK });
    expect(sent).toHaveLength(0);
  });

  it('persists clearing an untold outage when a source is switched off', async () => {
    const { state, sent, create, pass } = fixture();
    const watch = create();
    state.sendable = false;
    await pass(watch, 6, { plugin: DOWN });
    watch.note('plugin', { state: 'off' });
    state.sendable = true;
    await pass(create(), 6, { plugin: OK });
    expect(sent).toHaveLength(0);
  });

  it('reads the legacy top-level announced map without repeating an outage', async () => {
    const { sent, create, pass, dataDir } = fixture();
    const directory = join(dataDir, '.personal-substitute-alerts');
    const name = createHash('sha256').update('cli_target').digest('hex');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name}.intake.json`), JSON.stringify({ group: ['provider'] }));
    await pass(create(), 20, { group: DOWN });
    expect(sent).toHaveLength(0);
  });

  it('has nothing to say about a source that was switched off', async () => {
    const { sent, create, pass } = fixture();
    const watch = create();
    await pass(watch, 4, { plugin: DOWN });
    await pass(watch, 1, { plugin: { state: 'off' } });
    await pass(watch, 60, {});
    expect(sent).toHaveLength(0);
  });
});

describe('refused credentials', () => {
  it('are tried again after growing pauses, and start over once they worked or changed', () => {
    const backoff = new CredentialBackoff();
    const pause = (key: string, now: number) => {
      backoff.refuse(key, now);
      let wait = 0;
      while (backoff.blocks(key, now + wait)) wait += 1_000;
      return wait;
    };
    const pauses = Array.from({ length: 12 }, (_, index) => pause('first', index * 60 * MINUTE));
    expect(pauses[0]).toBeGreaterThan(0);
    expect(pauses[3]).toBeGreaterThan(pauses[0]);
    expect(pauses[11]).toBeLessThanOrEqual(10 * MINUTE);
    backoff.accept();
    expect(pause('first', 0)).toBe(pauses[0]);
    pause('first', 0);
    expect(backoff.blocks('renewed', 0)).toBe(false);
    expect(pause('renewed', 0)).toBe(pauses[0]);
  });

  it('do not wait for a clock that was set back', () => {
    const backoff = new CredentialBackoff();
    backoff.refuse('first', 120 * MINUTE);
    expect(backoff.blocks('first', 60 * MINUTE)).toBe(false);
  });
});

describe('undeliverable questions', () => {
  it('gives up only after enough time and enough attempts, and reports it once', () => {
    const reported: string[] = [];
    const failing = new FailingDeliveries(5 * MINUTE, question => { reported.push(question.messageId); });
    const fail = (messageId: string, now: number) => failing.giveUp({ messageId, reason: 'broken' }, now);
    // Many quick attempts are still one short interruption.
    for (let attempt = 0; attempt < 20; attempt += 1) expect(fail('om_busy', attempt * 1_000)).toBe(false);
    // One long gap is not evidence that it cannot work.
    expect(fail('om_rare', 0)).toBe(false);
    expect(fail('om_rare', 60 * MINUTE)).toBe(false);
    expect(reported).toEqual([]);
    expect(fail('om_rare', 61 * MINUTE)).toBe(true);
    expect(fail('om_rare', 62 * MINUTE)).toBe(true);
    expect(reported).toEqual(['om_rare']);
  });

  it('tracks distinct event identities independently when their message ids collide', () => {
    const reported: string[] = [];
    const failing = new FailingDeliveries(MINUTE, question => { reported.push(question.eventId ?? question.messageId); });
    const first = { messageId: '9007199254740991', eventId: 'event-a', reason: 'broken-a' };
    const second = { messageId: '9007199254740991', eventId: 'event-b', reason: 'broken-b' };
    expect(failing.giveUp(first, 0)).toBe(false);
    expect(failing.giveUp(first, 1_000)).toBe(false);
    expect(failing.giveUp(first, 61_000)).toBe(true);
    expect(failing.giveUp(second, 61_000)).toBe(false);
    expect(failing.giveUp(second, 62_000)).toBe(false);
    expect(failing.giveUp(second, 122_000)).toBe(true);
    expect(reported).toEqual(['event-a', 'event-b']);
  });

  it('restarts a pending failure window after a clock rollback without reviving terminal outcomes', () => {
    const reported: string[] = [];
    const failing = new FailingDeliveries(5 * MINUTE, question => { reported.push(question.messageId); });
    const question = { messageId: 'om_clock', eventId: 'event-clock', reason: 'broken' };
    const noon = Date.parse('2027-01-01T12:00:00.000Z');
    expect(failing.giveUp(question, noon)).toBe(false);
    expect(failing.giveUp(question, noon + 1_000)).toBe(false);
    const rolledBack = noon - 60 * MINUTE;
    expect(failing.giveUp(question, rolledBack)).toBe(false);
    expect(failing.giveUp(question, rolledBack + 2 * MINUTE)).toBe(false);
    expect(failing.giveUp(question, rolledBack + 5 * MINUTE)).toBe(true);
    expect(reported).toEqual(['om_clock']);
    expect(failing.giveUp(question, rolledBack - 60 * MINUTE)).toBe(true);
    expect(reported).toEqual(['om_clock']);
  });

  it('bounds a delivery that never returns and passes every other outcome through', async () => {
    const hang = () => new Promise<never>(() => {});
    await expect(boundedDelivery(hang, undefined, 5)).rejects.toThrow('delivery_timeout');
    const controller = new AbortController();
    const aborted = boundedDelivery(hang, controller.signal, 60_000);
    controller.abort();
    await expect(aborted).rejects.toThrow('delivery_aborted');
    let started = false;
    await expect(boundedDelivery(async () => { started = true; }, controller.signal)).rejects.toThrow('delivery_aborted');
    expect(started).toBe(false);
    await expect(boundedDelivery(async () => 'done')).resolves.toBe('done');
    await expect(boundedDelivery(async () => { throw new Error('refused'); })).rejects.toThrow('refused');
  });
});

describe('notices about skipped questions', () => {
  function alerts(dataDir = directory()) {
    const sent: Array<{ content: string; key: string }> = [];
    const attempts: string[] = [];
    const state = { sendable: true };
    const create = (intervalMs = 30) => new PersonalSubstituteUnansweredAlerts({
      larkAppId: 'cli_target', dataDir, botName: () => 'Twin', locale: () => 'zh', batchMs: 1, intervalMs,
      notify: async (content, key) => {
        attempts.push(content);
        if (!state.sendable) throw new Error('offline');
        sent.push({ content, key });
      },
    });
    /** How many questions the owner was told about, over all notices. */
    const told = () => sent.reduce((sum, { content }) => sum + Number(/(\d+) 条/.exec(content)?.[1]), 0);
    return { sent, attempts, state, create, told };
  }
  const question = (index: number) => ({ messageId: `om_${index}`, chatName: 'Fixture Chat', reason: `fixture_reason_${index}` });
  const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 4_000, interval: 5 });

  it('name the chat and the reason', async () => {
    const run = alerts();
    const notices = run.create();
    notices.report(question(1));
    await eventually(() => expect(run.sent).toHaveLength(1));
    notices.dispose();
    expect(run.sent[0].content).toContain('Fixture Chat');
    expect(run.sent[0].content).toContain('fixture_reason_1');
  });

  it('count every question, including those skipped while the last notice was recent', async () => {
    const run = alerts();
    const notices = run.create();
    for (let index = 0; index < 12; index += 1) {
      notices.report(question(index));
      notices.report(question(index));
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await eventually(() => expect(run.told()).toBe(12));
    await new Promise(resolve => setTimeout(resolve, 80));
    notices.dispose();
    expect(run.told()).toBe(12);
    expect(run.sent.length).toBeLessThan(6);
    expect(new Set(run.sent.map(notice => notice.key)).size).toBe(run.sent.length);
  });

  it('include a question that is skipped while a notice is being sent', async () => {
    const counts: number[] = [];
    const notices = new PersonalSubstituteUnansweredAlerts({
      larkAppId: 'cli_target', dataDir: directory(), botName: () => 'Twin', locale: () => 'zh', batchMs: 1, intervalMs: 5,
      notify: async content => {
        if (counts.length === 0) notices.report(question(2));
        counts.push(Number(/(\d+) 条/.exec(content)?.[1]));
      },
    });
    notices.report(question(1));
    await eventually(() => expect(counts).toEqual([1, 1]));
    notices.dispose();
  });

  it('are sent later when they could not be sent', async () => {
    const run = alerts();
    run.state.sendable = false;
    const notices = run.create();
    notices.report(question(1));
    await eventually(() => expect(run.attempts.length).toBeGreaterThan(1));
    run.state.sendable = true;
    await eventually(() => expect(run.told()).toBe(1));
    notices.dispose();
  });

  it('keep distinct events with one message id in the persisted waiting batch', async () => {
    const run = alerts();
    const first = run.create(60_000);
    first.report({ ...question(7), eventId: 'event-a' });
    first.report({ ...question(7), eventId: 'event-b' });
    first.dispose();
    const second = run.create();
    second.start();
    await eventually(() => expect(run.told()).toBe(2));
    second.dispose();
    expect(run.sent).toHaveLength(1);
  });

  it('use event identity in notification idempotency keys', async () => {
    const run = alerts();
    const notices = run.create(1);
    notices.report({ ...question(8), eventId: 'event-a' });
    await eventually(() => expect(run.told()).toBe(1));
    notices.report({ ...question(8), eventId: 'event-b' });
    await eventually(() => expect(run.told()).toBe(2));
    notices.dispose();
    expect(new Set(run.sent.map(notice => notice.key)).size).toBe(2);
  });

  it('survive a restart, and do not come sooner because of it', async () => {
    const run = alerts();
    const first = run.create(60_000);
    first.report(question(1));
    await eventually(() => expect(run.told()).toBe(1));
    first.report(question(2));
    first.dispose();
    const second = run.create(60_000);
    second.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    second.dispose();
    expect(run.told()).toBe(1);
    const third = run.create();
    third.start();
    await eventually(() => expect(run.told()).toBe(2));
    third.dispose();
  });
});
