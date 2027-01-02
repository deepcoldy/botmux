import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = {
  decideWithOutcome: vi.fn(),
  processApplies: vi.fn(),
  refreshCard: vi.fn(async () => {}),
  confirmDashboardPair: vi.fn(),
};
vi.mock('../src/services/oncall-improvement/runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/oncall-improvement/runtime.js')>();
  return { ...actual, getOncallImprovementRuntime: vi.fn(() => runtime) };
});

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { ONCALL_IMPROVEMENT_ACTION } from '../src/im/lark/oncall-improvement-card.js';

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

  it('warns instead of reporting success when the proposal was already decided', async () => {
    runtime.decideWithOutcome.mockReturnValue({ state: 'applied', changed: false });
    const result = await handleCardAction(event({ includeWikiNotes: true, selected: [] }), deps, 'cli_oncall');
    expect(result.toast.type).toBe('warning');
    expect(result.toast.content).not.toBe('已记录操作');
    expect(result.afterAck).toBeUndefined();
    expect(runtime.processApplies).not.toHaveBeenCalled();
    expect(runtime.refreshCard).not.toHaveBeenCalled();
  });

  it('rejects a malformed selected value before calling runtime.decide', async () => {
    const result = await handleCardAction(event({ selected: 'all' }), deps, 'cli_oncall');
    expect(runtime.decideWithOutcome).not.toHaveBeenCalled();
    expect(result.toast.type).toBe('warning');
  });
});
