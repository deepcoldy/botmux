import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createApiToken, revokeApiToken } from '../src/dashboard/api-tokens.js';
import {
  DURABLE_API_TOKEN_PREFIX,
  DURABLE_API_TOKEN_SEEN_PREFIX,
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

  it('R6-P1: seen ledger survives normal GC deletion and blocks re-import', async () => {
    const { store, tokensPath, clock } = setup();
    const legacy = createApiToken({
      name: 'never-expires', scopes: ['status:read'], ttl: 'never',
      tokensPath, now: () => clock.value,
    });
    const seenKey = `${DURABLE_API_TOKEN_SEEN_PREFIX}${legacy.record.id}`;
    const tokenKey = `${DURABLE_API_TOKEN_PREFIX}${legacy.record.id}`;

    const first = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath });
    expect(first.imported).toBe(1);
    expect(await store.readAuxiliaryState(seenKey)).toBeDefined();

    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await durable.verify(legacy.token)).toMatchObject({ ok: true });
    await durable.revoke(legacy.record.id);

    const second = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:2', tokensPath });
    expect(second.imported).toBe(0);
    expect(second.existing).toBe(1);

    // Advance past the 30-day retention grace and run the unified GC. The token
    // row is deleted, but the beforeDelete hook materializes/preserves the seen
    // ledger evidence first.
    clock.value += 31 * 24 * 60 * 60_000;
    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc:1', now: () => clock.value });
    const sweep = await gc.sweepOnce();
    expect(sweep.byNamespace['api-token']?.deleted ?? 0).toBe(1);
    expect(await store.readAuxiliaryState(tokenKey)).toBeUndefined();
    expect(await store.readAuxiliaryState(seenKey)).toBeDefined();

    // A later migration must skip the id via the permanent seen ledger.
    const third = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:3', tokensPath });
    expect(third.imported).toBe(0);
    expect(third.existing).toBe(1);
    const restarted = createDurableApiTokenStore({
      store, ownerId: 'dashboard:2', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await restarted.verify(legacy.token)).toEqual({ ok: false, reason: 'invalid' });

    store.close();
  });

  it('R6-P1-corrupt: corrupt token row removed by forensic GC leaves seen evidence', async () => {
    const { store, tokensPath, clock } = setup();
    const legacy = createApiToken({
      name: 'corrupt-migrated', scopes: ['status:read'], ttl: 'never',
      tokensPath, now: () => clock.value,
    });
    const seenKey = `${DURABLE_API_TOKEN_SEEN_PREFIX}${legacy.record.id}`;
    const tokenKey = `${DURABLE_API_TOKEN_PREFIX}${legacy.record.id}`;

    const first = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath });
    expect(first.imported).toBe(1);
    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    await durable.revoke(legacy.record.id);

    // Overwrite the migrated token row with a corrupt higher-revision envelope.
    const corruptLease = await store.acquireSessionLease({
      sessionKey: tokenKey, ownerId: 'corrupt-writer', leaseDurationMs: 10_000,
    });
    if (corruptLease.kind !== 'acquired') throw new Error('expected lease');
    const corruptWrite = await store.writeAuxiliaryState({
      lease: corruptLease.lease,
      expectedRevision: 2,
      value: { version: 1, type: 'botmux.api-token', id: legacy.record.id } as unknown as Parameters<typeof store.writeAuxiliaryState>[0]['value'],
    });
    expect(corruptWrite.kind).toBe('written');
    await store.releaseSessionLease(corruptLease.lease);

    // Corrupt forensic retention is 24h from the row's updatedAt.
    clock.value += 24 * 60 * 60_000 + 1;
    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc:1', now: () => clock.value });
    const sweep = await gc.sweepOnce();
    expect(sweep.byNamespace['api-token']?.deleted ?? 0).toBe(1);
    expect(await store.readAuxiliaryState(tokenKey)).toBeUndefined();
    // The safe-delete hook persisted the seen evidence before removing the row.
    expect(await store.readAuxiliaryState(seenKey)).toBeDefined();

    const remigrated = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:2', tokensPath });
    expect(remigrated.imported).toBe(0);
    const restarted = createDurableApiTokenStore({
      store, ownerId: 'dashboard:2', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await restarted.verify(legacy.token)).toEqual({ ok: false, reason: 'invalid' });

    store.close();
  });

  it('R6-P1-gc-backstop: GC materializes missing seen evidence before deleting a token row', async () => {
    const { store, tokensPath, clock } = setup();
    const legacy = createApiToken({
      name: 'seen-write-fails', scopes: ['status:read'], ttl: 'never',
      tokensPath, now: () => clock.value,
    });
    const seenKey = `${DURABLE_API_TOKEN_SEEN_PREFIX}${legacy.record.id}`;
    const tokenKey = `${DURABLE_API_TOKEN_PREFIX}${legacy.record.id}`;

    // Fail ONLY the first seen-ledger write (after the token row committed).
    const baseWrite = store.writeAuxiliaryState.bind(store);
    let failSeenOnce = true;
    store.writeAuxiliaryState = (async (input: Parameters<typeof store.writeAuxiliaryState>[0]) => {
      if (failSeenOnce && input.lease.sessionKey.startsWith(DURABLE_API_TOKEN_SEEN_PREFIX)) {
        failSeenOnce = false;
        throw new Error('injected seen-ledger outage');
      }
      return baseWrite(input);
    }) as typeof store.writeAuxiliaryState;

    const first = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:1', tokensPath });
    expect(first.imported).toBe(1);
    expect(first.failed).toBe(1); // seen evidence not persisted yet
    expect(await store.readAuxiliaryState(tokenKey)).toBeDefined();
    expect(await store.readAuxiliaryState(seenKey)).toBeUndefined();

    // Revoke the token durably, then let retention GC remove the token row.
    const durable = createDurableApiTokenStore({
      store, ownerId: 'dashboard:1', now: () => clock.value, sleep: async () => undefined,
    });
    await durable.revoke(legacy.record.id);
    clock.value += 31 * 24 * 60 * 60_000;

    const gc = createDurableAuxiliaryGc({ store, ownerId: 'gc:1', now: () => clock.value });
    const sweep = await gc.sweepOnce();
    expect(sweep.byNamespace['api-token']?.deleted ?? 0).toBe(1);
    expect(await store.readAuxiliaryState(tokenKey)).toBeUndefined();
    // The GC beforeDelete hook persisted the seen evidence before the delete.
    expect(await store.readAuxiliaryState(seenKey)).toBeDefined();

    // Re-migration must not resurrect the frozen local active record.
    const remigrated = await migrateLocalApiTokensIntoDurable({ store, ownerId: 'm:2', tokensPath });
    expect(remigrated.imported).toBe(0);
    const restarted = createDurableApiTokenStore({
      store, ownerId: 'dashboard:2', now: () => clock.value, sleep: async () => undefined,
    });
    expect(await restarted.verify(legacy.token)).toEqual({ ok: false, reason: 'invalid' });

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
