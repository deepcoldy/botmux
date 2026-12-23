import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// Executes the real codexBridgeNotifyCliSessionId NCA branch against an
// injected scope: the v1→v2 switch must attach at the write-proven byte floor,
// not from zero, or rebuilt pre-migration turns replay into the live Lark turn.
// The drain + queue delivery guarantee is covered in nca-v2-rebuilt-attribution.test.ts.
describe('NCA rebuilt v2 switch floor wiring', () => {
  function loadNotify(scope: Record<string, unknown>) {
    return loadWorkerFunction<(sid: string, options?: { transcriptFloorOffset?: number }) => void>(
      'codexBridgeNotifyCliSessionId', scope,
    );
  }

  it('passes the write floor as the fresh-empty attach offset on v1→v2 switch', () => {
    const v1 = '/home/u/.nca/harness/v3/sessions/sid/session.jsonl';
    const v2 = '/home/u/.nca/harness/v3/sessions/sid/session.v2.jsonl';
    const attach = vi.fn();
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'nca', workingDir: '/ws' },
      structuredBridgeIs: (id: string) => id === 'nca',
      codexBridgeFallbackActive: () => true,
      codexBridgeRolloutPath: v1,
      codexBridgePendingSessionId: 'sid',
      codexBridgeUnprovenSession: undefined,
      resolveFileBridgePath: () => v2,
      codexBridgeIngest: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      codexBridgeDetachFile: vi.fn(),
      codexBridgeAttach: attach,
    };
    const notify = loadNotify(scope);
    notify('sid', { transcriptFloorOffset: 4321 });
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach.mock.calls[0]![0]).toBe(v2);
    expect(attach.mock.calls[0]![1]).toBe('fresh-empty');
    expect(attach.mock.calls[0]![2]).toBe(4321);
    expect(scope.codexBridgePendingSessionId).toBeUndefined();
  });

  it('keeps the historical from-zero attach when no floor is provided', () => {
    const v1 = '/home/u/.nca/harness/v3/sessions/sid/session.jsonl';
    const v2 = '/home/u/.nca/harness/v3/sessions/sid/session.v2.jsonl';
    const attach = vi.fn();
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'nca', workingDir: '/ws' },
      structuredBridgeIs: (id: string) => id === 'nca',
      codexBridgeFallbackActive: () => true,
      codexBridgeRolloutPath: v1,
      codexBridgePendingSessionId: 'sid',
      codexBridgeUnprovenSession: undefined,
      resolveFileBridgePath: () => v2,
      codexBridgeIngest: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      codexBridgeDetachFile: vi.fn(),
      codexBridgeAttach: attach,
    };
    const notify = loadNotify(scope);
    notify('sid');
    expect(attach).toHaveBeenCalledWith(v2, 'fresh-empty', undefined);
  });
});
