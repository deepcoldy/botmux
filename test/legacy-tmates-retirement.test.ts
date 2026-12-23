import { describe, expect, it } from 'vitest';
import {
  LEGACY_TMATES_RESIDUAL_REASON,
  LEGACY_TMATES_WRAPPER,
  isLegacyTMatesWrapper,
  legacyTMatesRemoteTaskId,
  legacyTMatesRemoteTaskIds,
  legacyTMatesResidualForRow,
  legacyTMatesResidualClause,
  legacyTMatesStartupNoticeText,
  sessionIsLegacyTMates,
} from '../src/core/legacy-tmates.js';

describe('legacy TMates recognition (strict, session-scoped)', () => {
  it('matches the exact legacy wrapper, trimmed', () => {
    expect(isLegacyTMatesWrapper(LEGACY_TMATES_WRAPPER)).toBe(true);
    expect(isLegacyTMatesWrapper(`  ${LEGACY_TMATES_WRAPPER} `)).toBe(true);
    expect(isLegacyTMatesWrapper('botmux tmates-runner --x')).toBe(false);
    expect(isLegacyTMatesWrapper('botmux')).toBe(false);
    expect(isLegacyTMatesWrapper(undefined)).toBe(false);
    expect(isLegacyTMatesWrapper(null)).toBe(false);
  });

  it('matches durable provider state', () => {
    expect(sessionIsLegacyTMates({ remoteBackendState: { provider: 'tmates', remoteSessionId: 'r1' } })).toBe(true);
  });

  it('falls back to the frozen wrapper when provider state is absent', () => {
    expect(sessionIsLegacyTMates({ cliLaunchSnapshot: { wrapperCli: LEGACY_TMATES_WRAPPER } })).toBe(true);
    expect(sessionIsLegacyTMates({ wrapperCli: LEGACY_TMATES_WRAPPER })).toBe(true);
  });

  it('prefers the launch snapshot wrapper over the row wrapper', () => {
    expect(sessionIsLegacyTMates({
      cliLaunchSnapshot: { wrapperCli: LEGACY_TMATES_WRAPPER },
      wrapperCli: 'botmux other',
    })).toBe(true);
  });

  it('respects a frozen snapshot wrapperCli:null and never falls back to the stale row wrapper', () => {
    // Kimi R2 P2-1: null is the authoritative "explicitly no wrapper".
    expect(sessionIsLegacyTMates({
      remoteBackendState: { provider: 'test-provider' },
      cliLaunchSnapshot: { wrapperCli: null },
      wrapperCli: LEGACY_TMATES_WRAPPER,
    })).toBe(false);
    expect(sessionIsLegacyTMates({
      cliLaunchSnapshot: { wrapperCli: null },
      wrapperCli: LEGACY_TMATES_WRAPPER,
    })).toBe(false);
  });

  it('does not classify a migrated/generic remote-runner session', () => {
    expect(sessionIsLegacyTMates({ remoteBackendState: { provider: 'test-provider' } })).toBe(false);
    expect(sessionIsLegacyTMates({
      remoteBackendState: { provider: 'test-provider' },
      wrapperCli: LEGACY_TMATES_WRAPPER,
    })).toBe(false);
    expect(sessionIsLegacyTMates({
      remoteBackendState: { provider: null },
      wrapperCli: LEGACY_TMATES_WRAPPER,
    })).toBe(false);
    expect(sessionIsLegacyTMates({ cliLaunchSnapshot: { wrapperCli: 'botmux remote-runner' } })).toBe(false);
    expect(sessionIsLegacyTMates({ wrapperCli: 'botmux' })).toBe(false);
    expect(sessionIsLegacyTMates({})).toBe(false);
    expect(sessionIsLegacyTMates(null)).toBe(false);
    expect(sessionIsLegacyTMates(undefined)).toBe(false);
  });

  it('uses the real numeric TMates run id (agentThreadId), not the runner UUID', () => {
    // Kimi R2 P2-4: remoteSessionId is a randomUUID runner handle; agentThreadId
    // is the run id used by detail/input/stop.
    expect(legacyTMatesRemoteTaskId({
      remoteBackendState: {
        provider: 'tmates',
        remoteSessionId: '7b5c0ee4-7db4-4f0d-9392-runner-uuid',
        agentThreadId: '123456',
      },
    })).toBe('123456');
  });

  it('falls back to providerState.runId but never surfaces the runner UUID', () => {
    expect(legacyTMatesRemoteTaskId({
      remoteBackendState: { provider: 'tmates', providerState: { runId: '4242' } },
    })).toBe('4242');
    expect(legacyTMatesRemoteTaskId({
      remoteBackendState: { provider: 'tmates', remoteSessionId: '7b5c0ee4-uuid' },
    })).toBeUndefined();
    expect(legacyTMatesRemoteTaskId({ remoteBackendState: { provider: 'tmates' } })).toBeUndefined();
    expect(legacyTMatesRemoteTaskId({})).toBeUndefined();
  });

  it('collects every distinct real run id from rebuild receipts', () => {
    const session = {
      remoteBackendState: {
        provider: 'tmates',
        remoteSessionId: 'runner-uuid',
        agentThreadId: '123456',
        providerState: {
          receipts: [
            { turnId: 'om_new', runId: '123456' },
            { turnId: 'om_old', runId: '4242' },
          ],
        },
      },
    };
    expect(legacyTMatesRemoteTaskIds(session)).toEqual(['123456', '4242']);
    // A singular id cannot name multiple runs; the permanent residual lists all.
    expect(legacyTMatesRemoteTaskId(session)).toBeUndefined();
    expect(legacyTMatesResidualForRow({
      legacyTMatesResidual: { remoteTaskIds: ['123456', '4242'], retiredAt: '2026-01-01T00:00:00Z' },
    })).toEqual({ reason: LEGACY_TMATES_RESIDUAL_REASON, taskId: '123456, 4242' });
  });

  it('replays an R2 single-id pending marker as a residual even before migration', () => {
    expect(legacyTMatesResidualForRow({
      legacyTMatesRetirementNotice: {
        remoteTaskId: '4242', noticePending: true, retiredAt: '2026-01-01T00:00:00Z',
      },
    })).toEqual({ reason: LEGACY_TMATES_RESIDUAL_REASON, taskId: '4242' });
  });

  it('uses the stable residual reason', () => {
    expect(LEGACY_TMATES_RESIDUAL_REASON).toBe('legacy_tmates_integration_removed');
  });

  it('residual diagnostics preserve identifiers without pinning their wording', () => {
    const clause = legacyTMatesResidualClause('task-9');
    expect(clause).toContain('task-9');
    expect(clause).not.toContain('undefined');
    expect(legacyTMatesResidualClause()).not.toContain('undefined');

    const notice = legacyTMatesStartupNoticeText('task-9');
    expect(notice).toContain('task-9');
    expect(notice).not.toContain('undefined');
    expect(legacyTMatesStartupNoticeText()).not.toContain('undefined');
  });
});
