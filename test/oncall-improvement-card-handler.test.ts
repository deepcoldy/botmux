import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import type { ImprovementProposal } from '../src/services/oncall-improvement/store.js';

const runtime = {
  decideWithOutcome: vi.fn(),
  processApplies: vi.fn(),
  refreshCard: vi.fn(async () => {}),
  confirmDashboardPair: vi.fn(),
};
let activeRuntime: any = runtime;
vi.mock('../src/services/oncall-improvement/runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/oncall-improvement/runtime.js')>();
  return { ...actual, getOncallImprovementRuntime: vi.fn(() => activeRuntime) };
});

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { ONCALL_IMPROVEMENT_ACTION } from '../src/im/lark/oncall-improvement-card.js';
import { createOncallImprovementRuntime } from '../src/services/oncall-improvement/runtime.js';
import { ImprovementStore } from '../src/services/oncall-improvement/store.js';

const deps = { activeSessions: new Map(), lastRepoScan: new Map() } as any;
const event = (value: Record<string, unknown>) => ({
  operator: { open_id: 'ou_owner' },
  context: { open_message_id: 'om_card_1' },
  action: {
    value: {
      action: ONCALL_IMPROVEMENT_ACTION, proposalId: 'prop-1', version: 'v1', nonce: 'n1',
      decision: 'approve', ...value,
    },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  activeRuntime = runtime;
});

describe('handleCardAction oncall improvement decisions', () => {
  it('passes a valid selected array through to runtime.decide', async () => {
    runtime.decideWithOutcome.mockReturnValue({ state: 'approved', changed: true });
    const result = await handleCardAction(event({ includeWikiNotes: true, selected: [] }), deps, 'cli_oncall');
    expect(runtime.decideWithOutcome).toHaveBeenCalledWith(expect.objectContaining({
      decision: 'approve', includeWikiNotes: true, selected: [],
    }));
    expect(result.toast.type).toBe('info');
    await result.afterAck();
    expect(runtime.processApplies).toHaveBeenCalledTimes(1);
    expect(runtime.refreshCard).toHaveBeenCalledWith('prop-1');
  });

  it('returns a warning toast and does not apply when selected contains a target outside the proposal', async () => {
    runtime.decideWithOutcome.mockReturnValue({ state: 'invalid_targets', changed: false });
    const result = await handleCardAction(event({ includeWikiNotes: true, selected: ['not-a-proposal-target'] }), deps, 'cli_oncall');
    expect(runtime.decideWithOutcome).toHaveBeenCalledWith(expect.objectContaining({ selected: ['not-a-proposal-target'] }));
    expect(result.toast.type).toBe('warning');
    expect(result.afterAck).toBeUndefined();
    expect(runtime.processApplies).not.toHaveBeenCalled();
    expect(runtime.refreshCard).not.toHaveBeenCalled();
  });

  it('warns on an already-decided proposal but still refreshes the stale card', async () => {
    runtime.decideWithOutcome.mockReturnValue({ state: 'applied', changed: false });
    const result = await handleCardAction(event({ includeWikiNotes: true, selected: [] }), deps, 'cli_oncall');
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).not.toBe('已记录操作');
    expect(runtime.processApplies).not.toHaveBeenCalled();
    expect(result.afterAck).toBeDefined();
    await result.afterAck();
    expect(runtime.refreshCard).toHaveBeenCalledWith('prop-1');
    expect(runtime.processApplies).not.toHaveBeenCalled();
  });

  it('restarts apply when a repeated click hits an approved proposal', async () => {
    runtime.decideWithOutcome.mockReturnValue({ state: 'approved', changed: false });
    const result = await handleCardAction(event({ includeWikiNotes: true, selected: [] }), deps, 'cli_oncall');
    expect(result.toast.type).toBe('warning');
    expect(result.afterAck).toBeDefined();
    await result.afterAck();
    expect(runtime.processApplies).toHaveBeenCalledTimes(1);
    expect(runtime.refreshCard).toHaveBeenCalledWith('prop-1');
  });

  it('rejects a malformed selected value before calling runtime.decide', async () => {
    const result = await handleCardAction(event({ selected: 'all' }), deps, 'cli_oncall');
    expect(runtime.decideWithOutcome).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });
});

describe('handleCardAction stale card recovery with a real runtime', () => {
  const appId = 'cli_oncall_recovery';
  const owner = 'ou_owner';
  let dataDir: string | undefined;
  let stop: (() => void) | undefined;

  afterEach(() => {
    stop?.();
    stop = undefined;
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    dataDir = undefined;
    activeRuntime = runtime;
  });

  async function setup(refreshCard: (proposal: ImprovementProposal) => Promise<void>) {
    dataDir = mkdtempSync(join(tmpdir(), 'oncall-card-recovery-'));
    const now = Date.now();
    const bot = {
      larkAppId: appId, larkAppSecret: 'fixture', brand: 'feishu', cliId: 'codex',
      defaultOncall: { enabled: true, workingDir: dataDir, since: now - 3_600_000 },
      oncallSelfImprovement: {
        enabled: true, time: '00:30', timezone: 'UTC',
        analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
      },
    } as BotConfig;
    const store = new ImprovementStore(dataDir, appId, () => now);
    const real = createOncallImprovementRuntime(appId, dataDir, {
      bot: () => bot, owner: () => owner, groups: () => [], sessions: () => [], now: () => now,
      credential: async () => ({ readiness: { state: 'ready', checkedAt: now }, read: async () => ({ code: 0 }) }),
      collect: async () => ({ coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false }, evidence: [] }),
      analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
      notify: async () => 'om_card_1',
      refreshCard,
    });
    stop = () => real.stop();
    activeRuntime = real;
    real.configChanged();
    const epoch = store.read().configEpoch;
    store.transaction(state => {
      store.addProposal(state, {
        id: 'prop-real', version: 'v1', nonce: 'n1', epoch, owner, createdAt: now, state: 'pending',
        coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
        evidence: [], notification: { state: 'sent', messageId: 'om_card_1' },
        edits: [{
          targetId: 'team-role', target: { kind: 'role', oldRole: 'old', oldMode: 'every', newMode: 'every' },
          content: 'new', rationale: 'r', diff: 'd', evidenceIds: [],
        }],
      });
      return { value: undefined };
    });
    const rejectEvent = {
      operator: { open_id: owner },
      context: { open_message_id: 'om_card_1' },
      action: { value: { action: ONCALL_IMPROVEMENT_ACTION, proposalId: 'prop-real', version: 'v1', nonce: 'n1', decision: 'reject' } },
    };
    return { store, real, rejectEvent, processSpy: vi.spyOn(real, 'processApplies') };
  }

  it('refreshes the card on a repeated click after the first card update failed', async () => {
    const refreshAttempts: string[] = [];
    const updated: ImprovementProposal[] = [];
    const { store, rejectEvent, processSpy } = await setup(async proposal => {
      refreshAttempts.push(proposal.state);
      if (refreshAttempts.length === 1) throw new Error('feishu update failed');
      updated.push(proposal);
    });

    const first = await handleCardAction(rejectEvent, deps, appId);
    expect(first.toast.type).toBe('info');
    await first.afterAck();
    expect(store.readProposal('prop-real')?.state).toBe('rejected');
    expect(refreshAttempts).toEqual(['rejected']);
    expect(updated).toHaveLength(0);

    const second = await handleCardAction(rejectEvent, deps, appId);
    expect(second.toast.type).toBe('warning');
    expect(second.afterAck).toBeDefined();
    await second.afterAck();
    expect(store.readProposal('prop-real')?.state).toBe('rejected');
    expect(refreshAttempts).toEqual(['rejected', 'rejected']);
    expect(updated.map(proposal => proposal.state)).toEqual(['rejected']);
    expect(processSpy).not.toHaveBeenCalled();
  });

  it('runs a trailing refresh when a repeated click overlaps the failing first refresh', async () => {
    const refreshAttempts: string[] = [];
    const updated: ImprovementProposal[] = [];
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
    let failFirst!: () => void;
    const { store, rejectEvent, processSpy } = await setup(async proposal => {
      refreshAttempts.push(proposal.state);
      if (refreshAttempts.length === 1) {
        firstStarted();
        await new Promise<void>((_, reject) => { failFirst = () => reject(new Error('feishu update failed')); });
        return;
      }
      updated.push(proposal);
    });

    const first = await handleCardAction(rejectEvent, deps, appId);
    expect(first.toast.type).toBe('info');
    const firstAck = first.afterAck();
    await firstStartedPromise;

    const second = await handleCardAction(rejectEvent, deps, appId);
    expect(second.toast.type).toBe('warning');
    const secondAck = second.afterAck();
    failFirst();
    await Promise.all([firstAck, secondAck]);

    expect(store.readProposal('prop-real')?.state).toBe('rejected');
    expect(refreshAttempts).toEqual(['rejected', 'rejected']);
    expect(updated.map(proposal => proposal.state)).toEqual(['rejected']);
    expect(processSpy).not.toHaveBeenCalled();
  });

  it('retries when a repeated refresh arrives after the failing attempt finished but before its cleanup', async () => {
    const refreshAttempts: string[] = [];
    const updated: ImprovementProposal[] = [];
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
    let failFirst!: () => void;
    const { store, rejectEvent, processSpy, real } = await setup(proposal => {
      refreshAttempts.push(proposal.state);
      if (refreshAttempts.length === 1) {
        firstStarted();
        return new Promise<void>((_, reject) => { failFirst = () => reject(new Error('feishu update failed')); });
      }
      updated.push(proposal);
      return Promise.resolve();
    });

    const first = await handleCardAction(rejectEvent, deps, appId);
    expect(first.toast.type).toBe('info');
    const firstAck = first.afterAck();
    await firstStartedPromise;

    failFirst();
    let lateRefresh!: Promise<void>;
    queueMicrotask(() => {
      queueMicrotask(() => { lateRefresh = real.refreshCard('prop-real'); });
    });
    await firstAck;
    await lateRefresh;

    expect(store.readProposal('prop-real')?.state).toBe('rejected');
    expect(refreshAttempts).toEqual(['rejected', 'rejected']);
    expect(updated.map(proposal => proposal.state)).toEqual(['rejected']);
    expect(processSpy).not.toHaveBeenCalled();
  });
});
