import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { pause, startFirstTurn, startScenario, tmuxAvailable } from './helpers/worker-structured-missing-final.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('structured transcript missing final', () => {
  it('retries an unacknowledged notice after 5s, clears it after ACK, then delivers the next turn', async () => {
    const s = startScenario({ autoAck: false });
    await startFirstTurn(s);
    await s.waitUntil(() => s.notices('om_turn_1').length === 1, 'bounded missing-final notice', 85_000);
    const firstNotice = s.notices('om_turn_1')[0]!;
    expect(firstNotice).toMatchObject({
      type: 'user_notify', kind: 'structured_turn_not_collected', turnId: 'om_turn_1',
    });
    expect(typeof firstNotice.message).toBe('string');
    expect(firstNotice.noticeId).toMatch(/^[a-f0-9]{32}$/);
    const journal = join(s.dataDir, 'turn-marks', `${s.sessionId}.json.structured`);
    await s.waitUntil(() => readBridgeTurnJournal(journal).some(entry =>
      entry.pendingNotice?.noticeId === firstNotice.noticeId), 'durable notice awaits ACK');
    await pause(1_000);
    expect(s.notices('om_turn_1')).toHaveLength(1);
    await s.waitUntil(() => s.notices('om_turn_1').length === 2, 'same notice retried after 5s without ACK', 10_000);
    expect(s.notices('om_turn_1').map(msg => msg.noticeId)).toEqual([firstNotice.noticeId, firstNotice.noticeId]);
    expect(readBridgeTurnJournal(journal)[0]?.pendingNotice?.noticeId).toBe(firstNotice.noticeId);

    s.ackNotice(firstNotice);
    await s.waitUntil(() => !readBridgeTurnJournal(journal).some(entry => entry.pendingNotice), 'daemon ACK clears notice journal');
    await pause(5_500);
    expect(s.notices('om_turn_1')).toHaveLength(2);
    expect(s.finals('om_turn_1')).toEqual([]);

    s.clear('no-trajectory');
    s.clear('export-error');
    s.sendMessage('om_turn_2', 'second question after the timeout');
    await s.waitUntil(() => readFileSync(s.assignment, 'utf8').includes('second question after the timeout'), 'successor native input');
    appendFileSync(s.trajectory, JSON.stringify({ role: 'assistant', content: 'LATE_FIRST_FINAL' }) + '\n');
    await pause(1500);
    expect(s.finals('om_turn_2')).toEqual([]);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length === 1, 'successor final');
    expect(s.finals('om_turn_2')[0]).toMatchObject({ content: 'SECOND_ANSWER' });
    expect(s.notices('om_turn_2')).toEqual([]);
  }, 140_000);
});
