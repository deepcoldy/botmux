import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile as fsReadFile, realpath as fsRealpath, open as fsOpen } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DurableConfigBusyError,
  DurableConfigReadCapacityError,
  attributedWriterId,
  createDurableConfigCoordinator,
  isValidConfigActor,
  parseAttributedWriterId,
  type ConfigActor,
  type DurableConfigInspection,
  type DurableConfigScope,
} from '../src/services/durable-config-coordinator.js';
import { committedConfigInspector } from '../src/services/durable-config-reload-source.js';
import { startDurableConfigReloadWatcher } from '../src/services/durable-config-reload-watcher.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { mutateBotsJsonAtomic } from '../src/setup/bots-store.js';
import { readGlobalConfigDocument } from '../src/global-config.js';
import type {
  DurableAuxiliaryStateRecord,
  DurableJson,
} from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const dirs: string[] = [];

function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function contentSha256(path: string): string {
  return sha256Hex(readFileSync(path));
}

function canonicalPathSha256(path: string): string {
  const normalized = resolve(path);
  return sha256Hex(join(realpathSync(dirname(normalized)), basename(normalized)));
}

function lexicalPathSha256(path: string): string {
  return sha256Hex(resolve(path));
}

function swapSymlinkAtomic(linkPath: string, targetDir: string): void {
  const tmpLink = `${linkPath}.swap-${process.pid}-${Math.random().toString(16).slice(2)}`;
  symlinkSync(targetDir, tmpLink, 'dir');
  renameSync(tmpLink, linkPath);
}

function makeDir(prefix = 'botmux-cfg-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function seedRawCasRecord(
  store: SqliteDurableCoordinationStore,
  scope: DurableConfigScope,
  value: DurableJson,
): Promise<DurableAuxiliaryStateRecord> {
  const key = `auxiliary::config-cas::${scope}`;
  const acquired = await store.acquireSessionLease({
    sessionKey: key,
    ownerId: 'seed-writer',
    leaseDurationMs: 300_000,
  });
  if (acquired.kind !== 'acquired') throw new Error('failed to acquire seed lease');
  try {
    const existing = await store.readAuxiliaryState(key);
    const result = await store.writeAuxiliaryState({
      lease: acquired.lease,
      expectedRevision: existing?.revision ?? null,
      value,
    });
    if (result.kind !== 'written') throw new Error(`seed write failed: ${result.kind}`);
    return result.record;
  } finally {
    await store.releaseSessionLease(acquired.lease);
  }
}

function createFixture(options?: {
  now?: () => number;
  inspectReadTimeoutMs?: number;
  fs?: {
    readFile?: (path: string) => Promise<Buffer>;
    realpath?: (path: string) => Promise<string>;
  };
  initialJson?: string;
}) {
  let clock = 1_800_000_000_000;
  const dir = makeDir();
  const path = join(dir, 'config.json');
  writeFileSync(path, options?.initialJson ?? '{"lang":"zh"}\n');
  const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), {
    now: () => clock,
  });
  const coordinator = createDurableConfigCoordinator({
    store,
    ownerId: 'coord-owner',
    now: options?.now ?? (() => clock),
    inspectReadTimeoutMs: options?.inspectReadTimeoutMs,
    fs: options?.fs,
  });
  return {
    dir,
    path,
    store,
    coordinator,
    setClock: (ts: number) => { clock = ts; },
    getClock: () => clock,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('durable config coordinator hardening: actor attribution bounds', () => {
  it('rejects actors whose formatted suffix leaves no room for ownerId and keeps attributedWriterId <= 256 bytes', () => {
    // ' via=' (5) + ' actor=' (7) = 12 bytes of overhead.
    // Max total suffix is 255 bytes => via.length + id.length <= 243.
    const maxValidActor: ConfigActor = { via: 'v'.repeat(128), id: 'i'.repeat(115) }; // 12 + 243 = 255
    const exactOverflowActor: ConfigActor = { via: 'v'.repeat(128), id: 'i'.repeat(116) }; // 12 + 244 = 256
    const worstCaseActor: ConfigActor = { via: 'v'.repeat(128), id: 'i'.repeat(128) }; // 12 + 256 = 268

    expect(isValidConfigActor(maxValidActor)).toBe(true);
    expect(isValidConfigActor(exactOverflowActor)).toBe(false);
    expect(isValidConfigActor(worstCaseActor)).toBe(false);
    expect(isValidConfigActor({ via: 123 as unknown as string, id: 'u1' })).toBe(false);

    const atBoundary = attributedWriterId('owner-prefix', maxValidActor);
    expect(atBoundary.length).toBe(256);
    expect(atBoundary.startsWith('o via=')).toBe(true);
    expect(parseAttributedWriterId(atBoundary)).toEqual({
      ownerId: 'o',
      actor: maxValidActor,
    });

    const fromWorstCase = attributedWriterId('owner-prefix', worstCaseActor);
    expect(fromWorstCase).toBe('owner-prefix');
    expect(fromWorstCase.length).toBeLessThanOrEqual(256);

    const fromExactOverflow = attributedWriterId('owner-prefix', exactOverflowActor);
    expect(fromExactOverflow).toBe('owner-prefix');
    expect(fromExactOverflow.length).toBeLessThanOrEqual(256);

    const fromLongOwner = attributedWriterId('x'.repeat(300), worstCaseActor);
    expect(fromLongOwner.length).toBe(256);
  });

  it('rejects a legacy zero-argument mutation before executing or writing CAS state', async () => {
    const { path, store, coordinator } = createFixture();
    const mutation = vi.fn(async () => undefined);
    await expect(coordinator.run({ scope: 'global', path, mutation }))
      .rejects.toThrow('durable_config_mutation_path_required');
    expect(mutation).not.toHaveBeenCalled();
    expect(await store.readAuxiliaryState('auxiliary::config-cas::global')).toBeUndefined();
    await store.close();
  });

  it('does not corrupt the CAS audit ring when run() or reconcile() receives an overlong actor', async () => {
    const { path, store, coordinator } = createFixture();
    const overlongActor: ConfigActor = { via: 'v'.repeat(128), id: 'i'.repeat(128) };

    await coordinator.run({
      scope: 'global',
      path,
      actor: overlongActor,
      mutation: async _boundPath => {
        writeFileSync(path, '{"lang":"en"}\n');
      },
    });

    const afterRun = await coordinator.inspect({ scope: 'global', path });
    expect(afterRun.status).toBe('in_sync');
    const committedSha = contentSha256(path);

    // Out-of-band edit followed by reconcile() with the same overlong actor.
    writeFileSync(path, '{"lang":"fr"}\n');
    const driftedSha = contentSha256(path);
    const reconciled = await coordinator.reconcile({
      scope: 'global',
      path,
      expectedCommittedSha256: committedSha,
      expectedFileSha256: driftedSha,
      actor: overlongActor,
    });
    expect(reconciled.status).toBe('in_sync');

    const afterReconcile = await coordinator.inspect({ scope: 'global', path });
    expect(afterReconcile.status).toBe('in_sync');
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const audit = (record?.value as { audit: Array<{ writerId: string }> }).audit;
    expect(audit).toHaveLength(2);
    for (const entry of audit) {
      expect(entry.writerId.length).toBeGreaterThan(0);
      expect(entry.writerId.length).toBeLessThanOrEqual(256);
    }
    await store.close();
  });
});

describe('durable config coordinator hardening: changedPaths & strict record parsing', () => {
  it('normalizes empty keys and >512-char keys across global, bots, and group-context scopes without poisoning CAS reads', async () => {
    const { dir, path, store, coordinator } = createFixture();
    const sharedPrefix = 'k'.repeat(500);
    const longKeyA = `${sharedPrefix}_alpha_suffix_1234567890`;
    const longKeyB = `${sharedPrefix}_beta__suffix_1234567890`;

    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => {
        writeFileSync(path, JSON.stringify({
          '': 'empty-key-value',
          [longKeyA]: 1,
          [longKeyB]: 2,
        }) + '\n');
      },
    });

    expect((await coordinator.inspect({ scope: 'global', path })).status).toBe('in_sync');
    expect((await coordinator.readCommitted({ scope: 'global' })).phase).toBe('committed');

    // Follow-up run proves the stored audit ring parses cleanly on subsequent writes.
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => undefined,
    });

    const globalRecord = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const globalPaths = (globalRecord?.value as { audit: Array<{ changedPaths: string[] }> }).audit[0]!.changedPaths;
    expect(globalPaths).toContain('<empty-key>');
    const hashedEntries = globalPaths.filter(p => p.startsWith('#'));
    expect(hashedEntries).toHaveLength(2);
    for (const entry of hashedEntries) {
      expect(entry.length).toBe(512);
      expect(entry).toMatch(/^#.*:\d+:[0-9a-f]{64}$/);
    }
    expect(new Set(hashedEntries).size).toBe(2);

    // group-context with >512-char composite key (botConfigs.<appId>.<chatId>.<field>)
    const groupPath = join(dir, 'group-context.json');
    await coordinator.run({
      scope: 'group-context',
      path: groupPath,
      mutation: async _boundPath => {
        writeFileSync(groupPath, JSON.stringify({
          schemaVersion: 1,
          configs: {},
          botConfigs: {
            ['app_'.padEnd(220, 'a')]: {
              ['oc_'.padEnd(220, 'c')]: {
                ['field_'.padEnd(150, 'f')]: true,
              },
            },
          },
        }) + '\n');
      },
    });
    expect((await coordinator.inspect({ scope: 'group-context', path: groupPath })).status).toBe('in_sync');

    // bots with >512-char composite key (<larkAppId>.<field>)
    const botsPath = join(dir, 'bots.json');
    await coordinator.run({
      scope: 'bots',
      path: botsPath,
      mutation: async _boundPath => {
        writeFileSync(botsPath, JSON.stringify([
          { larkAppId: 'cli_'.padEnd(300, 'b'), ['setting_'.padEnd(260, 's')]: true },
        ]) + '\n');
      },
    });
    expect((await coordinator.inspect({ scope: 'bots', path: botsPath })).status).toBe('in_sync');

    await store.close();
  });

  it('does not coalesce an empty key with a literal empty-key placeholder', async () => {
    const emptyFixture = createFixture();
    await emptyFixture.coordinator.run({
      scope: 'global',
      path: emptyFixture.path,
      mutation: async _boundPath => {
        writeFileSync(emptyFixture.path, JSON.stringify({ '': 1, '<empty-key>': 2 }) + '\n');
      },
    });
    const emptyRecord = await emptyFixture.store.readAuxiliaryState('auxiliary::config-cas::global');
    const emptyAudit = (emptyRecord?.value as { audit: Array<{ changedPaths: string[] }> }).audit;
    expect(emptyAudit[0]?.changedPaths).toHaveLength(3);
    expect(new Set(emptyAudit[0]?.changedPaths).size).toBe(3);
    expect(emptyAudit[0]?.changedPaths).toContain('<empty-key>');
    expect(emptyAudit[0]?.changedPaths).toContain('=<empty-key>');
    await emptyFixture.store.close();
  });

  it('escapes reserved audit prefixes without changing ordinary key names', async () => {
    const { path, store, coordinator } = createFixture();
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => {
        writeFileSync(path, JSON.stringify({ plain: 1, '=eq': 2, '#hash': 3, '<angle>': 4 }) + '\n');
      },
    });
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const audit = (record?.value as { audit: Array<{ changedPaths: string[] }> }).audit;
    expect(audit[0]?.changedPaths).toHaveLength(5);
    for (const expected of ['plain', 'lang', '==eq', '=#hash', '=<angle>']) {
      expect(audit[0]?.changedPaths).toContain(expected);
    }
    expect(audit[0]?.changedPaths).not.toContain('=plain');
    await store.close();
  });

  it('does not coalesce a long key with a literal copy of its encoded audit path', async () => {
    const longFixture = createFixture();
    const longKey = 'k'.repeat(520);
    await longFixture.coordinator.run({
      scope: 'global',
      path: longFixture.path,
      mutation: async _boundPath => { writeFileSync(longFixture.path, JSON.stringify({ [longKey]: 1 }) + '\n'); },
    });
    const firstRecord = await longFixture.store.readAuxiliaryState('auxiliary::config-cas::global');
    const firstAudit = (firstRecord?.value as { audit: Array<{ changedPaths: string[] }> }).audit;
    const encodedLongKey = firstAudit[0]?.changedPaths[0];
    expect(encodedLongKey).toBeTruthy();

    // Remove the original long key while adding a distinct literal key whose
    // name is exactly the earlier encoded representation. Both changes must
    // survive in the audit instead of being deduplicated into one string.
    await longFixture.coordinator.run({
      scope: 'global',
      path: longFixture.path,
      mutation: async _boundPath => {
        writeFileSync(longFixture.path, JSON.stringify({ [encodedLongKey!]: 2 }) + '\n');
      },
    });
    const secondRecord = await longFixture.store.readAuxiliaryState('auxiliary::config-cas::global');
    const secondAudit = (secondRecord?.value as { audit: Array<{ changedPaths: string[] }> }).audit;
    expect(secondAudit[1]?.changedPaths).toHaveLength(2);
    expect(new Set(secondAudit[1]?.changedPaths).size).toBe(2);
    expect(secondAudit[1]?.changedPaths).toContain(encodedLongKey);
    await longFixture.store.close();
  });

  it('keeps truncated audit hashes distinct for different lone-surrogate keys', async () => {
    const { path, store, coordinator } = createFixture();
    const high = `${'k'.repeat(512)}\u{d800}`;
    const low = `${'k'.repeat(512)}\u{dc00}`;
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => {
        writeFileSync(path, JSON.stringify({ [high]: 1, [low]: 2 }) + '\n');
      },
    });
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')))).toHaveLength(2);
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const audit = (record?.value as { audit: Array<{ changedPaths: string[] }> }).audit;
    const hashed = audit[0]?.changedPaths.filter(path => path.startsWith('#'));
    expect(hashed).toHaveLength(2);
    expect(new Set(hashed).size).toBe(2);
    for (const entry of hashed ?? []) expect(entry).toMatch(/^#.*:\d+:[0-9a-f]{64}$/);
    await store.close();
  });

  it('rejects non-number timestamps and non-string outcomes instead of coercing them', async () => {
    const { path, store, coordinator } = createFixture();
    const digest = contentSha256(path);
    const pHash = canonicalPathSha256(path);
    const baseRecord = {
      version: 2,
      type: 'botmux.config.cas',
      scope: 'global',
      pathSha256: pHash,
      phase: 'committed',
      operationId: 'op-1',
      baseSha256: digest,
      contentSha256: digest,
      updatedAt: 1000,
      audit: [],
    };

    for (const badUpdatedAt of [null, '', false, [], '1000']) {
      await seedRawCasRecord(store, 'global', {
        ...baseRecord,
        updatedAt: badUpdatedAt as unknown as number,
      } as unknown as DurableJson);
      await expect(coordinator.readCommitted({ scope: 'global' }))
        .rejects.toThrow('durable config CAS updatedAt is invalid');
    }

    for (const badCommittedAt of [null, '', false, [], '1000']) {
      await seedRawCasRecord(store, 'global', {
        ...baseRecord,
        audit: [{
          operationId: 'op-1',
          writerId: 'owner',
          outcome: 'committed',
          baseSha256: digest,
          contentSha256: digest,
          changedPaths: [],
          committedAt: badCommittedAt,
        }],
      } as unknown as DurableJson);
      await expect(coordinator.readCommitted({ scope: 'global' }))
        .rejects.toThrow('durable config audit[0] committedAt is invalid');
    }

    await seedRawCasRecord(store, 'global', {
      ...baseRecord,
      audit: [{
        operationId: 'op-1',
        writerId: 'owner',
        outcome: ['committed'],
        baseSha256: digest,
        contentSha256: digest,
        changedPaths: [],
        committedAt: 1000,
      }],
    } as unknown as DurableJson);
    await expect(coordinator.readCommitted({ scope: 'global' }))
      .rejects.toThrow('durable config audit[0] outcome is invalid');

    await store.close();
  });
});

describe('durable config coordinator hardening: symlink TOCTOU and v2 prepared migration', () => {
  it('fails closed when a parent symlink switches while reconcile() is queued behind another writer', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeFileSync(join(dirA, 'config.json'), '{"env":"A"}\n');
    writeFileSync(join(dirB, 'config.json'), '{"env":"B"}\n');
    const linkDir = join(root, 'active');
    symlinkSync(dirA, linkDir, 'dir');
    const linkConfigPath = join(linkDir, 'config.json');

    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'toctou-reconcile' });

    await coordinator.run({ scope: 'global', path: linkConfigPath, mutation: async _boundPath => undefined });
    const committedSha = contentSha256(join(dirA, 'config.json'));
    const dirBSha = contentSha256(join(dirB, 'config.json'));
    const dirAPathSha = canonicalPathSha256(linkConfigPath);

    let enteredFirst!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const holder = coordinator.run({
      scope: 'global',
      path: linkConfigPath,
      mutation: async _boundPath => {
        enteredFirst();
        await firstGate;
      },
    });
    await firstEntered;

    // Queue reconcile() while symlink still points to dirA.
    const queuedReconcile = coordinator.reconcile({
      scope: 'global',
      path: linkConfigPath,
      expectedCommittedSha256: committedSha,
      expectedFileSha256: dirBSha,
    });
    // Prevent unhandled rejection before our explicit expect().
    queuedReconcile.catch(() => undefined);

    // Switch symlink to dirB before holder releases localTails & lease.
    swapSymlinkAtomic(linkDir, dirB);
    releaseFirst();
    // Holder also catches the mutation-period symlink swap!
    await expect(holder).rejects.toThrow('durable_config_path_mismatch');

    // Re-seed clean committed record for dirA? Actually holder left record in prepared!
    // Let's also verify reconcile fails closed (either path mismatch or requires committed).
    await expect(queuedReconcile).rejects.toThrow(/durable_config_path_mismatch|durable_config_reconcile_requires_committed_v2/);

    // Verify with a clean holder that swaps symlink AFTER holder finishes its own after-snapshot
    // by testing a separate fixture where holder finishes before swap? No, even cleaner:
    // test reconcile queued while holder holds distributed lease via another coordinator or
    // via localTails where swap happens right after holder commits.
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect((record?.value as { pathSha256: string }).pathSha256).toBe(dirAPathSha);
    expect((record?.value as { contentSha256: string }).contentSha256).toBe(committedSha);
    await store.close();
  });

  it('rejects queued reconcile() with durable_config_path_mismatch when symlink switches before lease entry', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeFileSync(join(dirA, 'config.json'), '{"env":"A"}\n');
    writeFileSync(join(dirB, 'config.json'), '{"env":"B"}\n');
    const linkDir = join(root, 'active');
    symlinkSync(dirA, linkDir, 'dir');
    const linkConfigPath = join(linkDir, 'config.json');

    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'reconcile-queued' });

    await coordinator.run({ scope: 'global', path: linkConfigPath, mutation: async _boundPath => undefined });
    const committedSha = contentSha256(join(dirA, 'config.json'));
    const dirBSha = contentSha256(join(dirB, 'config.json'));
    const dirAPathSha = canonicalPathSha256(linkConfigPath);

    // Hold localTails using a clean run() on dirA's canonical path directly so swapping linkDir does not affect holder.
    let enteredFirst!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const holder = coordinator.run({
      scope: 'global',
      path: join(dirA, 'config.json'),
      mutation: async _boundPath => {
        enteredFirst();
        await firstGate;
      },
    });
    await firstEntered;

    // Queue reconcile on linkConfigPath while linkDir still points to dirA.
    const queued = coordinator.reconcile({
      scope: 'global',
      path: linkConfigPath,
      expectedCommittedSha256: committedSha,
      expectedFileSha256: dirBSha,
    });
    queued.catch(() => undefined);

    // Repoint symlink to dirB while reconcile() is waiting in localTails.
    swapSymlinkAtomic(linkDir, dirB);
    releaseFirst();
    await holder;

    await expect(queued).rejects.toThrow('durable_config_path_mismatch');
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect(record?.value).toMatchObject({
      phase: 'committed',
      pathSha256: dirAPathSha,
      contentSha256: committedSha,
    });
    await store.close();
  });

  it('rejects queued run() and in-mutation symlink switch with durable_config_path_mismatch', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeFileSync(join(dirA, 'config.json'), '{"env":"A"}\n');
    writeFileSync(join(dirB, 'config.json'), '{"env":"B"}\n');
    const linkDir = join(root, 'active');
    symlinkSync(dirA, linkDir, 'dir');
    const linkConfigPath = join(linkDir, 'config.json');

    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'run-toctou' });

    await coordinator.run({ scope: 'global', path: linkConfigPath, mutation: async _boundPath => undefined });
    const dirASha = contentSha256(join(dirA, 'config.json'));
    const dirBSha = contentSha256(join(dirB, 'config.json'));
    const dirAPathSha = canonicalPathSha256(linkConfigPath);

    // Case 1: Symlink switched while second run() is queued in localTails.
    let enteredFirst!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const holder = coordinator.run({
      scope: 'global',
      path: join(dirA, 'config.json'),
      mutation: async _boundPath => {
        enteredFirst();
        await firstGate;
      },
    });
    await firstEntered;

    const queuedMutation = vi.fn(async (_boundPath: string) => undefined);
    const queuedRun = coordinator.run({
      scope: 'global',
      path: linkConfigPath,
      mutation: queuedMutation,
    });
    queuedRun.catch(() => undefined);

    swapSymlinkAtomic(linkDir, dirB);
    releaseFirst();
    await holder;

    await expect(queuedRun).rejects.toThrow('durable_config_path_mismatch');
    expect(queuedMutation).not.toHaveBeenCalled();

    // Restore symlink to dirA and test Case 2: symlink switched INSIDE mutation().
    swapSymlinkAtomic(linkDir, dirA);
    await expect(coordinator.run({
      scope: 'global',
      path: linkConfigPath,
      mutation: async _boundPath => {
        swapSymlinkAtomic(linkDir, dirB);
      },
    })).rejects.toThrow('durable_config_path_mismatch');

    // CAS record must NOT have committed dirB's content or path hash.
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect(record?.value).toMatchObject({
      phase: 'prepared',
      pathSha256: dirAPathSha,
      contentSha256: dirASha,
    });
    expect((record?.value as { contentSha256: string }).contentSha256).not.toBe(dirBSha);
    await store.close();
  });

  it('fails closed when realpath shifts mid-snapshot or right before reconcile() commit', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeFileSync(join(dirA, 'config.json'), '{"v":1}\n');
    writeFileSync(join(dirB, 'config.json'), '{"v":2}\n');

    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const configPath = join(dirA, 'config.json');

    // Initialize clean committed state on dirA.
    const plain = createDurableConfigCoordinator({ store, ownerId: 'plain' });
    await plain.run({ scope: 'global', path: configPath, mutation: async _boundPath => undefined });
    const committedSha = contentSha256(configPath);
    writeFileSync(configPath, '{"v":3}\n');
    const driftedSha = contentSha256(configPath);

    // Shift realpath between the post-snapshot check and the pre-commit check in reconcile().
    let realpathCalls = 0;
    const realDirA = realpathSync(dirA);
    const realDirB = realpathSync(dirB);
    const shifting = createDurableConfigCoordinator({
      store,
      ownerId: 'shifting-reconcile',
      fs: {
        realpath: async () => {
          realpathCalls += 1;
          // Calls 1 & 2: snapshotWithStablePath (before & after) => dirA
          // Call 3: beforeCommitPath => dirB
          return realpathCalls <= 2 ? realDirA : realDirB;
        },
      },
    });

    await expect(shifting.reconcile({
      scope: 'global',
      path: configPath,
      expectedCommittedSha256: committedSha,
      expectedFileSha256: driftedSha,
    })).rejects.toThrow('durable_config_path_mismatch');

    const committed = await plain.readCommitted({ scope: 'global' });
    expect(committed.committedSha256).toBe(committedSha);
    await store.close();
  });

  it.each(['run', 'reconcile'] as const)('rejects a real A-B-A parent symlink swap during %s snapshot', async mode => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const bytesA = Buffer.from('{"origin":"A"}\n');
    const bytesB = Buffer.from('{"origin":"B"}\n');
    writeFileSync(join(dirA, 'config.json'), bytesA);
    writeFileSync(join(dirB, 'config.json'), bytesB);
    const linkDir = join(root, 'alias');
    symlinkSync(dirA, linkDir, 'dir');
    const path = join(linkDir, 'config.json');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));

    try {
      const normal = createDurableConfigCoordinator({ store, ownerId: `aba-normal-${mode}` });
      await normal.run({ scope: 'global', path, mutation: async _boundPath => undefined });
      const initialRecord = await store.readAuxiliaryState('auxiliary::config-cas::global');
      const initial = initialRecord?.value as {
        pathSha256: string;
        contentSha256: string;
      };
      expect(initial.contentSha256).toBe(sha256Hex(bytesA));

      const triggerRead = mode === 'run' ? 2 : 1;
      let openCalls = 0;
      let readCalls = 0;
      const racing = createDurableConfigCoordinator({
        store,
        ownerId: `aba-racing-${mode}`,
        fs: {
          open: async target => {
            openCalls += 1;
            if (openCalls === triggerRead) swapSymlinkAtomic(linkDir, dirB);
            return fsOpen(target, 'r');
          },
          readFile: async (target, handle) => {
            readCalls += 1;
            if (readCalls !== triggerRead) return handle ? handle.readFile() : fsReadFile(target);
            // The old implementation reaches this hook without a handle and
            // reads B by pathname. The fixed implementation already opened B
            // above and must read those bytes from the returned file handle.
            if (!handle) swapSymlinkAtomic(linkDir, dirB);
            try {
              return handle ? await handle.readFile() : await fsReadFile(target);
            } finally {
              swapSymlinkAtomic(linkDir, dirA);
            }
          },
        },
      });

      const operation = mode === 'run'
        ? racing.run({ scope: 'global', path, mutation: async _boundPath => undefined })
        : racing.reconcile({
            scope: 'global',
            path,
            expectedCommittedSha256: initial.contentSha256,
            expectedFileSha256: sha256Hex(bytesB),
          });
      await expect(operation).rejects.toThrow('durable_config_path_mismatch');
      expect(openCalls).toBe(triggerRead);
      expect(readCalls).toBe(triggerRead);

      const after = await store.readAuxiliaryState('auxiliary::config-cas::global');
      expect(after?.value).toMatchObject({
        phase: mode === 'run' ? 'prepared' : 'committed',
        pathSha256: initial.pathSha256,
        contentSha256: initial.contentSha256,
      });
      expect(readFileSync(join(dirA, 'config.json'))).toEqual(bytesA);
      expect(readFileSync(join(dirB, 'config.json'))).toEqual(bytesB);
    } finally {
      await store.close();
    }
  });

  it('keeps run snapshot bytes bound to the opened fd across an A-B-A alias swap', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const bytesA = Buffer.from('{"origin":"A"}\n');
    const bytesB = Buffer.from('{"origin":"B"}\n');
    writeFileSync(join(dirA, 'config.json'), bytesA);
    writeFileSync(join(dirB, 'config.json'), bytesB);
    const linkDir = join(root, 'alias');
    symlinkSync(dirA, linkDir, 'dir');
    const path = join(linkDir, 'config.json');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));

    try {
      const normal = createDurableConfigCoordinator({ store, ownerId: 'fd-normal' });
      await normal.run({ scope: 'global', path, mutation: async _boundPath => undefined });
      let readCalls = 0;
      let secondReadUsedHandle = false;
      const racing = createDurableConfigCoordinator({
        store,
        ownerId: 'fd-racing',
        fs: {
          readFile: async (target, handle) => {
            readCalls += 1;
            if (readCalls !== 2) return handle ? handle.readFile() : fsReadFile(target);
            secondReadUsedHandle = handle !== undefined;
            swapSymlinkAtomic(linkDir, dirB);
            try {
              return handle ? await handle.readFile() : await fsReadFile(target);
            } finally {
              swapSymlinkAtomic(linkDir, dirA);
            }
          },
        },
      });
      await racing.run({ scope: 'global', path, mutation: async _boundPath => undefined });
      expect(readCalls).toBe(2);

      const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
      expect(record?.value).toMatchObject({
        phase: 'committed',
        contentSha256: sha256Hex(bytesA),
      });
      expect(secondReadUsedHandle).toBe(true);
      expect((await normal.inspect({ scope: 'global', path })).status).toBe('in_sync');
    } finally {
      await store.close();
    }
  });

  it('inspect never combines A path identity with bytes read from B during ABA', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const bytesA = Buffer.from('{"origin":"A"}\n');
    const bytesB = Buffer.from('{"origin":"B"}\n');
    writeFileSync(join(dirA, 'config.json'), bytesA);
    writeFileSync(join(dirB, 'config.json'), bytesB);
    const linkDir = join(root, 'alias');
    symlinkSync(dirA, linkDir, 'dir');
    const path = join(linkDir, 'config.json');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    try {
      const writer = createDurableConfigCoordinator({ store, ownerId: 'inspect-aba-writer' });
      await writer.run({ scope: 'global', path, mutation: async _boundPath => undefined });
      await writer.run({
        scope: 'global',
        path,
        mutation: async _boundPath => { writeFileSync(path, bytesB); },
      });
      // The committed generation is B, while the actual file is externally A.
      writeFileSync(path, bytesA);
      const reader = createDurableConfigCoordinator({
        store,
        ownerId: 'inspect-aba-reader',
        fs: {
          readFile: async (target, handle) => {
            swapSymlinkAtomic(linkDir, dirB);
            try {
              return handle ? await handle.readFile() : await fsReadFile(target);
            } finally {
              swapSymlinkAtomic(linkDir, dirA);
            }
          },
        },
      });
      const result = await reader.inspect({ scope: 'global', path });
      expect(result).toMatchObject({
        status: 'content_drift',
        fileSha256: sha256Hex(bytesA),
        committedSha256: sha256Hex(bytesB),
      });
    } finally {
      await store.close();
    }
  });

  it.each(['global', 'bots', 'group-context'] as const)('binds %s mutation atomic writes to the verified canonical directory', async scope => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    const bytes = (marker: string): string => {
      if (scope === 'bots') return JSON.stringify([{ larkAppId: 'cli_probe', marker }]) + '\n';
      if (scope === 'group-context') {
        return JSON.stringify({ schemaVersion: 1, configs: { oc_group: { mode: marker } } }) + '\n';
      }
      return JSON.stringify({ marker }) + '\n';
    };
    const originalA = bytes('A-original');
    const originalB = bytes('B-original');
    const writtenA = bytes('A-written');
    const committedA = scope === 'bots'
      ? JSON.stringify(JSON.parse(writtenA), null, 2) + '\n'
      : writtenA;
    writeFileSync(join(dirA, 'config.json'), originalA);
    writeFileSync(join(dirB, 'config.json'), originalB);
    const linkDir = join(root, 'alias');
    symlinkSync(dirA, linkDir, 'dir');
    const path = join(linkDir, 'config.json');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));

    try {
      const coordinator = createDurableConfigCoordinator({ store, ownerId: `bound-${scope}` });
      await coordinator.run({ scope, path, mutation: async _boundPath => undefined });
      await coordinator.run({
        scope,
        path,
        mutation: async _boundPath => {
          swapSymlinkAtomic(linkDir, dirB);
          try {
            if (scope === 'bots') {
              mutateBotsJsonAtomic(path, () => ({
                bots: JSON.parse(writtenA),
                result: undefined,
              }));
            } else {
              atomicWriteFileSync(path, writtenA, { followTargetSymlink: false });
            }
          } finally {
            swapSymlinkAtomic(linkDir, dirA);
          }
        },
      });

      expect(readFileSync(join(dirB, 'config.json'), 'utf8')).toBe(originalB);
      expect(readFileSync(join(dirA, 'config.json'), 'utf8')).toBe(committedA);
      const record = await store.readAuxiliaryState(`auxiliary::config-cas::${scope}`);
      expect(record?.value).toMatchObject({
        phase: 'committed',
        contentSha256: sha256Hex(committedA),
      });
      const audit = (record?.value as { audit: Array<{ outcome: string; changedPaths: string[] }> }).audit;
      expect(audit.at(-1)?.outcome).toBe('committed');
      expect(audit.at(-1)?.changedPaths).toEqual([
        scope === 'global' ? 'marker' : scope === 'bots' ? 'cli_probe.marker' : 'configs.oc_group.mode',
      ]);
    } finally {
      await store.close();
    }
  });

  it('refuses to auto-rebind or recover a v2 prepared record bound only to a lexical path', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    const dirB = join(root, 'dirB');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeFileSync(join(dirA, 'config.json'), '{"origin":"dirA"}\n');
    writeFileSync(join(dirB, 'config.json'), '{"origin":"dirB-untrusted"}\n');
    const linkDir = join(root, 'alias');
    symlinkSync(dirB, linkDir, 'dir');
    const linkConfigPath = join(linkDir, 'config.json');

    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'lexical-guard' });

    const dirASha = contentSha256(join(dirA, 'config.json'));
    const lexicalHash = lexicalPathSha256(linkConfigPath);
    const canonicalBHash = canonicalPathSha256(linkConfigPath);
    expect(lexicalHash).not.toBe(canonicalBHash);

    await seedRawCasRecord(store, 'global', {
      version: 2,
      type: 'botmux.config.cas',
      scope: 'global',
      pathSha256: lexicalHash,
      phase: 'prepared',
      operationId: 'interrupted-v2-lexical',
      baseSha256: dirASha,
      contentSha256: dirASha,
      updatedAt: 100,
      audit: [],
    });

    const mutation = vi.fn(async (_boundPath: string) => undefined);
    await expect(coordinator.run({
      scope: 'global',
      path: linkConfigPath,
      mutation,
    })).rejects.toThrow('durable_config_path_identity_unbound');

    expect(mutation).not.toHaveBeenCalled();
    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect(record).toMatchObject({
      revision: 1,
      value: {
        version: 2,
        phase: 'prepared',
        pathSha256: lexicalHash,
        contentSha256: dirASha,
      },
    });
    await store.close();
  });

  it('still migrates a committed v2 lexical-path record when file bytes exactly match', async () => {
    const root = makeDir();
    const dirA = join(root, 'dirA');
    mkdirSync(dirA);
    writeFileSync(join(dirA, 'config.json'), '{"origin":"dirA"}\n');
    const linkDir = join(root, 'alias');
    symlinkSync(dirA, linkDir, 'dir');
    const linkConfigPath = join(linkDir, 'config.json');

    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'lexical-committed' });

    const dirASha = contentSha256(join(dirA, 'config.json'));
    await seedRawCasRecord(store, 'global', {
      version: 2,
      type: 'botmux.config.cas',
      scope: 'global',
      pathSha256: lexicalPathSha256(linkConfigPath),
      phase: 'committed',
      operationId: 'committed-v2-lexical',
      baseSha256: dirASha,
      contentSha256: dirASha,
      updatedAt: 100,
      audit: [],
    });

    await coordinator.run({
      scope: 'global',
      path: linkConfigPath,
      mutation: async _boundPath => undefined,
    });

    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect(record?.value).toMatchObject({
      version: 2,
      phase: 'committed',
      pathSha256: canonicalPathSha256(linkConfigPath),
      contentSha256: dirASha,
    });
    await store.close();
  });
});

describe('durable config coordinator hardening: inspect read concurrency cap and timeout validation', () => {
  it('validates inspectReadTimeoutMs against safe positive 32-bit timer bounds', async () => {
    const dir = makeDir();
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, '100' as unknown as number]) {
      expect(() => createDurableConfigCoordinator({
        store,
        ownerId: 'timeout-check',
        inspectReadTimeoutMs: invalid,
      })).toThrow('durable config inspectReadTimeoutMs is invalid');
    }

    expect(() => createDurableConfigCoordinator({
      store,
      ownerId: 'timeout-min',
      inspectReadTimeoutMs: 1,
    })).not.toThrow();
    expect(() => createDurableConfigCoordinator({
      store,
      ownerId: 'timeout-max',
      inspectReadTimeoutMs: 2_147_483_647,
    })).not.toThrow();
    await store.close();
  });

  it('caps concurrent in-flight inspect reads before timeout, normalizes path aliases, and preserves readStalledSince semantics', async () => {
    const dir = makeDir();
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, '{"ok":true}\n');
    const subDir = join(dir, 'sub');
    mkdirSync(subDir);

    const pendingResolvers: Array<() => void> = [];
    const stallResolvers: Array<() => Promise<void>> = [];
    let readFileCalls = 0;
    let readStartTarget = 0;
    let notifyReadStarts = (): void => undefined;
    let excessReadTarget = 0;
    let notifyExcessRead = (): void => undefined;
    const waitForReadStarts = (count: number): Promise<void> => {
      readStartTarget = count;
      return new Promise(resolve => { notifyReadStarts = resolve; });
    };
    const waitForExcessRead = (count: number): Promise<never> => {
      excessReadTarget = count;
      return new Promise(resolve => { notifyExcessRead = resolve; })
        .then(() => { throw new Error(`unexpected readFile call ${count}: capacity overflow was admitted`); });
    };
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    let clock = 5_000;
    const coordinator = createDurableConfigCoordinator({
      store,
      ownerId: 'inspect-cap',
      now: () => clock,
      inspectReadTimeoutMs: 60_000,
      fs: {
        readFile: (target) => {
          readFileCalls += 1;
          if (readFileCalls === readStartTarget) notifyReadStarts();
          if (readFileCalls === excessReadTarget) notifyExcessRead();
          return new Promise<Buffer>((resolveRead, rejectRead) => {
            pendingResolvers.push(() => {
              fsReadFile(target).then(resolveRead, rejectRead);
            });
          });
        },
        realpath: (target) => fsRealpath(target),
      },
    });

    const capture = <T,>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> =>
      promise.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );

    try {
      // Launch 5 concurrent inspects on the same path using unnormalized aliases BEFORE any timeout fires.
      const aliases = [
        configPath,
        join(dir, '.', 'config.json'),
        `${dir}//config.json`,
        join(subDir, '..', 'config.json'),
        configPath,
      ];
      const twoReadsStarted = waitForReadStarts(2);
      const thirdReadStarted = waitForExcessRead(3);
      const settled = aliases.map(p => capture(coordinator.inspect({ scope: 'global', path: p })));
      await twoReadsStarted;

      // Per-path cap is 2: calls 3, 4, 5 must reject before another read starts.
      const overflows = await Promise.race([
        Promise.all(settled.slice(2)),
        thirdReadStarted,
      ]);
      expect(readFileCalls).toBe(2);
      expect(coordinator.readStalledSince?.()).toBeUndefined();
      for (const res of overflows) {
        expect(res.ok).toBe(false);
        if (!res.ok) expect((res.error as Error).message).toBe('durable_config_read_capacity');
      }

      // Release the 2 in-flight reads; both resolve and slots drain completely.
      for (const release of pendingResolvers.splice(0)) release();
      const first = await settled[0]!;
      const second = await settled[1]!;
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (first.ok) expect(first.value.status).toBe('uninitialized');
      if (second.ok) expect(second.value.status).toBe('uninitialized');

      // Global cap across distinct paths is 3.
      const p1 = join(dir, 'p1.json');
      const p2 = join(dir, 'p2.json');
      const p3 = join(dir, 'p3.json');
      const p4 = join(dir, 'p4.json');
      for (const p of [p1, p2, p3, p4]) writeFileSync(p, '{}\n');
      readFileCalls = 0;

      const threeReadsStarted = waitForReadStarts(3);
      const fourthReadStarted = waitForExcessRead(4);
      const multi = [p1, p2, p3, p4].map(p => capture(coordinator.inspect({ scope: 'global', path: p })));
      await threeReadsStarted;
      const overflow = await Promise.race([multi[3]!, fourthReadStarted]);
      expect(readFileCalls).toBe(3);
      expect(overflow.ok).toBe(false);
      if (!overflow.ok) expect((overflow.error as Error).message).toBe('durable_config_read_capacity');
      for (const release of pendingResolvers.splice(0)) release();
      const allowed = await Promise.all(multi.slice(0, 3));
      for (const item of allowed) expect(item.ok).toBe(true);

      // Timeout stall lifecycle: readStalledSince sets only after timeout saturates cap, and clears on drain.
      let holdStallReads = true;
      const stallCoordinator = createDurableConfigCoordinator({
        store,
        ownerId: 'inspect-stall',
        now: () => clock,
        inspectReadTimeoutMs: 25,
        fs: {
          readFile: (target) => {
            if (!holdStallReads) return fsReadFile(target);
            return new Promise<Buffer>((resolveRead, rejectRead) => {
              stallResolvers.push(async () => {
                try {
                  resolveRead(await fsReadFile(target));
                } catch (error) {
                  rejectRead(error);
                }
              });
            });
          },
          realpath: (target) => fsRealpath(target),
        },
      });
      clock = 9_999;
      const t1 = capture(stallCoordinator.inspect({ scope: 'global', path: configPath }));
      const t2 = capture(stallCoordinator.inspect({ scope: 'global', path: configPath }));
      const [r1, r2] = await Promise.all([t1, t2]);
      expect(r1.ok).toBe(false);
      expect(r2.ok).toBe(false);
      if (!r1.ok) expect((r1.error as Error).message).toContain('durable_config_read_timeout');
      if (!r2.ok) expect((r2.error as Error).message).toContain('durable_config_read_timeout');
      expect(stallCoordinator.readStalledSince?.()).toBe(9_999);
      await expect(stallCoordinator.inspect({ scope: 'global', path: configPath }))
        .rejects.toThrow('durable_config_read_still_pending');

      // Draining the timed-out reads clears readStalledSince and restores admission.
      await Promise.all(stallResolvers.splice(0).map(release => release()));
      await vi.waitFor(() => {
        expect(stallCoordinator.readStalledSince?.()).toBeUndefined();
      });
      holdStallReads = false;
      await expect(stallCoordinator.inspect({ scope: 'global', path: configPath }))
        .resolves.toMatchObject({ status: 'uninitialized' });

      // Synchronous throw from readFile must not leak an active read slot.
      let syncThrows = 0;
      const syncThrowCoord = createDurableConfigCoordinator({
        store,
        ownerId: 'sync-throw',
        fs: {
          readFile: () => {
            syncThrows += 1;
            throw new Error('sync_read_boom');
          },
        },
      });
      for (let i = 0; i < 4; i += 1) {
        await expect(syncThrowCoord.inspect({ scope: 'global', path: configPath }))
          .rejects.toThrow('sync_read_boom');
      }
      expect(syncThrows).toBe(4);
    } finally {
      for (const release of pendingResolvers.splice(0)) release();
      await Promise.allSettled(stallResolvers.splice(0).map(release => release()));
      await store.close();
    }
  });
});

describe('durable config coordinator hardening: healthy read capacity and reload watcher', () => {
  it('publishes the initial last-good state when the first inspection hits healthy capacity', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.json');
    writeFileSync(path, '{}\n');
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'initial-capacity' });
    await coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    const initial = await coordinator.inspect({ scope: 'global', path });
    const onError = vi.fn();
    const watcher = startDurableConfigReloadWatcher({
      initialApplied: initial,
      inspect: async () => { throw new DurableConfigReadCapacityError(); },
      apply: async () => { throw new Error('must not apply'); },
      onError,
    });
    try {
      await watcher.ready;
      expect(watcher.status()).toMatchObject({
        state: 'in_sync',
        appliedRecordRevision: initial.recordRevision,
        appliedFileSha256: initial.fileSha256,
      });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await watcher.stop();
      await store.close();
    }
  });

  it('does not advance applied identity when the file changes between inspect and apply', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.json');
    const bytesA = Buffer.from('{"origin":"A"}\n');
    const bytesB = Buffer.from('{"origin":"B"}\n');
    writeFileSync(path, bytesA);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'apply-race' });
    await coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    const initial = await coordinator.inspect({ scope: 'global', path });
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => { writeFileSync(path, bytesB); },
    });

    let applyCalls = 0;
    let inspectedB = false;
    let appliedBytes: Buffer | undefined;
    const watcher = startDurableConfigReloadWatcher({
      initialApplied: initial,
      intervalMs: 60_000,
      inspect: committedConfigInspector({ coordinator, scope: 'global', path, initial }),
      apply: async inspection => {
        applyCalls += 1;
        inspectedB = inspection.fileSha256 === sha256Hex(bytesB);
        writeFileSync(path, bytesA);
        appliedBytes = await fsReadFile(path);
        return { fileSha256: sha256Hex(appliedBytes) };
      },
    });
    try {
      await watcher.ready;
      expect(inspectedB).toBe(true);
      expect(appliedBytes?.equals(bytesA)).toBe(true);
      expect(watcher.status()).toMatchObject({
        state: 'error',
        appliedRecordRevision: initial.recordRevision,
        appliedFileSha256: initial.fileSha256,
        error: 'durable_config_reload_apply_proof_mismatch',
      });
      expect(watcher.status().inspection?.status).toBe('in_sync');

      await watcher.checkNow();
      expect(applyCalls).toBe(2);
      expect(watcher.status().appliedFileSha256).toBe(initial.fileSha256);
    } finally {
      await watcher.stop();
      await store.close();
    }
  });

  it('rejects an apply proof when the file is restored after different bytes were consumed', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.json');
    const bytesA = Buffer.from('{"origin":"A"}\n');
    const bytesB = Buffer.from('{"origin":"B"}\n');
    writeFileSync(path, bytesA);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'apply-restore-race' });
    await coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    const initial = await coordinator.inspect({ scope: 'global', path });
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => { writeFileSync(path, bytesB); },
    });

    let appliedBytes: Buffer | undefined;
    const watcher = startDurableConfigReloadWatcher({
      initialApplied: initial,
      intervalMs: 60_000,
      inspect: committedConfigInspector({ coordinator, scope: 'global', path, initial }),
      apply: async inspection => {
        expect(inspection.fileSha256).toBe(sha256Hex(bytesB));
        writeFileSync(path, bytesA);
        appliedBytes = await fsReadFile(path);
        writeFileSync(path, bytesB);
        return { fileSha256: sha256Hex(appliedBytes) };
      },
    });
    try {
      await watcher.ready;
      expect(appliedBytes?.equals(bytesA)).toBe(true);
      expect(readFileSync(path)).toEqual(bytesB);
      expect(watcher.status()).toMatchObject({
        state: 'error',
        appliedRecordRevision: initial.recordRevision,
        appliedFileSha256: initial.fileSha256,
        error: 'durable_config_reload_apply_proof_mismatch',
      });
    } finally {
      await watcher.stop();
      await store.close();
    }
  });

  it('matches the production global apply proof to raw non-UTF-8 JSON bytes', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.json');
    const bytes = Buffer.concat([
      Buffer.from('{"note":"', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('"}\n', 'utf8'),
    ]);
    writeFileSync(path, bytes);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    const coordinator = createDurableConfigCoordinator({ store, ownerId: 'raw-proof' });
    await coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    const inspected = await coordinator.inspect({ scope: 'global', path });
    expect(inspected.status).toBe('in_sync');

    const apply = vi.fn(async () => {
      const loaded = await readGlobalConfigDocument(path);
      return { fileSha256: loaded.fileSha256 };
    });
    const watcher = startDurableConfigReloadWatcher({
      inspect: committedConfigInspector({ coordinator, scope: 'global', path, initial: inspected }),
      apply,
      intervalMs: 60_000,
    });
    try {
      await watcher.ready;
      expect(apply).toHaveBeenCalledOnce();
      expect(watcher.status()).toMatchObject({
        state: 'in_sync',
        appliedRecordRevision: inspected.recordRevision,
        appliedFileSha256: sha256Hex(bytes),
      });
    } finally {
      await watcher.stop();
      await store.close();
    }
  });

  it('retries healthy capacity conflicts on the normal cadence without publishing an error', async () => {
    const dir = makeDir();
    const path = join(dir, 'config.json');
    writeFileSync(path, '{"version":1}\n');
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
    const writer = createDurableConfigCoordinator({ store, ownerId: 'capacity-writer' });
    await writer.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    const initial = await writer.inspect({ scope: 'global', path });
    expect(initial.status).toBe('in_sync');

    const releases: Array<() => void> = [];
    let holdReads = false;
    let readsStarted = 0;
    let notifyBothReads!: () => void;
    const bothReads = new Promise<void>(resolve => { notifyBothReads = resolve; });
    const reader = createDurableConfigCoordinator({
      store,
      ownerId: 'capacity-reader',
      inspectReadTimeoutMs: 60_000,
      fs: {
        readFile: target => {
          if (!holdReads) return fsReadFile(target);
          return new Promise<Buffer>((resolveRead, rejectRead) => {
            releases.push(() => { fsReadFile(target).then(resolveRead, rejectRead); });
            readsStarted += 1;
            if (readsStarted === 2) notifyBothReads();
          });
        },
      },
    });

    let nextRevision: number | undefined;
    let notifyApplied!: () => void;
    const applied = new Promise<void>(resolve => { notifyApplied = resolve; });
    const apply = vi.fn(async (inspection: DurableConfigInspection) => ({ fileSha256: inspection.fileSha256 }));
    const onError = vi.fn();
    const watcher = startDurableConfigReloadWatcher({
      initialApplied: initial,
      intervalMs: 100,
      blockedRetryMs: 10_000,
      inspect: committedConfigInspector({ coordinator: reader, scope: 'global', path, initial }),
      apply,
      onError,
      onStatus: status => {
        if (status.state === 'in_sync'
            && nextRevision !== undefined
            && status.appliedRecordRevision === nextRevision) {
          notifyApplied();
        }
      },
    });
    const apiInspections: Array<Promise<unknown>> = [];
    let timeout: NodeJS.Timeout | undefined;
    try {
      await watcher.ready;
      expect(watcher.status()).toMatchObject({
        state: 'in_sync',
        appliedRecordRevision: initial.recordRevision,
      });
      expect(apply).not.toHaveBeenCalled();

      await writer.run({
        scope: 'global',
        path,
        mutation: async _boundPath => { writeFileSync(path, '{"version":2}\n'); },
      });
      nextRevision = (await writer.readCommitted({ scope: 'global' })).recordRevision;
      expect(nextRevision).toBeDefined();

      holdReads = true;
      apiInspections.push(reader.inspect({ scope: 'global', path }));
      apiInspections.push(reader.inspect({ scope: 'global', path }));
      await bothReads;
      await watcher.checkNow();

      // Capacity backpressure is not a stalled-volume error. The last good
      // state stays published and the normal interval remains armed.
      expect(watcher.status()).toMatchObject({
        state: 'in_sync',
        appliedRecordRevision: initial.recordRevision,
      });
      expect(onError).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();

      holdReads = false;
      for (const release of releases.splice(0)) release();
      const apiResults = await Promise.all(apiInspections);
      expect(apiResults.every(item => (item as { status: string }).status === 'in_sync')).toBe(true);

      await Promise.race([
        applied,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('watcher did not retry capacity on normal cadence')), 2_000);
        }),
      ]);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(watcher.status()).toMatchObject({ state: 'in_sync', appliedRecordRevision: nextRevision });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      if (timeout) clearTimeout(timeout);
      holdReads = false;
      for (const release of releases.splice(0)) release();
      await Promise.allSettled(apiInspections);
      await watcher.stop();
      await store.close();
    }
  });
});

describe('durable config coordinator hardening: rebind rollback, clock invariants, and busy error contract', () => {
  it('preserves the committed rebind audit entry when post-commit verification rolls back', async () => {
    const root = makeDir();
    const pathA = join(root, 'a.json');
    const pathB = join(root, 'b.json');
    writeFileSync(pathA, '{"v":1}\n');
    writeFileSync(pathB, '{"v":1}\n');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));

    let clock = 10_000;
    const plain = createDurableConfigCoordinator({ store, ownerId: 'rebind-owner', now: () => clock });
    await plain.run({ scope: 'global', path: pathA, mutation: async _boundPath => undefined });
    const inspected = await plain.inspect({ scope: 'global', path: pathB });
    expect(inspected.status).toBe('path_mismatch');

    // Mutate pathB on disk right after the rebind commit succeeds so post-commit verification fails.
    const originalWrite = store.writeAuxiliaryState.bind(store);
    let writeCount = 0;
    const racingStore = {
      acquireSessionLease: (v: Parameters<typeof store.acquireSessionLease>[0]) => store.acquireSessionLease(v),
      renewSessionLease: (v: Parameters<typeof store.renewSessionLease>[0]) => store.renewSessionLease(v),
      releaseSessionLease: (v: Parameters<typeof store.releaseSessionLease>[0]) => store.releaseSessionLease(v),
      readAuxiliaryState: (k: string) => store.readAuxiliaryState(k),
      writeAuxiliaryState: async (v: Parameters<typeof store.writeAuxiliaryState>[0]) => {
        writeCount += 1;
        const res = await originalWrite(v);
        if (writeCount === 1) {
          // Concurrent external edit right after rebind committed.
          writeFileSync(pathB, '{"v":2,"raced":true}\n');
        }
        return res;
      },
    };
    const racing = createDurableConfigCoordinator({
      store: racingStore,
      ownerId: 'rebind-owner',
      now: () => {
        clock += 10;
        return clock;
      },
    });

    await expect(racing.rebindPath({
      scope: 'global',
      path: pathB,
      expectedRecordRevision: inspected.recordRevision!,
      expectedBoundPathSha256: inspected.boundPathSha256!,
      expectedCurrentPathSha256: inspected.currentPathSha256,
      expectedCommittedSha256: inspected.committedSha256!,
      expectedFileSha256: inspected.fileSha256,
    })).rejects.toThrow('durable_config_rebind_content_drift');

    const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect(record?.value).toMatchObject({
      phase: 'committed',
      pathSha256: inspected.boundPathSha256,
      contentSha256: inspected.committedSha256,
    });
    const audit = (record?.value as { audit: Array<{ outcome: string; changedPaths: string[] }> }).audit;
    // Audit must retain: original commit -> committed rebind -> rollback entry.
    expect(audit.map(e => ({ outcome: e.outcome, changedPaths: e.changedPaths }))).toEqual([
      { outcome: 'committed', changedPaths: [] },
      { outcome: 'reconciled_external', changedPaths: ['<path-identity-rebind>'] },
      { outcome: 'failed_changed', changedPaths: ['<path-identity-rebind-rolled-back>'] },
    ]);
    await store.close();
  });

  it('classifies an in-place write during post-commit verification as failed_changed', async () => {
    const root = makeDir();
    const pathA = join(root, 'a.json');
    const pathB = join(root, 'b.json');
    writeFileSync(pathA, '{"v":1}\n');
    writeFileSync(pathB, '{"v":1}\n');
    const changed = '{"v":2,"raced":true}\n';
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    try {
      const plain = createDurableConfigCoordinator({ store, ownerId: 'rebind-content-plain' });
      await plain.run({ scope: 'global', path: pathA, mutation: async _boundPath => undefined });
      const inspected = await plain.inspect({ scope: 'global', path: pathB });
      let reads = 0;
      const racing = createDurableConfigCoordinator({
        store,
        ownerId: 'rebind-content-racing',
        fs: {
          readFile: async (target, handle) => {
            reads += 1;
            if (reads === 2) writeFileSync(pathB, changed);
            return handle ? handle.readFile() : fsReadFile(target);
          },
        },
      });
      await expect(racing.rebindPath({
        scope: 'global',
        path: pathB,
        expectedRecordRevision: inspected.recordRevision!,
        expectedBoundPathSha256: inspected.boundPathSha256!,
        expectedCurrentPathSha256: inspected.currentPathSha256,
        expectedCommittedSha256: inspected.committedSha256!,
        expectedFileSha256: inspected.fileSha256,
      })).rejects.toThrow('durable_config_rebind_content_drift');

      const record = await store.readAuxiliaryState('auxiliary::config-cas::global');
      expect(record?.value).toMatchObject({
        pathSha256: inspected.boundPathSha256,
        contentSha256: inspected.committedSha256,
      });
      const audit = (record?.value as { audit: Array<{ outcome: string; contentSha256: string }> }).audit;
      expect(audit.at(-1)).toMatchObject({
        outcome: 'failed_changed',
        contentSha256: sha256Hex(changed),
      });
    } finally {
      await store.close();
    }
  });

  it('wraps rollback commit failure in durable_config_rebind_rollback_failed with both causes', async () => {
    const root = makeDir();
    const pathA = join(root, 'a.json');
    const pathB = join(root, 'b.json');
    writeFileSync(pathA, '{"v":1}\n');
    writeFileSync(pathB, '{"v":1}\n');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const plain = createDurableConfigCoordinator({ store, ownerId: 'rebind-fail' });
    await plain.run({ scope: 'global', path: pathA, mutation: async _boundPath => undefined });
    const inspected = await plain.inspect({ scope: 'global', path: pathB });

    const originalWrite = store.writeAuxiliaryState.bind(store);
    let writeCount = 0;
    const faultStore = {
      acquireSessionLease: (v: Parameters<typeof store.acquireSessionLease>[0]) => store.acquireSessionLease(v),
      renewSessionLease: (v: Parameters<typeof store.renewSessionLease>[0]) => store.renewSessionLease(v),
      releaseSessionLease: (v: Parameters<typeof store.releaseSessionLease>[0]) => store.releaseSessionLease(v),
      readAuxiliaryState: (k: string) => store.readAuxiliaryState(k),
      writeAuxiliaryState: async (v: Parameters<typeof store.writeAuxiliaryState>[0]) => {
        writeCount += 1;
        if (writeCount === 1) {
          const res = await originalWrite(v);
          writeFileSync(pathB, '{"v":999}\n');
          return res;
        }
        throw new Error('storage_unavailable_during_rollback');
      },
    };
    const coordinator = createDurableConfigCoordinator({ store: faultStore, ownerId: 'rebind-fail' });

    let caught: Error | undefined;
    try {
      await coordinator.rebindPath({
        scope: 'global',
        path: pathB,
        expectedRecordRevision: inspected.recordRevision!,
        expectedBoundPathSha256: inspected.boundPathSha256!,
        expectedCurrentPathSha256: inspected.currentPathSha256,
        expectedCommittedSha256: inspected.committedSha256!,
        expectedFileSha256: inspected.fileSha256,
      });
    } catch (error) {
      caught = error as Error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe('durable_config_rebind_rollback_failed');
    const cause = (caught as Error & { cause?: { postCommitFailure?: string; rollbackError?: Error } })?.cause;
    expect(cause?.postCommitFailure).toBe('durable_config_rebind_content_drift');
    expect(cause?.rollbackError).toBeInstanceOf(Error);
    expect(cause?.rollbackError?.message).toBe('storage_unavailable_during_rollback');
    await store.close();
  });

  it('rejects invalid clock timestamps before writing and enforces monotonic non-decreasing timestamps', async () => {
    let clock: number = 2_000_000;
    const { path, store, coordinator } = createFixture({ now: () => clock });

    // Invalid clocks fail before polluting the CAS store.
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      clock = bad;
      await expect(coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined }))
        .rejects.toThrow('durable config timestamp is invalid');
    }
    expect(await store.readAuxiliaryState('auxiliary::config-cas::global')).toBeUndefined();

    // Valid write at 2_000_000, then clock regresses to 1_000_000.
    clock = 2_000_000;
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => { writeFileSync(path, '{"step":1}\n'); },
    });
    const rev1 = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect((rev1?.value as { updatedAt: number }).updatedAt).toBe(2_000_000);

    clock = 1_000_000;
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => { writeFileSync(path, '{"step":2}\n'); },
    });
    const rev2 = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const val2 = rev2?.value as { updatedAt: number; audit: Array<{ committedAt: number }> };
    expect(val2.updatedAt).toBe(2_000_000);
    expect(val2.audit[1]!.committedAt).toBe(2_000_000);

    // Prepared recovery persists one consistent monotonic timestamp in both fields.
    let recoveryClockCalls = 0;
    const digest = contentSha256(path);
    await seedRawCasRecord(store, 'global', {
      version: 2,
      type: 'botmux.config.cas',
      scope: 'global',
      pathSha256: canonicalPathSha256(path),
      phase: 'prepared',
      operationId: 'crashed-op',
      baseSha256: digest,
      contentSha256: digest,
      updatedAt: 3_000_000,
      audit: [],
    });
    const originalWrite = store.writeAuxiliaryState.bind(store);
    const recoveryWrites: Array<{
      updatedAt: number;
      audit: Array<{ outcome: string; committedAt: number }>;
    }> = [];
    const observingStore = {
      acquireSessionLease: (v: Parameters<typeof store.acquireSessionLease>[0]) => store.acquireSessionLease(v),
      renewSessionLease: (v: Parameters<typeof store.renewSessionLease>[0]) => store.renewSessionLease(v),
      releaseSessionLease: (v: Parameters<typeof store.releaseSessionLease>[0]) => store.releaseSessionLease(v),
      readAuxiliaryState: (k: string) => store.readAuxiliaryState(k),
      writeAuxiliaryState: async (v: Parameters<typeof store.writeAuxiliaryState>[0]) => {
        const value = v.value as unknown as {
          operationId: string;
          phase: string;
          updatedAt: number;
          audit: Array<{ outcome: string; committedAt: number }>;
        };
        if (value.operationId === 'crashed-op' && value.phase === 'committed') recoveryWrites.push(value);
        return originalWrite(v);
      },
    };
    const tickingCoord = createDurableConfigCoordinator({
      store: observingStore,
      ownerId: 'recovery-clock',
      now: () => {
        recoveryClockCalls += 1;
        return 3_000_000 + recoveryClockCalls * 100;
      },
    });
    await tickingCoord.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    expect(recoveryWrites).toHaveLength(1);
    expect(recoveryWrites[0]!.audit[0]).toMatchObject({ outcome: 'recovered_unchanged' });
    expect(recoveryWrites[0]!.updatedAt).toBe(recoveryWrites[0]!.audit[0]!.committedAt);
    expect(recoveryWrites[0]!.updatedAt).toBeGreaterThanOrEqual(3_000_000);

    await store.close();
  });

  it('throws DurableConfigBusyError with code=durable_config_busy from reconcile() and rebindPath() on lease contention', async () => {
    const root = makeDir();
    const pathA = join(root, 'a.json');
    const pathB = join(root, 'b.json');
    writeFileSync(pathA, '{"v":1}\n');
    writeFileSync(pathB, '{"v":1}\n');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const owner = createDurableConfigCoordinator({ store, ownerId: 'owner-a' });
    const peer = createDurableConfigCoordinator({ store, ownerId: 'owner-b' });

    await owner.run({ scope: 'global', path: pathA, mutation: async _boundPath => undefined });
    const committedSha = contentSha256(pathA);
    const inspectedB = await owner.inspect({ scope: 'global', path: pathB });

    // Hold the distributed lease directly so peer.reconcile() and peer.rebindPath() hit contention.
    const acquired = await store.acquireSessionLease({
      sessionKey: 'auxiliary::config-cas::global',
      ownerId: 'external-holder',
      leaseDurationMs: 300_000,
    });
    if (acquired.kind !== 'acquired') throw new Error('expected lease');

    try {
      let reconcileErr: unknown;
      try {
        await peer.reconcile({
          scope: 'global',
          path: pathA,
          expectedCommittedSha256: committedSha,
          expectedFileSha256: 'f'.repeat(64),
        });
      } catch (error) {
        reconcileErr = error;
      }
      expect(reconcileErr).toBeInstanceOf(DurableConfigBusyError);
      expect((reconcileErr as DurableConfigBusyError).code).toBe('durable_config_busy');
      expect((reconcileErr as DurableConfigBusyError).message).toBe('durable_config_busy');

      let rebindErr: unknown;
      try {
        await peer.rebindPath({
          scope: 'global',
          path: pathB,
          expectedRecordRevision: inspectedB.recordRevision!,
          expectedBoundPathSha256: inspectedB.boundPathSha256!,
          expectedCurrentPathSha256: inspectedB.currentPathSha256,
          expectedCommittedSha256: inspectedB.committedSha256!,
          expectedFileSha256: inspectedB.fileSha256,
        });
      } catch (error) {
        rebindErr = error;
      }
      expect(rebindErr).toBeInstanceOf(DurableConfigBusyError);
      expect((rebindErr as DurableConfigBusyError).code).toBe('durable_config_busy');
      expect((rebindErr as DurableConfigBusyError).message).toBe('durable_config_busy');
    } finally {
      await store.releaseSessionLease(acquired.lease);
    }
    await store.close();
  });
});
