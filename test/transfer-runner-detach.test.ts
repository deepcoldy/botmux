import { describe, expect, it, vi } from 'vitest';
import { detachIdleRemoteRunnerForTransfer } from '../src/core/transfer-runner-detach.js';

describe('transfer runner detach', () => {
  it('skips non-remote-runner backends and backends without prepareShutdownDetach', async () => {
    expect(await detachIdleRemoteRunnerForTransfer('tmux', { prepareShutdownDetach: vi.fn() })).toEqual({ kind: 'skipped' });
    expect(await detachIdleRemoteRunnerForTransfer('remote-runner', {})).toEqual({ kind: 'skipped' });
  });

  it('calls prepareShutdownDetach with zero drain timeout and reports detached or refused', async () => {
    const prepare = vi.fn(async () => ({ ok: true, taskId: null }));
    expect(await detachIdleRemoteRunnerForTransfer('remote-runner', { prepareShutdownDetach: prepare }, 500)).toEqual({
      kind: 'detached',
    });
    expect(prepare).toHaveBeenCalledWith(0, 500);

    const refused = vi.fn(async () => ({ ok: false, taskId: null, error: 'turn_in_flight' }));
    expect(await detachIdleRemoteRunnerForTransfer('remote-runner', { prepareShutdownDetach: refused }, 500)).toEqual({
      kind: 'refused',
      error: 'turn_in_flight',
    });
  });

  it('bounds the wait and returns timed_out if the provider does not answer in time', async () => {
    const stuck = vi.fn(() => new Promise<{ ok: boolean; taskId: null }>(() => {}));
    expect(await detachIdleRemoteRunnerForTransfer('remote-runner', { prepareShutdownDetach: stuck }, 20)).toEqual({
      kind: 'timed_out',
    });
  });
});
