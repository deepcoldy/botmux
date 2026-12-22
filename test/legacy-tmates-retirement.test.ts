import { describe, expect, it } from 'vitest';
import {
  LEGACY_TMATES_RESIDUAL_REASON,
  LEGACY_TMATES_WRAPPER,
  isLegacyTMatesWrapper,
  legacyTMatesRemoteTaskId,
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

  it('uses the stable residual reason', () => {
    expect(LEGACY_TMATES_RESIDUAL_REASON).toBe('legacy_tmates_integration_removed');
  });

  it('wording keeps local-closed and remote-still-running distinct', () => {
    const clause = legacyTMatesResidualClause('task-9');
    expect(clause).toContain('已在当前版本移除');
    expect(clause).toContain('task-9');
    expect(clause).toContain('TMates 平台手动停止');
    expect(clause).toContain('聊天记录保留');
    const noId = legacyTMatesResidualClause();
    expect(noId).not.toContain('undefined');

    const notice = legacyTMatesStartupNoticeText('task-9');
    expect(notice).toContain('启动恢复');
    expect(notice).toContain('已把这个本地话题会话关闭');
    expect(notice).toContain('task-9');
  });
});
