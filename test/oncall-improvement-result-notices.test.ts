import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { createOncallImprovementRuntime } from '../src/services/oncall-improvement/runtime.js';
import {
  IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT,
  IMPROVEMENT_RESULT_NOTICE_INACTIVE_MAX_AGE_MS,
  ImprovementStore,
  type ImprovementProposal,
  type ImprovementResultNotice,
  type ImprovementRun,
} from '../src/services/oncall-improvement/store.js';

const appId = 'cli_result_notice_bounds';
const owner = 'ou_owner';
const otherOwner = 'ou_other';
const day = Date.parse('2026-07-14T00:00:00Z');
const coverage = { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false };

function tempDir() { return realpathSync(mkdtempSync(join(tmpdir(), 'oncall-result-bounds-'))); }
function run(id: string, at: number): ImprovementRun {
  return { id, key: id, date: '2026-07-14', epoch: 0, owner, state: 'failed', startedAt: at, error: 'model_request_failed', coverage };
}
function proposal(id: string, at: number): ImprovementProposal {
  return { id, version: `v-${id}`, nonce: 'n', epoch: 0, owner, createdAt: at, state: 'superseded',
    edits: [], coverage, evidence: [], notification: { state: 'pending' } };
}

it('keeps only the latest parked result per kind without losing the persistent park latch', async () => {
  const dataDir = tempDir();
  let now = day;
  const store = new ImprovementStore(dataDir, appId, () => now);
  const delivered: string[] = [];
  const config = { enabled: false, time: '23:59', timezone: 'UTC', analyzer: { kind: 'isolated-cli' as const }, teamRole: false, skillPaths: [] };
  const bot = { larkAppId: appId, defaultOncall: { enabled: true, workingDir: dataDir, since: now }, oncallSelfImprovement: config } as BotConfig;
  const runtime = createOncallImprovementRuntime(appId, dataDir, {
    bot: () => bot, owner: () => owner, groups: () => [], sessions: () => [], now: () => now,
    credential: async () => ({ readiness: { state: 'ready', source: 'local', checkedAt: now }, read: async () => ({ code: 0 }) }),
    collect: async () => ({ coverage, evidence: [] }), analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
    notify: async (proposal, current) => { if (!current()) throw new Error('stale'); delivered.push(proposal.id); return `om_${proposal.id}`; },
    notifyResult: async (notice, beforeWrite) => { beforeWrite(); delivered.push(notice.runId); return `om_${notice.runId}`; },
  });
  try {
    store.transaction(state => {
      state.resultNotices = [
        { runId: 'legacy-blocked', owner, error: 'model_request_failed', blocked: true, lastAttemptAt: now - 1000 },
        { runId: 'other-owner-active', owner: otherOwner, coverage },
      ];
      return { value: undefined };
    });
    for (const kind of ['coverage', 'error', 'proposal'] as const) {
      for (const suffix of ['old', 'latest']) {
        const id = `${kind}-${suffix}`;
        store.transaction(state => {
          if (kind === 'proposal') store.addProposal(state, proposal(id, now));
          store.enqueueResult(state, run(id, now), owner,
            kind === 'coverage' ? { coverage } : kind === 'error' ? { error: 'model_request_failed' } : { proposal: true });
          return { value: undefined };
        });
        now += 1000;
      }
    }
    expect(store.read().resultNotices?.filter(notice => notice.runId === 'legacy-blocked')).toEqual([]);
    expect(store.read().resultNotices?.filter(notice => notice.owner === owner).map(notice => notice.runId).sort())
      .toEqual(['coverage-latest', 'error-latest', 'proposal-latest']);
    expect(store.read().resultNotices?.some(notice => notice.runId === 'other-owner-active')).toBe(true);
    expect(store.readProposal('proposal-old')?.notification.state).toBe('failed');

    await runtime.tick(); await runtime.tick();
    expect(delivered).toEqual([]);
    expect(store.read().resultNotices?.filter(notice => notice.owner === owner)).toHaveLength(3);
    expect(runtime.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 3, unconfirmed: 0 });

    runtime.retryResultDelivery(owner);
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(delivered.sort()).toEqual(['coverage-latest', 'error-latest', 'proposal-latest']);
    expect(store.read().resultNotices?.filter(notice => notice.owner === owner) ?? []).toEqual([]);
    expect(store.readProposal('proposal-latest')?.notification.state).toBe('sent');
  } finally {
    runtime.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('bounds inactive history by count and age while preserving active records', () => {
  const dataDir = tempDir();
  let now = day;
  const store = new ImprovementStore(dataDir, appId, () => now);
  try {
    store.transaction(state => {
      state.resultNotices = [
        ...Array.from({ length: IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT + 8 }, (_, index): ImprovementResultNotice => ({
          runId: `legacy-${index}`, owner, error: 'model_request_failed', legacyUnconfirmed: true, recordedAt: now - index * 1000,
        })),
        { runId: 'within-uuid-window', owner, coverage, attemptedAt: now - 1000, lastAttemptAt: now - 1000, recordedAt: now - 1000 },
        { runId: 'active-other-owner', owner: otherOwner, coverage, recordedAt: day - 90 * 86_400_000 },
      ];
      return { value: undefined };
    });
    const bounded = store.read().resultNotices ?? [];
    expect(bounded.filter(notice => notice.owner === owner && notice.legacyUnconfirmed)).toHaveLength(IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT);
    expect(bounded.some(notice => notice.runId === `legacy-${IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT - 1}`)).toBe(true);
    expect(bounded.some(notice => notice.runId === `legacy-${IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT}`)).toBe(false);
    expect(bounded.some(notice => notice.runId === 'active-other-owner')).toBe(true);
    expect(bounded.some(notice => notice.runId === 'within-uuid-window')).toBe(true);

    now += IMPROVEMENT_RESULT_NOTICE_INACTIVE_MAX_AGE_MS + 1;
    store.transaction(state => ({ value: undefined }));
    expect(store.read().resultNotices?.filter(notice => notice.owner === owner) ?? []).toEqual([]);
    expect(store.read().resultNotices?.some(notice => notice.runId === 'active-other-owner')).toBe(true);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
