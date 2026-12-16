import { mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { recordScheduledSessionRun } from '../src/core/scheduled-send.js';
import { scheduledResultDeliveryForTurn } from '../src/core/schedule-result-delivery.js';
import { readScheduleResultRoute, recordScheduleResultRoute, scheduleResultRouteDirectory } from '../src/services/schedule-result-route-store.js';
import type { Session } from '../src/types.js';

const TURN = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
const key = { sessionId: 'route_store', larkAppId: 'cli_results', turnId: TURN };
const route = { users: ['ou_private'], chats: [] };
let dataDir: string;
let previousDataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'schedule-result-route-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
});
afterEach(() => { config.session.dataDir = previousDataDir; rmSync(dataDir, { recursive: true, force: true }); });

describe('durable scheduled result routes', () => {
  it('replays an immutable route after restart and isolates the same turn under another bot', () => {
    recordScheduleResultRoute(dataDir, key, route);
    recordScheduleResultRoute(dataDir, key, structuredClone(route));
    expect(readScheduleResultRoute(dataDir, key)).toEqual(route);
    expect(readScheduleResultRoute(dataDir, { ...key, larkAppId: 'cli_other' })).toBeUndefined();
    expect(() => recordScheduleResultRoute(dataDir, key, { users: ['ou_changed'], chats: [] }))
      .toThrow('schedule_result_route_conflict');
    expect(readScheduleResultRoute(dataDir, key)).toEqual(route);
  });

  it('fails closed when a persisted routing marker survives but its old binding is lost', () => {
    const session = { ...key, chatId: 'oc_execution' } as Session;
    recordScheduledSessionRun(session, { taskId: 'abcdef12', runId: 'original', turnId: TURN, resultDelivery: route });
    session.scheduledRun = undefined; session.scheduledRuns = undefined;
    const directory = scheduleResultRouteDirectory(dataDir, key.sessionId);
    for (const file of readdirSync(directory).filter(file => file.startsWith('result-route-'))) unlinkSync(join(directory, file));
    expect(() => scheduledResultDeliveryForTurn(structuredClone(session), TURN)).toThrow('schedule_result_route_unavailable');
    expect(scheduledResultDeliveryForTurn(session, 'om_human')).toBeUndefined();
  });

  it('keeps a known ordinary scheduled turn on its existing route alongside private runs', () => {
    const ordinary = TURN.replace(/1$/, '2');
    const session = { ...key, chatId: 'oc_execution' } as Session;
    recordScheduledSessionRun(session, { taskId: 'abcdef12', runId: 'private', turnId: TURN, resultDelivery: route });
    recordScheduledSessionRun(session, { taskId: 'abcdef12', runId: 'ordinary', turnId: ordinary });
    expect(scheduledResultDeliveryForTurn(session, ordinary)).toBeUndefined();
    expect(scheduledResultDeliveryForTurn(session, TURN)).toEqual(route);
  });
});
