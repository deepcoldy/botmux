import { expect, it } from 'vitest';
import {
  invalidateVcMeetingRestoreCatchUpFlight, scheduleVcMeetingRestoreCatchUpFlight,
} from '../src/vc-agent/restore-catchup-flight.js';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

it('runs one current generation and publishes a valid completion', async () => {
  const session = {};
  const pending = deferred<string>();
  const events: string[] = [];
  let fetches = 0;
  const input = {
    meetingId: 'meeting-a', transportRevision: 'hosted-a', isCurrent: () => true,
    fetch: () => { fetches++; return pending.promise; },
    apply: (result: string) => { events.push(`apply:${result}`); return true; },
    complete: (ready: boolean) => events.push(`complete:${ready}`),
    fail: () => events.push('fail'), schedule: () => events.push('schedule'),
  };
  scheduleVcMeetingRestoreCatchUpFlight(session, input);
  scheduleVcMeetingRestoreCatchUpFlight(session, input);
  expect(fetches).toBe(1);
  pending.resolve('result');
  await settle();
  expect(events).toEqual(['apply:result', 'complete:true', 'schedule']);
});

it.each(['success', 'failure'] as const)('drops a %s after direct recovery invalidates the hosted flight', async outcome => {
  const session = {};
  const pending = deferred<string>();
  const events: string[] = [];
  scheduleVcMeetingRestoreCatchUpFlight(session, {
    meetingId: 'meeting-a', transportRevision: 'hosted-a', isCurrent: () => true,
    fetch: () => pending.promise,
    apply: () => { events.push('apply'); return true; },
    complete: () => events.push('complete'), fail: () => events.push('fail'), schedule: () => events.push('schedule'),
  });
  invalidateVcMeetingRestoreCatchUpFlight(session);
  if (outcome === 'success') pending.resolve('stale');
  else pending.reject(new Error('stale failure'));
  await settle();
  expect(events).toEqual([]);
});

it.each(['success', 'failure'] as const)('drops a %s after its meeting becomes stale', async outcome => {
  const session = {};
  const pending = deferred<string>();
  const events: string[] = [];
  let current = true;
  scheduleVcMeetingRestoreCatchUpFlight(session, {
    meetingId: 'meeting-a', transportRevision: 'hosted-a', isCurrent: () => current,
    fetch: () => pending.promise,
    apply: () => { events.push('apply'); return true; },
    complete: () => events.push('complete'), fail: () => events.push('fail'), schedule: () => events.push('schedule'),
  });
  current = false;
  if (outcome === 'success') pending.resolve('stale');
  else pending.reject(new Error('stale failure'));
  await settle();
  expect(events).toEqual([]);
});

it('does not let an old generation clear or schedule its replacement', async () => {
  const session = {};
  const old = deferred<string>(), current = deferred<string>();
  const events: string[] = [];
  const start = (meetingId: string, pending: ReturnType<typeof deferred<string>>) => scheduleVcMeetingRestoreCatchUpFlight(session, {
    meetingId, transportRevision: `hosted-${meetingId}`, isCurrent: () => true,
    fetch: () => pending.promise,
    apply: result => { events.push(`apply:${result}`); return true; },
    complete: () => events.push(`complete:${meetingId}`), fail: () => events.push(`fail:${meetingId}`),
    schedule: () => events.push(`schedule:${meetingId}`),
  });
  start('meeting-a', old);
  start('meeting-b', current);
  old.resolve('old');
  await settle();
  expect(events).toEqual([]);
  current.resolve('current');
  await settle();
  expect(events).toEqual(['apply:current', 'complete:meeting-b', 'schedule:meeting-b']);
});
