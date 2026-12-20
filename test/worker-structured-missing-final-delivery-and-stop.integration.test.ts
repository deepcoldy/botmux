import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { recordBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import type { DaemonToWorker } from '../src/types.js';
import { child, pause, startFirstTurn, startScenario, tmuxAvailable } from './helpers/worker-structured-missing-final.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('structured transcript missing final', () => {
  it('does not post a missing-final warning after this turn was visibly delivered by botmux send', async () => {
    const s = startScenario();
    await startFirstTurn(s);
    // A provider-acknowledged send writes the production per-session marker.
    // No trajectory final ever appears, so only this exact-turn evidence can
    // suppress the watchdog's warning at its deadline.
    recordBridgeReplyMarker({
      dataDir: s.dataDir, sessionId: s.sessionId, turnId: 'om_turn_1', sentAtMs: Date.now(),
      responseKind: 'final', deliveryKind: 'current_session_send', messageId: 'om_already_delivered',
      content: 'ALREADY_DELIVERED_BY_SEND',
    });
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'turn_display_retired'
      && msg.turnId === 'om_turn_1'), 'display retirement after the quiet timeout', 85_000);
    expect(s.messages.find(msg => msg.type === 'turn_display_retired' && msg.turnId === 'om_turn_1'))
      .toMatchObject({ type: 'turn_display_retired', turnId: 'om_turn_1', silent: true, message: '' });
    await pause(1_000);
    expect(s.notices('om_turn_1')).toEqual([]);
    expect(s.finals('om_turn_1')).toEqual([]);
  }, 120_000);

  it('does not warn for a stopped turn, and the following turn still delivers', async () => {
    const s = startScenario();
    await startFirstTurn(s);
    child!.send({ type: 'interrupt_turn', requestId: 'stop-missing-final', turnId: 'om_turn_1',
      sessionCommand: { version: 2, runtime: s.runtime },
    } satisfies DaemonToWorker);
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'turn_interrupt_result'
      && msg.requestId === 'stop-missing-final' && msg.delivered), 'exact stop acknowledged');
    // Cross the whole watchdog deadline while no new owner exists: the stopped
    // turn must not produce a delayed warning after its display was retired.
    await pause(22_000);
    expect(s.notices('om_turn_1')).toEqual([]);
    expect(s.finals('om_turn_1')).toEqual([]);

    s.clear('no-trajectory');
    s.clear('export-error');
    s.sendMessage('om_turn_2', 'after the stop');
    await s.waitUntil(() => readFileSync(s.assignment, 'utf8').includes('after the stop'), 'post-stop native input');
    s.control('finish-2', 'POST_STOP_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length === 1, 'post-stop final');
    expect(s.finals('om_turn_1')).toEqual([]);
    expect(s.notices('om_turn_1')).toEqual([]);
    expect(s.notices('om_turn_2')).toEqual([]);
  }, 50_000);
});
