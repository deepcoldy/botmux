import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bindGroupContextDelivery,
  bindGroupContextWorkerGeneration,
  confirmGroupContextDelivery,
  confirmGroupContextNativeInput,
  getDeliveredGroupContextSeqs,
  isRetiredProgressTurn,
  planGroupContextDispatch,
  promoteGroupContextDeliveryEpoch,
  readGroupContextDeliveryBinding,
  readGroupContextDeliveryReceipt,
  readPreparedGroupContext,
  recordGroupContextDispatch,
  recordNativeGroupContextDelivery,
  resetTransientGroupContextForTest,
  writePreparedGroupContext,
  type GroupContextDeliveryBinding,
  type PreparedGroupContext,
  type PreparedGroupContextDispatch,
} from '../src/services/group-context-delivery-store.js';
import { readGroupProgress, saveGroupCount } from '../src/services/group-context-progress.js';
import { setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const roots: string[] = [];
const transientDirs: string[] = [];
const DAY = 86_400_000;

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of transientDirs.splice(0)) resetTransientGroupContextForTest(dir);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix = 'botmux-delivery-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function bundle(overrides: Partial<PreparedGroupContext> = {}): PreparedGroupContext {
  return {
    appId: 'app-one',
    chatId: 'oc_room_one',
    turnId: 'turn-one',
    createdAt: Date.now(),
    body: '<shared_group_context>\n[1] alpha\n[2] beta\n</shared_group_context>',
    includedSeqs: [2, 5],
    throughSeq: 9,
    incomplete: true,
    ...overrides,
  };
}

function binding(overrides: Partial<GroupContextDeliveryBinding> = {}): GroupContextDeliveryBinding {
  return {
    appId: 'app-one',
    chatId: 'oc_room_one',
    turnId: 'turn-one',
    sessionId: 'session-one',
    epoch: 'native-one',
    ...overrides,
  };
}

async function enableProgress(
  appId: string,
  chatId: string,
  allowHistoryLookup: boolean,
  dir: string,
): Promise<string> {
  const settings = await setGroupContextSettings(appId, chatId, {
    enabled: true,
    mode: 'progress',
    allowHistoryLookup,
  }, dir);
  return settings.progressGeneration ?? '';
}

describe('symlink, file-type, permission, and path bijection hardening', () => {
  it('rejects a symlinked delivery directory without touching the target directory', () => {
    const dir = tempDir();
    const targetDir = tempDir('botmux-delivery-target-');
    chmodSync(targetDir, 0o755);
    symlinkSync(targetDir, join(dir, 'group-context-delivery'));

    expect(() => writePreparedGroupContext(bundle(), dir)).toThrow();
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dir)).toBeUndefined();
    expect(confirmGroupContextDelivery(binding(), dir)).toBe(false);
    expect(getDeliveredGroupContextSeqs('app-one', 'oc_room_one', 'session-one', 'native-one', dir)).toEqual([]);
    expect(existsSync(join(targetDir, 'store.db'))).toBe(false);
    expect(statSync(targetDir).mode & 0o777).toBe(0o755);
  });

  it('rejects a symlinked store.db without modifying target content or permissions', () => {
    const dir = tempDir();
    const outside = tempDir('botmux-delivery-secret-');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'SENSITIVE_PAYLOAD', { mode: 0o644 });
    chmodSync(secretFile, 0o644);
    mkdirSync(join(dir, 'group-context-delivery'), { mode: 0o700 });
    symlinkSync(secretFile, join(dir, 'group-context-delivery', 'store.db'));

    expect(() => writePreparedGroupContext(bundle(), dir)).toThrow();
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dir)).toBeUndefined();
    expect(confirmGroupContextDelivery(binding(), dir)).toBe(false);
    expect(readFileSync(secretFile, 'utf8')).toBe('SENSITIVE_PAYLOAD');
    expect(statSync(secretFile).mode & 0o777).toBe(0o644);
  });

  it.each(['-wal', '-shm', '-journal'] as const)('rejects symlinked SQLite sidecar %s without touching target', suffix => {
    const dir = tempDir();
    const outside = tempDir('botmux-delivery-sidecar-');
    const targetFile = join(outside, `target${suffix}`);
    writeFileSync(targetFile, 'ORIGINAL_SIDECAR_TARGET', { mode: 0o644 });
    chmodSync(targetFile, 0o644);

    const initial = bundle();
    writePreparedGroupContext(initial, dir);
    const sidecarLink = join(dir, 'group-context-delivery', `store.db${suffix}`);
    rmSync(sidecarLink, { force: true });
    symlinkSync(targetFile, sidecarLink);

    expect(() => writePreparedGroupContext(bundle({ turnId: 'turn-two' }), dir)).toThrow();
    expect(readPreparedGroupContext(initial.appId, initial.chatId, initial.turnId, dir)).toBeUndefined();
    expect(confirmGroupContextDelivery(binding(), dir)).toBe(false);
    expect(readFileSync(targetFile, 'utf8')).toBe('ORIGINAL_SIDECAR_TARGET');
    expect(statSync(targetFile).mode & 0o777).toBe(0o644);

    rmSync(sidecarLink, { force: true });
    expect(readPreparedGroupContext(initial.appId, initial.chatId, initial.turnId, dir)).toEqual(initial);
  });

  it('rejects non-regular store.db and non-directory delivery paths, and enforces 0o700/0o600 permissions', () => {
    const dirWithFile = tempDir();
    const deliveryAsFile = join(dirWithFile, 'group-context-delivery');
    writeFileSync(deliveryAsFile, 'not-a-dir', { mode: 0o644 });
    chmodSync(deliveryAsFile, 0o644);
    expect(() => writePreparedGroupContext(bundle(), dirWithFile)).toThrow();
    expect(readFileSync(deliveryAsFile, 'utf8')).toBe('not-a-dir');
    expect(statSync(deliveryAsFile).mode & 0o777).toBe(0o644);

    const dirWithDbDir = tempDir();
    mkdirSync(join(dirWithDbDir, 'group-context-delivery', 'store.db'), { recursive: true });
    expect(() => writePreparedGroupContext(bundle(), dirWithDbDir)).toThrow();
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dirWithDbDir)).toBeUndefined();

    const freshDir = tempDir();
    writePreparedGroupContext(bundle(), freshDir);
    expect(statSync(join(freshDir, 'group-context-delivery')).mode & 0o777).toBe(0o700);
    expect(statSync(join(freshDir, 'group-context-delivery', 'store.db')).mode & 0o777).toBe(0o600);
  });

  it('keeps existing corrupted store.db fail-closed without overwriting bytes or tightening permissions', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'group-context-delivery'), { mode: 0o700 });
    const dbPath = join(dir, 'group-context-delivery', 'store.db');
    writeFileSync(dbPath, 'corrupt-sqlite-bytes', { mode: 0o644 });
    chmodSync(dbPath, 0o644);

    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dir)).toBeUndefined();
    expect(() => writePreparedGroupContext(bundle(), dir)).toThrow();
    expect(readFileSync(dbPath, 'utf8')).toBe('corrupt-sqlite-bytes');
    expect(statSync(dbPath).mode & 0o777).toBe(0o644);
  });

  it('canonicalizes equivalent dataDir variants (trailing slash, dotdot, symlink parent) to one transient store', async () => {
    const parent = tempDir('botmux-bijection-parent-');
    const physicalDir = join(parent, 'real-data');
    mkdirSync(physicalDir, { mode: 0o700 });
    mkdirSync(join(physicalDir, 'nested'), { mode: 0o700 });
    const symlinkDir = join(parent, 'alias-data');
    symlinkSync(physicalDir, symlinkDir);
    transientDirs.push(physicalDir);

    const trailingSlashDir = `${physicalDir}/`;
    const dotdotDir = join(physicalDir, 'nested', '..');

    const gen1 = await enableProgress('app-one', 'oc_room_one', true, physicalDir);

    const item = bundle({
      includedSeqs: [],
      throughSeq: 0,
      progress: { scope: 'main', generation: gen1, advance: true, base: null, time: 1_000 },
    });
    writePreparedGroupContext(item, physicalDir);

    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', trailingSlashDir)).toEqual(item);
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dotdotDir)).toEqual(item);
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', symlinkDir)).toEqual(item);

    // Trigger a generation rotation via one alias and verify retirement visibility across all aliases.
    await enableProgress('app-one', 'oc_room_one', false, physicalDir);
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dotdotDir)).toBeUndefined();
    expect(isRetiredProgressTurn(physicalDir, 'app-one', 'oc_room_one', 'turn-one')).toBe(true);
    expect(isRetiredProgressTurn(trailingSlashDir, 'app-one', 'oc_room_one', 'turn-one')).toBe(true);
    expect(isRetiredProgressTurn(dotdotDir, 'app-one', 'oc_room_one', 'turn-one')).toBe(true);
    expect(isRetiredProgressTurn(symlinkDir, 'app-one', 'oc_room_one', 'turn-one')).toBe(true);

    // Resetting via the symlink alias closes and removes the canonical store.
    resetTransientGroupContextForTest(symlinkDir);
    expect(isRetiredProgressTurn(physicalDir, 'app-one', 'oc_room_one', 'turn-one')).toBe(false);
  });
});

describe('multi-tenant isolation and fencing state machine hardening', () => {
  it('isolates progress-mode generations and retired turns across apps sharing the same chatId', async () => {
    const dir = tempDir();
    transientDirs.push(dir);

    const genA = await enableProgress('app-a', 'oc_shared', true, dir);
    const genB = await enableProgress('app-b', 'oc_shared', false, dir);

    const bundleA = bundle({
      appId: 'app-a',
      chatId: 'oc_shared',
      turnId: 'turn-a',
      includedSeqs: [2],
      throughSeq: 5,
      progress: { scope: 'main', generation: genA, advance: false, base: null, time: 1_000 },
    });
    const bundleB = bundle({
      appId: 'app-b',
      chatId: 'oc_shared',
      turnId: 'turn-b',
      includedSeqs: [4],
      throughSeq: 5,
      progress: { scope: 'main', generation: genB, advance: false, base: null, time: 1_001 },
    });

    writePreparedGroupContext(bundleA, dir);
    const bindA = binding({ appId: 'app-a', chatId: 'oc_shared', turnId: 'turn-a' });
    bindGroupContextDelivery(bindA, dir);
    expect(confirmGroupContextDelivery(bindA, dir)).toBe(true);

    // app-b writing and reading with a different generation/lookup policy must not wipe or retire app-a.
    writePreparedGroupContext(bundleB, dir);
    const bindB = binding({ appId: 'app-b', chatId: 'oc_shared', turnId: 'turn-b' });
    bindGroupContextDelivery(bindB, dir);
    expect(confirmGroupContextDelivery(bindB, dir)).toBe(true);

    expect(readPreparedGroupContext('app-a', 'oc_shared', 'turn-a', dir)).toEqual(bundleA);
    expect(isRetiredProgressTurn(dir, 'app-a', 'oc_shared', 'turn-a')).toBe(false);
    expect(getDeliveredGroupContextSeqs('app-a', 'oc_shared', 'session-one', 'native-one', dir)).toEqual([2]);

    // Rotating app-b's generation clears only app-b's prepared rows and confirmed sources.
    await enableProgress('app-b', 'oc_shared', true, dir);
    expect(readPreparedGroupContext('app-b', 'oc_shared', 'turn-b', dir)).toBeUndefined();
    expect(isRetiredProgressTurn(dir, 'app-b', 'oc_shared', 'turn-b')).toBe(true);
    expect(getDeliveredGroupContextSeqs('app-b', 'oc_shared', 'session-one', 'native-one', dir)).toEqual([]);

    expect(readPreparedGroupContext('app-a', 'oc_shared', 'turn-a', dir)).toEqual(bundleA);
    expect(isRetiredProgressTurn(dir, 'app-a', 'oc_shared', 'turn-a')).toBe(false);
    expect(getDeliveredGroupContextSeqs('app-a', 'oc_shared', 'session-one', 'native-one', dir)).toEqual([2]);
  });

  it('refuses retroactive dispatch snapshots after terminal confirmation or native input consumption', () => {
    const dir = tempDir();
    const sources = [
      { seq: 2, text: '[1] alpha' },
      { seq: 5, text: '[2] beta' },
    ];

    // Case 1: terminal confirmation before any dispatch snapshot.
    const t1 = bundle({ turnId: 'turn-confirmed', sources });
    const b1 = binding({ turnId: 'turn-confirmed', workerGeneration: 1 });
    writePreparedGroupContext(t1, dir);
    bindGroupContextDelivery(b1, dir);
    expect(confirmGroupContextDelivery(b1, dir)).toBe(true);
    expect(recordGroupContextDispatch(b1, { at: Date.now(), body: t1.body, includedSeqs: [2, 5] }, dir)).toBeUndefined();
    expect(readGroupContextDeliveryReceipt(b1.appId, b1.chatId, b1.turnId, dir, b1.epoch)?.dispatchedAt).toBeUndefined();

    // Case 2: native input consumption before any dispatch snapshot.
    const t2 = bundle({ turnId: 'turn-consumed', sources });
    const b2 = binding({ turnId: 'turn-consumed', workerGeneration: 1 });
    writePreparedGroupContext(t2, dir);
    bindGroupContextDelivery(b2, dir);
    expect(confirmGroupContextNativeInput(b2, { kind: 'codex_rpc_turn_start' }, dir)).toBe(true);
    expect(recordGroupContextDispatch(b2, { at: Date.now(), body: t2.body, includedSeqs: [2, 5] }, dir)).toBeUndefined();
    expect(readGroupContextDeliveryReceipt(b2.appId, b2.chatId, b2.turnId, dir, b2.epoch)?.dispatchedAt).toBeUndefined();

    // Case 3: mismatched workerGeneration cannot record dispatch.
    const t3 = bundle({ turnId: 'turn-gen', sources });
    const b3 = binding({ turnId: 'turn-gen', workerGeneration: 2 });
    writePreparedGroupContext(t3, dir);
    bindGroupContextDelivery(b3, dir);
    expect(
      recordGroupContextDispatch({ ...b3, workerGeneration: 1 }, { at: Date.now(), body: t3.body, includedSeqs: [2, 5] }, dir),
    ).toBeUndefined();
    expect(readGroupContextDeliveryReceipt(b3.appId, b3.chatId, b3.turnId, dir, b3.epoch)?.dispatchedAt).toBeUndefined();
  });

  it('rejects duplicate attachments, unknown oversized fields, and oversized stored dispatch payloads', () => {
    const dir = tempDir();
    const attachment = {
      type: 'image' as const,
      path: '/tmp/context-0123456789abcdef0123.png',
      name: 'pic.png',
      resourceKey: 'rk_1',
    };
    const item = bundle({ attachments: [attachment] });
    const consumer = binding({ workerGeneration: 1 });
    writePreparedGroupContext(item, dir);
    bindGroupContextDelivery(consumer, dir);

    // Duplicate valid attachment paths (both 2x and >128x) must be rejected.
    expect(recordGroupContextDispatch(consumer, {
      at: Date.now(),
      body: item.body,
      includedSeqs: [2, 5],
      attachments: [attachment, attachment],
    }, dir)).toBeUndefined();

    expect(recordGroupContextDispatch(consumer, {
      at: Date.now(),
      body: item.body,
      includedSeqs: [2, 5],
      attachments: Array.from({ length: 129 }, () => ({ ...attachment })),
    }, dir)).toBeUndefined();

    // Unknown oversized field on attachment or top-level dispatch must be rejected.
    const bloatedAttachment = { ...attachment, junk: 'A'.repeat(600_000) } as unknown as typeof attachment;
    expect(recordGroupContextDispatch(consumer, {
      at: Date.now(),
      body: item.body,
      includedSeqs: [2, 5],
      attachments: [bloatedAttachment],
    }, dir)).toBeUndefined();

    const bloatedDispatch = {
      at: Date.now(),
      body: item.body,
      includedSeqs: [2, 5],
      attachments: [attachment],
      extraBlob: 'B'.repeat(600_000),
    } as unknown as PreparedGroupContextDispatch;
    expect(recordGroupContextDispatch(consumer, bloatedDispatch, dir)).toBeUndefined();

    // Legitimate dispatch still succeeds.
    const recorded = recordGroupContextDispatch(consumer, {
      at: Date.now(),
      body: item.body,
      includedSeqs: [2, 5],
      attachments: [attachment],
    }, dir);
    expect(recorded?.attachments).toEqual([attachment]);

    // If stored dispatched_payload is tampered beyond MAX_PAYLOAD_BYTES, reads fail closed.
    const db = openDatabaseSyncOrThrow(join(dir, 'group-context-delivery', 'store.db'));
    try {
      const oversizedPayload = JSON.stringify({
        at: recorded!.at,
        body: item.body,
        includedSeqs: [2, 5],
        attachments: [attachment],
      }) + ' '.repeat(520_000);
      db.prepare('UPDATE prepared_contexts SET dispatched_payload = ?').run(oversizedPayload);
    } finally {
      db.close();
    }
    expect(readPreparedGroupContext(item.appId, item.chatId, item.turnId, dir)).toBeUndefined();
    expect(planGroupContextDispatch(consumer, dir)).toBeUndefined();
  });

  it.each(['terminal', 'native'] as const)(
    'does not advance progress.db cursor when %s confirmation transaction rolls back in store.db',
    mode => {
      const dir = tempDir();
      const scopeKey = { appId: 'app-one', chatId: 'oc_room_one', scope: 'main' };
      const t0 = 1_800_000_000_000;
      const t1 = t0 + 1_000;

      // Seed baseline progress row at om_0.
      expect(saveGroupCount(dir, scopeKey, 'gen-1', 1, null, { id: 'om_0', time: t0 })).toBe(true);
      const baseline = readGroupProgress(dir, scopeKey)!;
      expect(baseline.confirmed_id).toBeNull();
      // Advance baseline to om_0 first using a clean turn on disk.
      const baseTurn = bundle({
        turnId: 'om_0',
        body: '',
        includedSeqs: [],
        throughSeq: 0,
        incomplete: false,
      });
      writePreparedGroupContext(baseTurn, dir);
      // Directly store a disk row carrying progress snapshot for om_1 plus >10,000 native_output_sequences
      // so nativeOutputSeqs() throws inside the confirmation transaction and forces ROLLBACK.
      const now = Date.now();
      const consumer = binding({ turnId: 'om_1', workerGeneration: 1 });
      const preparedOm1: PreparedGroupContext = {
        appId: consumer.appId,
        chatId: consumer.chatId,
        turnId: consumer.turnId,
        createdAt: now,
        body: '<shared_group_context>progress</shared_group_context>',
        includedSeqs: [],
        throughSeq: 0,
        incomplete: false,
        epoch: consumer.epoch,
        progress: {
          scope: 'main',
          generation: 'gen-1',
          advance: true,
          base: null,
          time: t1,
        },
      };
      const dispatchSnapshot: PreparedGroupContextDispatch = {
        at: now,
        body: preparedOm1.body,
        includedSeqs: [],
        attachments: [],
      };

      const db = openDatabaseSyncOrThrow(join(dir, 'group-context-delivery', 'store.db'));
      try {
        db.exec('BEGIN IMMEDIATE');
        db.prepare(`INSERT INTO prepared_contexts
          (app_id, chat_id, turn_id, snapshot_epoch, created_at, expires_at, payload, session_id, epoch,
            worker_generation, dispatched_at, dispatched_payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            consumer.appId, consumer.chatId, consumer.turnId, consumer.epoch, now, now + 30 * DAY,
            JSON.stringify(preparedOm1), consumer.sessionId, consumer.epoch, 1, now, JSON.stringify(dispatchSnapshot),
          );
        const insertOut = db.prepare(
          'INSERT INTO native_output_sequences (app_id, chat_id, turn_id, snapshot_epoch, seq) VALUES (?, ?, ?, ?, ?)',
        );
        for (let seq = 1; seq <= 10_001; seq++) {
          insertOut.run(consumer.appId, consumer.chatId, consumer.turnId, consumer.epoch, seq);
        }
        db.exec('COMMIT');
      } finally {
        db.close();
      }

      const confirmed = mode === 'terminal'
        ? confirmGroupContextDelivery(consumer, dir)
        : confirmGroupContextNativeInput(consumer, { kind: 'codex_rpc_turn_start' }, dir);
      expect(confirmed).toBe(false);

      // store.db rolled back AND external progress.db cursor must NOT have advanced.
      const receipt = readGroupContextDeliveryReceipt(consumer.appId, consumer.chatId, consumer.turnId, dir, consumer.epoch);
      expect(receipt?.confirmedAt).toBeUndefined();
      expect(receipt?.nativeConsumedAt).toBeUndefined();
      expect(readGroupProgress(dir, scopeKey)?.confirmed_id).toBeNull();

      // Once the overflowing output rows are removed, confirmation commits and advances progress.db.
      const cleanDb = openDatabaseSyncOrThrow(join(dir, 'group-context-delivery', 'store.db'));
      try {
        cleanDb.prepare('DELETE FROM native_output_sequences WHERE turn_id = ? AND seq > 1').run('om_1');
      } finally {
        cleanDb.close();
      }

      const retried = mode === 'terminal'
        ? confirmGroupContextDelivery(consumer, dir)
        : confirmGroupContextNativeInput(consumer, { kind: 'codex_rpc_turn_start' }, dir);
      expect(retried).toBe(true);
      expect(readGroupProgress(dir, scopeKey)?.confirmed_id).toBe('om_1');
    },
  );

  it('refuses promoteGroupContextDeliveryEpoch when the target epoch already exists on the same turn', () => {
    const dir = tempDir();
    const provisionalEpoch = JSON.stringify(['session-one', 'codex', 'fresh:turn-one']);
    const targetEpoch = JSON.stringify(['session-one', 'codex', 'native-existing']);
    const provisional = binding({ epoch: provisionalEpoch, workerGeneration: 1 });

    const first = bundle({ epoch: provisionalEpoch, body: 'provisional snapshot' });
    const existingTarget = bundle({ epoch: targetEpoch, body: 'existing target snapshot' });
    writePreparedGroupContext(first, dir);
    bindGroupContextDelivery(provisional, dir);
    writePreparedGroupContext(existingTarget, dir);

    expect(promoteGroupContextDeliveryEpoch(provisional, 'native-existing', 1, dir)).toBeUndefined();
    expect(readGroupContextDeliveryBinding('app-one', 'oc_room_one', 'turn-one', dir, provisionalEpoch)).toEqual(provisional);
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dir, provisionalEpoch)).toEqual(first);
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dir, targetEpoch)).toEqual(existingTarget);
  });

  it('validates and defensively deep-copies progress snapshots in normalizePrepared', async () => {
    const dir = tempDir();
    transientDirs.push(dir);
    const gen = await enableProgress('app-one', 'oc_room_one', true, dir);

    const progress = {
      scope: 'main',
      generation: gen,
      advance: true,
      base: { id: 'om_0', time: 1_000 },
      time: 2_000,
    };
    const input = bundle({ includedSeqs: [], throughSeq: 0, progress });
    const written = writePreparedGroupContext(input, dir);

    // Mutate both caller input and returned object; stored snapshot must remain immutable.
    progress.scope = 'mutated-scope';
    progress.base.id = 'mutated-base';
    written.progress!.scope = 'mutated-return';
    written.progress!.base!.id = 'mutated-return-base';

    const stored = readPreparedGroupContext('app-one', 'oc_room_one', 'turn-one', dir);
    expect(stored?.progress).toEqual({
      scope: 'main',
      generation: gen,
      advance: true,
      base: { id: 'om_0', time: 1_000 },
      time: 2_000,
    });

    // Malformed progress snapshots must be rejected.
    const malformedCases: unknown[] = [
      null,
      'invalid',
      { scope: '', generation: gen, advance: true, base: null, time: 1 },
      { scope: 'main', generation: `${gen}\0`, advance: true, base: null, time: 1 },
      { scope: 'main', generation: gen, advance: 'yes', base: null, time: 1 },
      { scope: 'main', generation: gen, advance: true, base: { id: '', time: 1 }, time: 1 },
      { scope: 'main', generation: gen, advance: true, base: { id: 'om_0', time: -1 }, time: 1 },
      { scope: 'main', generation: gen, advance: true, base: { id: 'om_0', time: 1, extra: 1 }, time: 1 },
      { scope: 'main', generation: gen, advance: true, base: null, time: -5 },
      { scope: 'main', generation: gen, advance: true, base: null, time: 1, extraField: 'inject' },
    ];
    for (let i = 0; i < malformedCases.length; i++) {
      expect(() => writePreparedGroupContext(bundle({
        turnId: `bad-progress-${i}`,
        includedSeqs: [],
        throughSeq: 0,
        progress: malformedCases[i] as PreparedGroupContext['progress'],
      }), dir)).toThrow();
    }
  });
});

describe('migration poison-row isolation and deliveredSeqs semantics', () => {
  it('isolates corrupted rows during confirmed_source_sequences migration and seeds only deliveredSeqs', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'group-context-delivery'), { mode: 0o700 });
    const dbPath = join(dir, 'group-context-delivery', 'store.db');
    const now = Date.now();
    const expiresAt = now + 30 * DAY;

    // Construct a legacy pre-confirmed_source_sequences store containing healthy tenants and one poisoned row.
    const legacy = openDatabaseSyncOrThrow(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE prepared_contexts (
          app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          snapshot_epoch TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          payload TEXT NOT NULL,
          session_id TEXT,
          epoch TEXT,
          worker_generation INTEGER,
          promoted_from_epoch TEXT,
          promoted_from_worker_generation INTEGER,
          confirmed_at INTEGER,
          native_consumed_at INTEGER,
          native_consumed_proof TEXT,
          dispatched_at INTEGER,
          dispatched_payload TEXT,
          PRIMARY KEY (app_id, chat_id, turn_id, snapshot_epoch)
        );
        CREATE TABLE native_output_sequences (
          app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          snapshot_epoch TEXT NOT NULL DEFAULT '',
          seq INTEGER NOT NULL,
          PRIMARY KEY (app_id, chat_id, turn_id, snapshot_epoch, seq)
        );
      `);

      const insert = legacy.prepare(`INSERT INTO prepared_contexts
        (app_id, chat_id, turn_id, snapshot_epoch, created_at, expires_at, payload, session_id, epoch,
          worker_generation, confirmed_at, dispatched_at, dispatched_payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

      // Tenant A: has sources [2, 5], but dispatch only delivered [2].
      const partialBundle = bundle({
        appId: 'app-healthy-a',
        chatId: 'oc_healthy_a',
        turnId: 'turn-a',
        createdAt: now,
        epoch: 'epoch-a',
        includedSeqs: [2, 5],
        throughSeq: 5,
        sources: [
          { seq: 2, text: '[1] alpha' },
          { seq: 5, text: '[2] beta' },
        ],
      });
      const partialDispatch: PreparedGroupContextDispatch = {
        at: now,
        body: '<shared_group_context>\n[1] alpha\n</shared_group_context>',
        includedSeqs: [2],
        attachments: [],
      };
      insert.run(
        partialBundle.appId, partialBundle.chatId, partialBundle.turnId, 'epoch-a', now, expiresAt,
        JSON.stringify(partialBundle), 'sess-a', 'epoch-a', 1, now, now, JSON.stringify(partialDispatch),
      );

      // Tenant B: has sources [7, 8], confirmed without any recorded dispatch -> must cover none.
      const undispatchedBundle = bundle({
        appId: 'app-healthy-b',
        chatId: 'oc_healthy_b',
        turnId: 'turn-b',
        createdAt: now,
        epoch: 'epoch-b',
        includedSeqs: [7, 8],
        throughSeq: 8,
        sources: [
          { seq: 7, text: '[1] alpha' },
          { seq: 8, text: '[2] beta' },
        ],
      });
      insert.run(
        undispatchedBundle.appId, undispatchedBundle.chatId, undispatchedBundle.turnId, 'epoch-b', now, expiresAt,
        JSON.stringify(undispatchedBundle), 'sess-b', 'epoch-b', 1, now, null, null,
      );

      // Tenant C: pre-sources legacy bundle [10, 11], confirmed -> keeps terminal receipt coverage.
      const legacyBundle = bundle({
        appId: 'app-healthy-c',
        chatId: 'oc_healthy_c',
        turnId: 'turn-c',
        createdAt: now,
        epoch: 'epoch-c',
        includedSeqs: [10, 11],
        throughSeq: 11,
      });
      insert.run(
        legacyBundle.appId, legacyBundle.chatId, legacyBundle.turnId, 'epoch-c', now, expiresAt,
        JSON.stringify(legacyBundle), 'sess-c', 'epoch-c', 1, now, null, null,
      );

      // Tenant D: poisoned row with malformed JSON payload.
      insert.run(
        'app-poison', 'oc_poison', 'turn-poison', 'epoch-poison', now, expiresAt,
        '{corrupted json', 'sess-poison', 'epoch-poison', 1, now, null, null,
      );
    } finally {
      legacy.close();
    }

    // Healthy tenants migrate cleanly and respect deliveredSeqs semantics.
    expect(getDeliveredGroupContextSeqs('app-healthy-a', 'oc_healthy_a', 'sess-a', 'epoch-a', dir)).toEqual([2]);
    expect(getDeliveredGroupContextSeqs('app-healthy-b', 'oc_healthy_b', 'sess-b', 'epoch-b', dir)).toEqual([]);
    expect(getDeliveredGroupContextSeqs('app-healthy-c', 'oc_healthy_c', 'sess-c', 'epoch-c', dir)).toEqual([10, 11]);

    // Poisoned tenant remains strictly fail-closed on both reads and coverage queries.
    expect(readPreparedGroupContext('app-poison', 'oc_poison', 'turn-poison', dir, 'epoch-poison')).toBeUndefined();
    expect(getDeliveredGroupContextSeqs('app-poison', 'oc_poison', 'sess-poison', 'epoch-poison', dir)).toEqual([]);
  });
});

describe('bounded pruning and transient cache eviction', () => {
  it('prunes expired confirmed_source_sequences in progress mode', async () => {
    const dir = tempDir();
    transientDirs.push(dir);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

    const gen = await enableProgress('app-one', 'oc_room_one', true, dir);

    const item = bundle({
      createdAt: now,
      includedSeqs: [3, 6],
      throughSeq: 9,
      progress: { scope: 'main', generation: gen, advance: false, base: null, time: now },
    });
    const consumer = binding();
    writePreparedGroupContext(item, dir);
    bindGroupContextDelivery(consumer, dir);
    expect(confirmGroupContextDelivery(consumer, dir)).toBe(true);
    expect(getDeliveredGroupContextSeqs('app-one', 'oc_room_one', 'session-one', 'native-one', dir)).toEqual([3, 6]);

    clock.mockReturnValue(now + 30 * DAY);
    expect(getDeliveredGroupContextSeqs('app-one', 'oc_room_one', 'session-one', 'native-one', dir)).toEqual([]);
  });

  it('caps confirmed_source_sequences at 200,000 rows by pruning earliest-expiring rows first', () => {
    const dir = tempDir();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);

    // Initialize store via public API first.
    const seed = bundle({ turnId: 'turn-seed', includedSeqs: [], throughSeq: 0, createdAt: now });
    writePreparedGroupContext(seed, dir);

    // Bulk-populate 200,000 soon-expiring confirmed source rows.
    const db = openDatabaseSyncOrThrow(join(dir, 'group-context-delivery', 'store.db'));
    try {
      db.exec('BEGIN IMMEDIATE');
      const insert = db.prepare(`INSERT INTO confirmed_source_sequences
        (app_id, chat_id, session_id, epoch, seq, expires_at) VALUES (?, ?, ?, ?, ?, ?)`);
      const soonExpiry = now + DAY;
      for (let seq = 1; seq <= 200_000; seq++) {
        insert.run('app-old', 'oc_old', 'sess-old', 'epoch-old', seq, soonExpiry);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    // Confirm a newer turn expiring later (now + 30 * DAY) with 3 seqs.
    const fresh = bundle({
      appId: 'app-new',
      chatId: 'oc_new',
      turnId: 'turn-new',
      createdAt: now,
      includedSeqs: [101, 102, 103],
      throughSeq: 105,
    });
    const freshConsumer = binding({
      appId: 'app-new',
      chatId: 'oc_new',
      turnId: 'turn-new',
      sessionId: 'sess-new',
      epoch: 'epoch-new',
    });
    writePreparedGroupContext(fresh, dir);
    bindGroupContextDelivery(freshConsumer, dir);
    expect(confirmGroupContextDelivery(freshConsumer, dir)).toBe(true);

    expect(getDeliveredGroupContextSeqs('app-new', 'oc_new', 'sess-new', 'epoch-new', dir)).toEqual([101, 102, 103]);

    const checkDb = openDatabaseSyncOrThrow(join(dir, 'group-context-delivery', 'store.db'));
    try {
      expect(checkDb.prepare('SELECT COUNT(*) AS count FROM confirmed_source_sequences').get()).toEqual({ count: 200_000 });
      expect(
        checkDb.prepare("SELECT COUNT(*) AS count FROM confirmed_source_sequences WHERE app_id = 'app-old'").get(),
      ).toEqual({ count: 199_997 });
    } finally {
      checkDb.close();
    }
  });

  it('evicts least-recently-used transient stores once more than 64 dataDirs are active', async () => {
    const dirs: string[] = [];
    for (let i = 0; i < 66; i++) {
      const dir = tempDir(`botmux-lru-${i}-`);
      dirs.push(dir);
      transientDirs.push(dir);
      const gen = await enableProgress('app-one', 'oc_room_one', true, dir);
      writePreparedGroupContext(bundle({
        turnId: `turn-${i}`,
        includedSeqs: [],
        throughSeq: 0,
        progress: { scope: 'main', generation: gen, advance: false, base: null, time: 1_000 + i },
      }), dir);

      // Refresh dir[0] just before eviction triggers so dir[1] becomes the LRU victim instead.
      if (i === 63) {
        expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-0', dirs[0])).toBeDefined();
      }
    }

    // With 66 stores created and cap = 64, dir[1] and dir[2] were evicted while refreshed dir[0] and latest dir[65] survive.
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-1', dirs[1])).toBeUndefined();
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-2', dirs[2])).toBeUndefined();
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-0', dirs[0])).toBeDefined();
    expect(readPreparedGroupContext('app-one', 'oc_room_one', 'turn-65', dirs[65])).toBeDefined();
  });
});
