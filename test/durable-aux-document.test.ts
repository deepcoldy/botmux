import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DurableAuxFencedError,
  DurableStoreUnavailableError,
  mutateAuxDocument,
  readAuxDocument,
} from '../src/services/durable-aux-document.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-aux-doc-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
}

describe('durable auxiliary document', () => {
  it('serializes same-process same-key mutations in FIFO order without premature lease release', async () => {
    const store = createStore();
    const key = 'auxiliary::shared-counter::test';
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const first = mutateAuxDocument({
      store,
      ownerId: 'same-process-owner',
      key,
      mutate: current => {
        const count = Number((current as { count?: number } | undefined)?.count ?? 0) + 1;
        order.push(`mutate-1:${count}`);
        return { write: { count }, result: count };
      },
      beforeWrite: async () => {
        order.push('beforeWrite-1:start');
        await firstGate;
        order.push('beforeWrite-1:end');
      },
    });
    const second = mutateAuxDocument({
      store,
      ownerId: 'same-process-owner',
      key,
      mutate: current => {
        const count = Number((current as { count?: number } | undefined)?.count ?? 0) + 1;
        order.push(`mutate-2:${count}`);
        return { write: { count }, result: count };
      },
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    // Second coroutine has not entered mutate while first is inside its lease window.
    expect(order).toEqual(['mutate-1:1', 'beforeWrite-1:start']);
    releaseFirst();

    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(order).toEqual([
      'mutate-1:1',
      'beforeWrite-1:start',
      'beforeWrite-1:end',
      'mutate-2:2',
    ]);
    expect(await readAuxDocument(store, key)).toMatchObject({
      value: { count: 2 },
      revision: 2,
    });
    await store.close();
  });

  it('allows distinct keys in the same process to run in parallel', async () => {
    const store = createStore();
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const entered: string[] = [];

    const first = mutateAuxDocument({
      store,
      ownerId: 'same-process-owner',
      key: 'auxiliary::parallel::a',
      mutate: () => ({ write: { v: 'a' }, result: 'a' }),
      beforeWrite: async () => {
        entered.push('a');
        await gateA;
      },
    });
    const second = mutateAuxDocument({
      store,
      ownerId: 'same-process-owner',
      key: 'auxiliary::parallel::b',
      mutate: () => {
        entered.push('b');
        return { write: { v: 'b' }, result: 'b' };
      },
    });

    await expect(second).resolves.toBe('b');
    expect(entered).toEqual(['a', 'b']);
    releaseA();
    await expect(first).resolves.toBe('a');
    await store.close();
  });

  it('fences writes when guardKey/guardRunToken no longer matches PROCESSING', async () => {
    const store = createStore();
    const guardKey = 'auxiliary::task-guard::job-1';
    const targetKey = 'auxiliary::task-result::job-1';

    await mutateAuxDocument({
      store,
      ownerId: 'owner-1',
      key: guardKey,
      mutate: () => ({ write: { status: 'PROCESSING', runToken: 'tok-1' }, result: true }),
    });

    await expect(mutateAuxDocument({
      store,
      ownerId: 'owner-1',
      key: targetKey,
      guardKey,
      guardRunToken: 'tok-1',
      mutate: () => ({ write: { done: true }, result: 'ok' }),
    })).resolves.toBe('ok');

    // Supersede the guard token; a stale writer must fail closed with DurableAuxFencedError.
    await mutateAuxDocument({
      store,
      ownerId: 'owner-2',
      key: guardKey,
      mutate: () => ({ write: { status: 'PROCESSING', runToken: 'tok-2' }, result: true }),
    });

    await expect(mutateAuxDocument({
      store,
      ownerId: 'owner-1',
      key: targetKey,
      guardKey,
      guardRunToken: 'tok-1',
      mutate: () => ({ write: { done: false }, result: 'stale' }),
    })).rejects.toBeInstanceOf(DurableAuxFencedError);

    expect(await readAuxDocument(store, targetKey)).toMatchObject({ value: { done: true } });
    await store.close();
  });

  it('wraps storage errors as DurableStoreUnavailableError while preserving mutation errors', async () => {
    const store = createStore();
    await expect(mutateAuxDocument({
      store,
      ownerId: 'owner-1',
      key: 'auxiliary::err::business',
      mutate: () => { throw new TypeError('invalid input'); },
    })).rejects.toThrow('invalid input');

    await store.close();
    await expect(readAuxDocument(store, 'auxiliary::err::closed'))
      .rejects.toBeInstanceOf(DurableStoreUnavailableError);
  });
});
