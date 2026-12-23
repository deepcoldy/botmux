import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { recordBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import { pause, startFirstTurn, startScenario, tmuxAvailable } from './helpers/worker-structured-missing-final.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('structured transcript missing final', () => {
  it('lets a late trajectory final win before the deadline without a warning or duplicate', async () => {
    const s = startScenario();
    await startFirstTurn(s);
    s.clear('no-trajectory');
    s.clear('export-error');
    appendFileSync(s.trajectory, JSON.stringify({ role: 'assistant', content: 'LATE_NATIVE_FINAL' }) + '\n');
    await s.waitUntil(() => s.finals('om_turn_1').length === 1, 'late native final');
    await pause(22_000);
    expect(s.finals('om_turn_1').map(msg => msg.type === 'final_output' && msg.content)).toEqual(['LATE_NATIVE_FINAL']);
    expect(s.notices('om_turn_1')).toEqual([]);
  }, 50_000);

  it('still reports a missing final after a progress-only botmux send', async () => {
    const s = startScenario();
    await startFirstTurn(s);
    recordBridgeReplyMarker({
      dataDir: s.dataDir, sessionId: s.sessionId, turnId: 'om_turn_1', sentAtMs: Date.now(),
      responseKind: 'progress', deliveryKind: 'current_session_send', messageId: 'om_progress_only',
      content: 'PROGRESS_IS_NOT_A_FINAL',
    });
    await s.waitUntil(() => s.notices('om_turn_1').length === 1, 'warning after progress-only send', 85_000);
    expect(s.notices('om_turn_1')[0]).toMatchObject({
      type: 'user_notify', kind: 'structured_turn_not_collected', turnId: 'om_turn_1',
    });
    expect(s.finals('om_turn_1')).toEqual([]);
  }, 120_000);
});
