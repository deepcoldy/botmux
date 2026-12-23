import { describe, expect, it } from 'vitest';
import {
  REMOTE_CONTEXT_RETENTION_ENV,
  remoteContextRetentionSeconds,
  remoteIdleCloseNotice,
  remoteReopenHint,
} from '../src/core/remote-runner-reopen.js';
import { buildSessionClosedCard } from '../src/im/lark/card-builder.js';

describe('remote-runner reopen hint and closed card', () => {
  it('parses BOTMUX_REMOTE_CONTEXT_RETENTION_SECONDS strictly', () => {
    expect(remoteContextRetentionSeconds({})).toBeUndefined();
    expect(remoteContextRetentionSeconds({ [REMOTE_CONTEXT_RETENTION_ENV]: '0' })).toBeUndefined();
    expect(remoteContextRetentionSeconds({ [REMOTE_CONTEXT_RETENTION_ENV]: '-5' })).toBeUndefined();
    expect(remoteContextRetentionSeconds({ [REMOTE_CONTEXT_RETENTION_ENV]: 'abc' })).toBeUndefined();
    expect(remoteContextRetentionSeconds({ [REMOTE_CONTEXT_RETENTION_ENV]: '2592000' })).toBe(2_592_000);
  });

  it('formats reopen guidance by place (group/p2p × topic/chat) and retention period', () => {
    const withDays = remoteReopenHint({ scope: 'thread', chatType: 'group' }, 30 * 86_400, 'en');
    expect(withDays).toContain('30 days');
    const withHours = remoteReopenHint({ scope: 'chat', chatType: 'p2p' }, 12 * 3_600 + 900, 'en');
    expect(withHours).toContain('12 hours');
    const noRetention = remoteReopenHint({ scope: 'thread', chatType: 'p2p' }, undefined, 'en');
    expect(noRetention).not.toContain('days');

    const idleNotice = remoteIdleCloseNotice({ scope: 'thread', chatType: 'group' }, 7, 14 * 86_400, 'en');
    expect(idleNotice).toContain('7');
    expect(idleNotice).toContain('14 days');
  });

  it('renders a remote closed card without host process, CLI resume command, or working directory', () => {
    const json = buildSessionClosedCard(
      'sess-1',
      'om_root',
      'Investigate latency',
      'remote-runner',
      '/srv/remote-only',
      'remote-runner --resume sess-1',
      'en',
      undefined,
      false,
      undefined,
      { scope: 'thread', chatType: 'group', retentionSeconds: 7 * 86_400 },
    );
    expect(json).toContain('7 days');
    expect(json).not.toContain('/srv/remote-only');
    expect(json).not.toContain('remote-runner --resume');
  });
});
