import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
  antigravityScheduledRecoveryEntries,
  clearAntigravityScheduledRecovery,
  readAntigravityScheduledRecovery,
  writeAntigravityScheduledRecovery,
  type AntigravityScheduledFireEntry,
  type AntigravityScheduledFrontierEntry,
} from '../src/services/antigravity-scheduled-recovery.js';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { reconcileAntigravityDaemonHistory } from '../src/services/antigravity-transcript.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-scheduled-recovery-'));
  dirs.push(dir);
  const path = join(dir, 'turn-marks', 'session.cron-recovery.json');
  const rolloutPath = join(dir, 'brain', 'cid', 'logs', 'transcript.jsonl');
  const frontier: AntigravityScheduledFrontierEntry = {
    turnId: ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
    scheduledFrontier: { activeDaemonTaskIds: ['cid/task-1'], scheduleDaemonTaskIds: ['cid/task-1'] },
    markTimeMs: 1_000,
    jsonlPath: rolloutPath,
    offsetAtMark: 120,
    antigravityCursor: {
      transcriptPath: rolloutPath,
      transcriptFileIdentity: '1:2',
      transcriptCursorComplete: true,
      transcriptTail: { start: 0, endOffset: 120, sha256: 'a'.repeat(64) },
    },
  };
  const fire: AntigravityScheduledFireEntry = {
    turnId: 'scheduled-cid/task-1@step-4',
    scheduledFire: { fireId: 'cid/task-1@step-4', taskId: 'cid/task-1', replyAnchorTurnId: 'om_origin' },
    markTimeMs: 1_100,
    jsonlPath: rolloutPath,
    offsetAtMark: 140,
    antigravityCursor: frontier.antigravityCursor,
  };
  return { path, rolloutPath, frontier, fire };
}

describe('Antigravity scheduled recovery sidecar', () => {
  it('round-trips a quiet frontier and stable open-fire identity without marking output delivered', () => {
    const { path, rolloutPath, frontier, fire } = fixture();
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [fire] });
    expect(readAntigravityScheduledRecovery(path)).toEqual({ frontier, openFires: [fire] });
    expect(antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), rolloutPath)
      .map(entry => entry.turnId)).toEqual([ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID, fire.turnId]);
    expect(readBridgeTurnJournal(path).every(entry => entry.pendingFinal === undefined)).toBe(true);
  });

  it('fails closed for an incomplete cursor, another conversation, or fires without a frontier', () => {
    const { path, rolloutPath, frontier, fire } = fixture();
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [fire] });
    expect(antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), join(rolloutPath, '..', '..', 'other', 'logs', 'transcript.jsonl'))).toEqual([]);
    writeAntigravityScheduledRecovery(path, {
      frontier: { ...frontier, antigravityCursor: { ...frontier.antigravityCursor, transcriptCursorComplete: false } },
      openFires: [],
    });
    expect(antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), rolloutPath)).toEqual([]);
    expect(() => writeAntigravityScheduledRecovery(path, { openFires: [fire] })).toThrow();
  });

  it('clears the sidecar after every scheduled task is retired', () => {
    const { path, frontier } = fixture();
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [] });
    expect(readAntigravityScheduledRecovery(path).frontier).toBeDefined();
    clearAntigravityScheduledRecovery(path);
    expect(readAntigravityScheduledRecovery(path)).toEqual({ openFires: [] });
  });

  it('reconciles a multi-megabyte history through the chunked JSONL reader', () => {
    const { path, rolloutPath } = fixture();
    const cronId = 'cid/task-large-history';
    const records = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\ncreate\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'report' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: */5 * * * *, Prompt: report\n` },
    ];
    for (let i = 0; i < 2_000; i++) {
      records.push({ step_index: i + 3, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', content: 'x'.repeat(1024) });
    }
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(rolloutPath, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const reconciled = reconcileAntigravityDaemonHistory(rolloutPath, new Set([cronId]));
    expect(reconciled.state.activeDaemonTaskIds).toEqual([cronId]);
    expect(reconciled.events.filter(event => event.kind === 'scheduled_task_created')).toHaveLength(1);
  });
});
