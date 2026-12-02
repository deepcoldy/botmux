import { describe, expect, it } from 'vitest';
import {
  isRemoteRunnerSessionCli,
  remoteRunnerPassthroughReplyKey,
} from '../src/core/remote-runner-passthrough.js';

describe('remote-runner passthrough command classification', () => {
  it('identifies remote-runner sessions by cliId or backendType', () => {
    expect(isRemoteRunnerSessionCli({ cliId: 'remote-runner' })).toBe(true);
    expect(isRemoteRunnerSessionCli({ backendType: 'remote-runner' })).toBe(true);
    expect(isRemoteRunnerSessionCli({ cliId: 'claude-code', backendType: 'tmux' })).toBe(false);
  });

  it('maps unsupported slash commands to targeted guidance keys', () => {
    expect(remoteRunnerPassthroughReplyKey('/model')).toBe('daemon.remote_passthrough_model');
    expect(remoteRunnerPassthroughReplyKey('/MODEL')).toBe('daemon.remote_passthrough_model');
    expect(remoteRunnerPassthroughReplyKey('/effort')).toBe('daemon.remote_passthrough_effort');
    expect(remoteRunnerPassthroughReplyKey('/compact')).toBe('daemon.remote_passthrough_reset');
    expect(remoteRunnerPassthroughReplyKey('/clear')).toBe('daemon.remote_passthrough_reset');
    expect(remoteRunnerPassthroughReplyKey('/new')).toBe('daemon.remote_passthrough_reset');
    expect(remoteRunnerPassthroughReplyKey('/usage')).toBe('daemon.remote_passthrough_usage');
    expect(remoteRunnerPassthroughReplyKey('/cost')).toBe('daemon.remote_passthrough_usage');
    expect(remoteRunnerPassthroughReplyKey('/context')).toBe('daemon.remote_passthrough_usage');
    expect(remoteRunnerPassthroughReplyKey('/custom')).toBe('daemon.remote_passthrough_generic');
  });
});
