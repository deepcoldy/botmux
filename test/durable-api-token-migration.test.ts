import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createApiToken, revokeApiToken } from '../src/dashboard/api-tokens.js';
import {
  DURABLE_API_TOKEN_PREFIX,
  createDurableApiTokenStore,
  migrateLocalApiTokensIntoDurable,
} from '../src/services/durable-api-token-store.js';
import { createDurableAuxiliaryGc } from '../src/services/durable-auxiliary-gc.js';

const dirs: string[] = [];

function setup(clockValue = 1_750_000_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-pr4831-migration-'));
  dirs.push(dir);
  const clock = { value: clockValue };
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), {
    now: () => clock.value,
  });
  const tokensPath = join(dir, '.api-tokens.json');
  return { dir, clock, store, tokensPath };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('migrateLocalApiTokensIntoDurable (R2-P2-3 upgrade path)', () => {
  it('imports active/never/expired/revoked local records hash-only and keeps tokens working', async () => {
    const { store, tokensPath, clock } = setup();
    const active = createApiToken({
      name: 'active-ci', scopes: ['status:read', 'trigger'], ttl: '90d',
      tokensPath, now: () => clock.value,
    });
    const forever = createApiToken({
      name: 'forever', scopes: ['sessions:read'], ttl: 'never',
      tokensPath, now: () => clock.value,
    });
    const short = createApiToken({
      name: 'short', scopes: ['status:read'], ttl: '1h',
      tokensPath, now: () => clock.value,
    });
    const revoked = createApiToken({
      name: 'revoked', scopes: ['status:read'], ttl: '365d',
      tokensPath, now: () => clock.value,
    });
    const rev = revokeApiToken({
      id: revoked.record.id, tokensPath, now: () => clock.value + 1000,
    });
    expect(rev.found).toBe(true);

    const result = await migrateLocalApiTokensIntoDurable({
      store, ownerId: 'migrate-a:1', tokensPath,
    });
    expect(result).toEqual({ total: 4, imported: 4, existing: 0, failed: 0 });

    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await durable.verify(active.token)).toMatchObject({ ok: true });
    expect(await durable.verify(forever.token)).toMatchObject({ ok: true });

    clock.value += 2 * 60 * 60_000; // past the 1h TTL of `short`
    expect(await durable.verify(short.token)).toEqual({ ok: false, reason: 'expired' });
    expect(await durable.verify(revoked.token)).toEqual({ ok: false, reason: 'revoked' });

    const list = await durable.list();
    expect(list.map(r => r.id).sort()).toEqual(
      [active.record.id, forever.record.id, short.record.id, revoked.record.id].sort(),
    );

    // Durable rows must never contain the plaintext token.
    for (const record of list) {
      const row = await store.readAuxiliaryState(`${DURABLE_API_TOKEN_PREFIX}${record.id}`);
      expect(JSON.stringify(row?.value)).not.toContain(active.token);
    }

    store.close();
  });

  it('is idempotent and never overwrites a newer durable revocation', async () => {
    const { store, tokensPath, clock } = setup();
    const legacy = createApiToken({
      name: 'legacy', scopes: ['status:read'], ttl: '90d',
      tokensPath, now: () => clock.value,
    });

    const first = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath });
    expect(first.imported).toBe(1);

    // After migration the operator revokes through the NEW durable backend.
    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    const revoked = await durable.revoke(legacy.record.id);
    expect(revoked.alreadyRevoked).toBe(false);

    // A re-run reads the frozen local file whose record is still active; the
    // create-only migration must not resurrect the durable revocation.
    const second = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:2', tokensPath });
    expect(second.imported).toBe(0);
    expect(second.existing).toBe(1);

    const listed = await durable.list();
    expect(listed.find(r => r.id === legacy.record.id)?.status).toBe('revoked');
    expect(await durable.verify(legacy.token)).toEqual({ ok: false, reason: 'revoked' });

    store.close();
  });

  it('returns zeros when the local file is absent and converges under concurrent migrators', async () => {
    const first = setup();
    const empty = await migrateLocalApiTokensIntoDurable({
      store: first.store, ownerId: 'm:1', tokensPath: first.tokensPath,
    });
    expect(empty).toEqual({ total: 0, imported: 0, existing: 0, failed: 0 });
    first.store.close();

    const second = setup();
    createApiToken({ name: 'a', scopes: ['status:read'], tokensPath: second.tokensPath, now: () => second.clock.value });
    createApiToken({ name: 'b', scopes: ['status:read'], tokensPath: second.tokensPath, now: () => second.clock.value });

    const [r1, r2] = await Promise.all([
      migrateLocalApiTokensIntoDurable({ store: second.store, ownerId: 'm-a:1', tokensPath: second.tokensPath }),
      migrateLocalApiTokensIntoDurable({ store: second.store, ownerId: 'm-b:2', tokensPath: second.tokensPath }),
    ]);
    expect(r1.failed + r2.failed).toBe(0);
    // Each of the two records is created exactly once; the racing migrator gets
    // create-only conflict and counts it as existing.
    expect(r1.imported + r2.imported).toBe(2);

    const page = await second.store.listAuxiliaryStates!({
      prefix: DURABLE_API_TOKEN_PREFIX, limit: 256,
    });
    expect(page.records).toHaveLength(2);
    second.store.close();
  });

  it('R5-P1: migrated rows are GC-exempt and never re-imported after retention', async () => {
    const { store, tokensPath, clock } = setup();
    const legacy = createApiToken({
      name: 'never-expires', scopes: ['status:read'], ttl: 'never',
      tokensPath, now: () => clock.value,
    });

    const first = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath });
    expect(first.imported).toBe(1);
    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await durable.verify(legacy.token)).toMatchObject({ ok: true });

    await durable.revoke(legacy.record.id);
    const second = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:2', tokensPath });
    expect(second.imported).toBe(0);
    expect(await durable.verify(legacy.token)).toEqual({ ok: false, reason: 'revoked' });

    // Advance past the 30-day retention grace and run the unified GC. The
    // migrated row is the permanent ledger and must be retained.
    clock.value += 31 * 24 * 60 * 60_000;
    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc:1', now: () => clock.value });
    const sweep = await gc.sweepOnce();
    expect(sweep.byNamespace['api-token']?.deleted ?? 0).toBe(0);
    const row = await store.readAuxiliaryState(`${DURABLE_API_TOKEN_PREFIX}${legacy.record.id}`);
    expect(row).toBeDefined();
    expect((row?.value as { migrated?: boolean }).migrated).toBe(true);

    // A later Dashboard restart / CLI migration must not re-import the frozen
    // local active record and resurrect the durable revocation.
    const third = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:3', tokensPath });
    expect(third.imported).toBe(0);
    expect(third.existing).toBe(1);
    const restarted = createDurableApiTokenStore({
      store, ownerId: 'dashboard:2', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await restarted.verify(legacy.token)).toEqual({ ok: false, reason: 'revoked' });

    store.close();
  });

  it('R5-P1b: a failed token write commits nothing and a retry imports the token', async () => {
    const { store, tokensPath, clock } = setup();
    const legacy = createApiToken({
      name: 'write-fails', scopes: ['status:read'], ttl: 'never',
      tokensPath, now: () => clock.value,
    });

    const baseWrite = store.writeAuxiliaryState.bind(store);
    let failNext = true;
    store.writeAuxiliaryState = (async (input: Parameters<typeof store.writeAuxiliaryState>[0]) => {
      if (failNext && input.expectedRevision === null) {
        failNext = false;
        throw new Error('injected durable write outage');
      }
      return baseWrite(input);
    }) as typeof store.writeAuxiliaryState;

    const failed = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath });
    expect(failed.imported).toBe(0);
    expect(failed.failed).toBe(1);
    expect(await store.readAuxiliaryState(`${DURABLE_API_TOKEN_PREFIX}${legacy.record.id}`)).toBeUndefined();

    // Retry after the outage clears: the never-committed local record imports.
    const retried = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:2', tokensPath });
    expect(retried.imported).toBe(1);
    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await durable.verify(legacy.token)).toMatchObject({ ok: true });

    store.close();
  });

  it('R5-P1c: an incomplete migration scan aborts instead of importing on a partial set', async () => {
    const { store, tokensPath } = setup();
    createApiToken({ name: 'stall', scopes: ['status:read'], ttl: 'never', tokensPath });

    const baseList = store.listAuxiliaryStates!.bind(store);
    store.listAuxiliaryStates = (async () => ({
      records: [],
      nextStateKey: `${DURABLE_API_TOKEN_PREFIX}tok_aaaaaaaaaaaaaaaa`,
    })) as typeof store.listAuxiliaryStates;

    await expect(
      migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath }),
    ).rejects.toMatchObject({ code: 'store_unavailable' });

    store.close();
  });
});
