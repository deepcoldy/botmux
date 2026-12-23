import { vi } from 'vitest';
import { noteRecapCard, noteCliRecap, recapIdle, type RecapIo } from '../../src/core/turn-recap-state.js';
import { noteNextStepCard, type NextStepIo } from '../../src/core/next-step-suggestion.js';
import type { DaemonSession } from '../../src/core/types.js';

// Feed the events produced by a completed recovery into the real reply-card
// state machines. Only the final card write and worker suggestion request are fakes.
export async function recoveryCardOutput(ds: DaemonSession, turnId: string) {
  const publish = vi.fn(async (_markdown: string) => {});
  const requestSuggestion = vi.fn(() => true);
  const cardIo = {
    enabled: () => true, locale: () => 'zh' as const, now: () => 0, warn: vi.fn(),
    readCard: vi.fn(), cardId: vi.fn(), insert: vi.fn(), replace: vi.fn(),
  };
  const recapIo: RecapIo = { ...cardIo, awaySummaryWanted: () => false, requestAwaySummary: vi.fn() };
  const nextIo: NextStepIo = { ...cardIo, requestSuggestion, issue: vi.fn(), remove: vi.fn() };
  noteNextStepCard(ds, turnId, { kind: 'legacy', messageId: 'om_finished' }, nextIo);
  noteRecapCard(ds, turnId, { kind: 'unified', publish }, recapIo);
  noteCliRecap(ds, turnId, '已完成恢复后的任务', recapIo);
  await recapIdle(ds);
  return { recap: publish.mock.calls.map(([text]) => text), next: requestSuggestion.mock.calls.length };
}
