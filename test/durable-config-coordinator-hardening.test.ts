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
import { readFile as fsReadFile, realpath as fsRealpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DurableConfigBusyError,
  attributedWriterId,
  createDurableConfigCoordinator,
  isValidConfigActor,
  parseAttributedWriterId,
  type ConfigActor,
  type DurableConfigScope,
} from '../src/services/durable-config-coordinator.js';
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

  it('does not corrupt the CAS audit ring when run() or reconcile() receives an overlong actor', async () => {
    const { path, store, coordinator } = createFixture();
    const overlongActor: ConfigActor = { via: 'v'.repeat(128), id: 'i'.repeat(128) };

    await coordinator.run({
      scope: 'global',
      path,
      actor: overlongActor,
      mutation: async () => {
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
      mutation: async () => {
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
      mutation: async () => undefined,
    });

    const globalRecord = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const globalPaths = (globalRecord?.value as { audit: Array<{ changedPaths: string[] }> }).audit[0]!.changedPaths;
    expect(globalPaths).toContain('<empty-key>');
    const hashedEntries = globalPaths.filter(p => p.startsWith(sharedPrefix.slice(0, 495)));
    expect(hashedEntries).toHaveLength(2);
    for (const entry of hashedEntries) {
      expect(entry.length).toBe(512);
      expect(entry).toMatch(/#[0-9a-f]{16}$/);
    }
    expect(new Set(hashedEntries).size).toBe(2);

    // group-context with >512-char composite key (botConfigs.<appId>.<chatId>.<field>)
    const groupPath = join(dir, 'group-context.json');
    await coordinator.run({
      scope: 'group-context',
      path: groupPath,
      mutation: async () => {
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
      mutation: async () => {
        writeFileSync(botsPath, JSON.stringify([
          { larkAppId: 'cli_'.padEnd(300, 'b'), ['setting_'.padEnd(260, 's')]: true },
        ]) + '\n');
      },
    });
    expect((await coordinator.inspect({ scope: 'bots', path: botsPath })).status).toBe('in_sync');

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

    await coordinator.run({ scope: 'global', path: linkConfigPath, mutation: async () => undefined });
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
      mutation: async () => {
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

    await coordinator.run({ scope: 'global', path: linkConfigPath, mutation: async () => undefined });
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
      mutation: async () => {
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

    await coordinator.run({ scope: 'global', path: linkConfigPath, mutation: async () => undefined });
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
      mutation: async () => {
        enteredFirst();
        await firstGate;
      },
    });
    await firstEntered;

    const queuedMutation = vi.fn(async () => undefined);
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
      mutation: async () => {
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
    await plain.run({ scope: 'global', path: configPath, mutation: async () => undefined });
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

    const mutation = vi.fn(async () => undefined);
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
      mutation: async () => undefined,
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
    let readFileCalls = 0;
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
      const settled = aliases.map(p => capture(coordinator.inspect({ scope: 'global', path: p })));
      // Yield microtasks so configPathIdentity resolves and reads enter fs.readFile.
      await new Promise(resolveTick => setTimeout(resolveTick, 15));

      // Per-path cap is 2: calls 3, 4, 5 must fail fast immediately while calls 1 & 2 remain pending.
      expect(readFileCalls).toBe(2);
      expect(coordinator.readStalledSince?.()).toBeUndefined();
      for (const idx of [2, 3, 4]) {
        const res = await settled[idx]!;
        expect(res.ok).toBe(false);
        if (!res.ok) expect((res.error as Error).message).toBe('durable_config_read_still_pending');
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

      const multi = [p1, p2, p3, p4].map(p => capture(coordinator.inspect({ scope: 'global', path: p })));
      await new Promise(resolveTick => setTimeout(resolveTick, 15));
      expect(readFileCalls).toBe(3);
      const overflow = await multi[3]!;
      expect(overflow.ok).toBe(false);
      if (!overflow.ok) expect((overflow.error as Error).message).toBe('durable_config_read_still_pending');
      for (const release of pendingResolvers.splice(0)) release();
      const allowed = await Promise.all(multi.slice(0, 3));
      for (const item of allowed) expect(item.ok).toBe(true);

      // Timeout stall lifecycle: readStalledSince sets only after timeout saturates cap, and clears on drain.
      const stallResolvers: Array<() => void> = [];
      const stallCoordinator = createDurableConfigCoordinator({
        store,
        ownerId: 'inspect-stall',
        now: () => clock,
        inspectReadTimeoutMs: 25,
        fs: {
          readFile: (target) => new Promise<Buffer>((resolveRead, rejectRead) => {
            stallResolvers.push(() => {
              fsReadFile(target).then(resolveRead, rejectRead);
            });
          }),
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
      for (const release of stallResolvers.splice(0)) release();
      await new Promise(resolveTick => setTimeout(resolveTick, 15));
      expect(stallCoordinator.readStalledSince?.()).toBeUndefined();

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
    await plain.run({ scope: 'global', path: pathA, mutation: async () => undefined });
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

  it('wraps rollback commit failure in durable_config_rebind_rollback_failed with both causes', async () => {
    const root = makeDir();
    const pathA = join(root, 'a.json');
    const pathB = join(root, 'b.json');
    writeFileSync(pathA, '{"v":1}\n');
    writeFileSync(pathB, '{"v":1}\n');
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const plain = createDurableConfigCoordinator({ store, ownerId: 'rebind-fail' });
    await plain.run({ scope: 'global', path: pathA, mutation: async () => undefined });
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
      await expect(coordinator.run({ scope: 'global', path, mutation: async () => undefined }))
        .rejects.toThrow('durable config timestamp is invalid');
    }
    expect(await store.readAuxiliaryState('auxiliary::config-cas::global')).toBeUndefined();

    // Valid write at 2_000_000, then clock regresses to 1_000_000.
    clock = 2_000_000;
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async () => { writeFileSync(path, '{"step":1}\n'); },
    });
    const rev1 = await store.readAuxiliaryState('auxiliary::config-cas::global');
    expect((rev1?.value as { updatedAt: number }).updatedAt).toBe(2_000_000);

    clock = 1_000_000;
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async () => { writeFileSync(path, '{"step":2}\n'); },
    });
    const rev2 = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const val2 = rev2?.value as { updatedAt: number; audit: Array<{ committedAt: number }> };
    expect(val2.updatedAt).toBe(2_000_000);
    expect(val2.audit[1]!.committedAt).toBe(2_000_000);

    // Prepared recovery uses a single consistent monotonic timestamp for both updatedAt and audit.committedAt.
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
    const tickingCoord = createDurableConfigCoordinator({
      store,
      ownerId: 'recovery-clock',
      now: () => {
        recoveryClockCalls += 1;
        return 3_000_000 + recoveryClockCalls * 100;
      },
    });
    await tickingCoord.run({ scope: 'global', path, mutation: async () => undefined });
    const recoveredRecord = await store.readAuxiliaryState('auxiliary::config-cas::global');
    const recoveredAudit = (recoveredRecord?.value as {
      audit: Array<{ outcome: string; committedAt: number }>;
    }).audit;
    expect(recoveredAudit[0]).toMatchObject({ outcome: 'recovered_unchanged', committedAt: 3_000_100 });
    // Only 3 clock reads total: 1 for recovery, 1 for prepared, 1 for final commit (not 2 for recovery).
    expect(recoveryClockCalls).toBe(3);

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

    await owner.run({ scope: 'global', path: pathA, mutation: async () => undefined });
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
