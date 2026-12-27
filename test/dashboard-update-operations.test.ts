import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashboardUpdateOperations } from '../src/dashboard/update-operations.js';

afterEach(() => vi.useRealTimers());

describe('Dashboard update operation ownership', () => {
  it('reserves installation during acknowledgement and retains results after long work', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const operations = new DashboardUpdateOperations();
    let installs = 0;
    const install = async () => {
      installs++;
      await gate;
      return { status: 200, body: { ok: true, newVersion: '3.94.0', restartRequired: true } };
    };
    operations.start('a', 'latest', install);
    expect(operations.isRunning).toBe(true);
    expect(operations.start('b', 'latest', install)).toMatchObject({ status: 409 });
    expect(operations.start('a', 'latest', install)).toMatchObject({ status: 202 });
    await vi.advanceTimersByTimeAsync(21 * 60_000);
    expect(operations.get('a')).toMatchObject({ status: 200, body: { state: 'running' } });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(operations.get('a')).toMatchObject({ body: { state: 'completed', result: {
      status: 200, body: { newVersion: '3.94.0' },
    } } });
    operations.start('a', 'latest', install);
    await vi.advanceTimersByTimeAsync(0);
    expect(installs).toBe(1);
  });

  it('rejects a changed request for the same ID and keeps the original result', async () => {
    vi.useFakeTimers();
    const operations = new DashboardUpdateOperations();
    operations.start('a', 'release:3.94.0', async () => ({ status: 200, body: { newVersion: '3.94.0' } }));
    expect(operations.start('a', 'release:3.95.0', async () => ({ status: 200, body: {} })))
      .toMatchObject({ status: 409, body: { error: 'update_operation_conflict' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(operations.get('a')).toMatchObject({ body: { result: { body: { newVersion: '3.94.0' } } } });
  });

  it('records failure instead of losing it and permits the next operation', async () => {
    vi.useFakeTimers();
    const operations = new DashboardUpdateOperations();
    operations.start('a', '', async () => { throw new Error('checksum mismatch'); });
    await vi.advanceTimersByTimeAsync(0);
    expect(operations.get('a')).toMatchObject({ body: { state: 'completed', result: {
      status: 500, body: { error: 'install_failed', detail: 'checksum mismatch' },
    } } });
    expect(operations.start('b', '', async () => ({ status: 200, body: {} }))).toMatchObject({ status: 202 });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('evicts the oldest completed record at capacity instead of blocking a new update', async () => {
    vi.useFakeTimers();
    const operations = new DashboardUpdateOperations();
    const execute = async () => ({ status: 200, body: { ok: true } });
    const idAt = (i: number) => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    for (let i = 0; i < 32; i++) {
      expect(operations.start(idAt(i), '', execute).status).toBe(202);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(operations.get(idAt(0)).body.state).toBe('completed');
    const next = operations.start('99999999-9999-4999-8999-999999999999', '', execute);
    expect(next.status).toBe(202);
    await vi.advanceTimersByTimeAsync(0);
    expect(operations.get(idAt(0))).toMatchObject({ status: 404 });
    expect(operations.get(idAt(31)).body.state).toBe('completed');
    expect(operations.get('99999999-9999-4999-8999-999999999999').body.state).toBe('completed');
  });
});
