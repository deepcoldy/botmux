import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeSupabaseTargetUrl,
  cancelSupabaseFeedbackMigration,
  getSupabaseFeedbackMigration,
  prepareSupabaseFeedbackMigration,
  resumeSupabaseFeedbackMigration,
  type SupabaseFeedbackMigration,
} from '../src/services/feedback-supabase-migration.js';
import { readFeedbackStorageConfig, saveFeedbackStorageCandidate } from '../src/services/feedback-storage-config.js';
import { restoreFeedbackSource } from '../src/services/feedback-maintenance.js';
import { openDatabaseSync } from '../src/services/sqlite-compat.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';

type Row = Record<string, unknown>;

const originalFetch = globalThis.fetch;
const savedEnv = new Map<string, string | undefined>();
const directories: string[] = [];

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}

const stable = (value: unknown): string => JSON.stringify(value, (_key, child) => (
  child && typeof child === 'object' && !Array.isArray(child)
    ? Object.fromEntries(Object.entries(child).sort(([left], [right]) => left.localeCompare(right)))
    : child
));

const sha256 = (value: string | Buffer) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

async function makeTempDir(prefix = 'supabase-migration-hardening-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  directories.push(dir);
  const home = join(dir, 'home');
  await mkdir(home, { recursive: true });
  setEnv('HOME', home);
  setEnv('USERPROFILE', home);
  setEnv('BOTMUX_TEST_SUPABASE_KEY', 'sb_secret_hardening-test-only');
  return dir;
}

async function seedSqliteStore(dir: string): Promise<{ responseId: string }> {
  const store = await SkillFeedbackStore.open(dir);
  try {
    const response = store.createResponse({ interactionId: 'hardening-interaction', content: 'original answer' });
    store.createDelivery({
      responseId: response.responseId,
      platform: 'lark',
      platformAppId: 'app',
      platformMessageId: 'msg-1',
    });
    store.recordFeedback({
      platform: 'lark',
      platformAppId: 'app',
      platformMessageId: 'msg-1',
      operatorSubjectId: 'user-1',
      result: 'helpful',
      callbackKey: 'cb-1',
    });
    store.readFeedbackEventsAfter({ after: 0, limit: 100 });
    return { responseId: response.responseId };
  } finally {
    store.close();
  }
}

interface MockRpcOptions {
  instanceId: string;
  initialState?: 'empty' | 'migrating' | 'active';
  onOperation?: (op: string, args: unknown[], ctx: {
    tables: Map<string, Row[]>;
    meta: Row;
    setMeta: (next: Row) => void;
    calls: Array<{ op: string; args: unknown[] }>;
  }) => unknown | Promise<unknown>;
}

function createMockSupabaseRpc(options: MockRpcOptions) {
  const tables = new Map<string, Row[]>();
  const calls: Array<{ op: string; args: unknown[] }> = [];
  let meta: Row = {
    singleton: 1,
    version: 1,
    state: options.initialState ?? 'empty',
    instance_id: options.instanceId,
    migration_id: null,
    source_fingerprint: null,
    verified: options.initialState === 'active' ? 1 : 0,
  };
  const setMeta = (next: Row) => { meta = next; };

  const transport: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      p_operation: string;
      p_args: unknown[];
      p_instance_id: string;
    };
    const op = body.p_operation;
    const args = body.p_args;
    calls.push({ op, args });

    if (options.onOperation) {
      const override = await options.onOperation(op, args, { tables, meta, setMeta, calls });
      if (override !== undefined) {
        return new Response(JSON.stringify({ version: 1, result: override }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    let result: unknown;
    switch (op) {
      case 'migration_status':
        result = meta;
        break;
      case 'migration_prepare':
        meta = { ...meta, state: 'migrating', migration_id: args[0], source_fingerprint: args[1] };
        result = meta;
        break;
      case 'migration_import': {
        const [, table, rows] = args as [string, string, Row[]];
        if (table === 'feedback_event_stream_counter') {
          tables.set(table, rows);
        } else {
          tables.set(table, [...(tables.get(table) ?? []), ...rows]);
        }
        result = meta;
        break;
      }
      case 'migration_snapshot': {
        const [, table, offset, limit] = args as [string, string, number, number];
        const rows = (tables.get(table) ?? []).slice(offset, offset + limit);
        result = { rows, meta };
        break;
      }
      case 'migration_activate':
        meta = { ...meta, state: 'active', verified: 1 };
        result = meta;
        break;
      default:
        throw new Error(`unexpected_op:${op}`);
    }
    return new Response(JSON.stringify({ version: 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  return {
    transport,
    tables,
    calls,
    get meta() { return meta; },
    setMeta,
  };
}

async function prepareSqliteToSupabase(dir: string, url = 'https://migration.example.com') {
  const baseConfig = await readFeedbackStorageConfig(dir);
  const saved = await saveFeedbackStorageCandidate(dir, baseConfig.generation, {
    backend: 'supabase',
    supabase: {
      url,
      keyRef: 'env:BOTMUX_TEST_SUPABASE_KEY',
      schema: 'feedback',
      requestTimeoutMs: 3000,
    },
  });
  const job = await prepareSupabaseFeedbackMigration(dir, {
    requestId: `req-${randomUUID()}`,
    expectedGeneration: saved.generation,
    maintenanceConfirmed: true,
  });
  return { config: saved, job };
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('SSRF target URL boundary', () => {
  it.each([
    'https://127.0.0.1/',
    'https://127.255.255.254/',
    'https://127.1/',
    'https://0x7f000001/',
    'https://2130706433/',
    'https://0.0.0.0/',
    'https://10.0.0.1/',
    'https://172.16.0.1/',
    'https://172.31.255.255/',
    'https://192.168.1.1/',
    'https://169.254.169.254/',
    'https://100.64.0.1/',
    'https://100.127.255.255/',
    'https://224.0.0.1/',
    'https://240.0.0.1/',
    'https://255.255.255.255/',
    'https://localhost/',
    'https://LOCALHOST./',
    'https://api.localhost/',
    'https://db.local/',
    'https://svc.internal/',
    'https://metadata.google.internal/',
    'https://metadata.goog/',
    'https://[::]/',
    'https://[::1]/',
    'https://[fc00::1]/',
    'https://[fd12:3456::1]/',
    'https://[fe80::1]/',
    'https://[ff02::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:169.254.169.254]/',
    'https://[::ffff:10.0.0.1]/',
    'https://[::ffff:192.168.1.1]/',
    'https://[::ffff:100.64.0.1]/',
    'http://example.supabase.co/',
    'https://user:pass@example.supabase.co/',
    'https://example.supabase.co/rest/v1',
    'https://example.supabase.co/?x=1',
    'https://example.supabase.co/#frag',
    `https://${'a'.repeat(2045)}.com/`,
  ])('rejects unsafe Supabase target URL: %s', rawUrl => {
    expect(() => assertSafeSupabaseTargetUrl(rawUrl)).toThrow('feedback_supabase_target_url_unsafe');
  });

  it.each([
    'https://example.supabase.co',
    'https://migration.example.com/',
    'https://93.184.216.34/',
    'https://172.32.0.1/',
    'https://100.128.0.1/',
    'https://[2606:4700:4700::1111]/',
    'https://[::ffff:93.184.216.34]/',
  ])('accepts safe public HTTPS Supabase target URL: %s', rawUrl => {
    expect(() => assertSafeSupabaseTargetUrl(rawUrl)).not.toThrow();
  });

  it.each([
    'https://127.0.0.1/',
    'https://169.254.169.254/',
    'https://[::ffff:127.0.0.1]/',
    'https://metadata.google.internal/',
  ])('blocks prepareSupabaseFeedbackMigration for unsafe candidate URL %s without creating a job', async unsafeUrl => {
    const dir = await makeTempDir();
    const baseConfig = await readFeedbackStorageConfig(dir);
    const saved = await saveFeedbackStorageCandidate(dir, baseConfig.generation, {
      backend: 'supabase',
      supabase: {
        url: unsafeUrl,
        keyRef: 'env:BOTMUX_TEST_SUPABASE_KEY',
        schema: 'feedback',
        requestTimeoutMs: 3000,
      },
    });
    await expect(prepareSupabaseFeedbackMigration(dir, {
      requestId: 'ssrf-prepare',
      expectedGeneration: saved.generation,
      maintenanceConfirmed: true,
    })).rejects.toThrow('feedback_supabase_target_url_unsafe');
  });

  it('blocks resume and cancel before issuing any fetch when a persisted job targets an unsafe URL', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const baseConfig = await readFeedbackStorageConfig(dir);
    const unsafeTarget = {
      backend: 'supabase' as const,
      supabase: {
        url: 'https://169.254.169.254/',
        keyRef: 'env:BOTMUX_TEST_SUPABASE_KEY',
        schema: 'feedback',
        requestTimeoutMs: 3000,
      },
    };
    const persistedConfig = {
      ...baseConfig,
      generation: baseConfig.generation + 1,
      candidate: unsafeTarget,
    };
    await writeFile(join(dir, 'feedback-storage.json'), JSON.stringify(persistedConfig), { mode: 0o600 });
    const migrationId = randomUUID();
    const jobDir = join(dir, 'feedback-supabase-migrations');
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    const job: SupabaseFeedbackMigration = {
      migrationId,
      requestId: 'persisted-ssrf',
      phase: 'preflight',
      sourceFreezeId: migrationId,
      expectedGeneration: persistedConfig.generation,
      sourceInstanceId: persistedConfig.instanceId,
      source: persistedConfig.active,
      sourceConfig: persistedConfig,
      configFingerprint: sha256(stable(persistedConfig)),
      target: unsafeTarget,
      sourceFingerprint: 'sha256:fake',
      imported: {},
      blockers: [],
    };
    await writeFile(join(jobDir, `${migrationId}.json`), JSON.stringify(job), { mode: 0o600 });

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('fetch must not be called for unsafe target URL');
    };

    const resumed = await resumeSupabaseFeedbackMigration(dir, migrationId);
    expect(resumed.phase).toBe('blocked');
    expect(resumed.blockers).toEqual(['feedback_supabase_target_url_unsafe']);
    expect(fetchCalls).toBe(0);

    await expect(cancelSupabaseFeedbackMigration(dir, migrationId, {
      confirmed: true,
      actor: 'operator',
      reason: 'abort unsafe target',
      evidence: 'test:ssrf-cancel',
    })).rejects.toThrow('feedback_supabase_target_url_unsafe');
    expect(fetchCalls).toBe(0);
  });
});

describe('Bounded snapshot pagination and multiset import reconciliation', () => {
  it('fails closed when target migration_snapshot ignores offset and keeps returning 500 rows', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);
    let snapshotCalls = 0;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op, args, ctx) {
        if (op === 'migration_snapshot' && args[1] === 'interactions') {
          snapshotCalls++;
          const filler = Array.from({ length: 500 }, (_, i) => ({
            interaction_id: `loop-${i}`,
            context_json: null,
            created_at: '2026-01-01T00:00:00Z',
          }));
          return { rows: filler, meta: ctx.meta };
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;

    const result = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(result.phase).toBe('blocked');
    expect(result.blockers).toEqual(['feedback_supabase_response_invalid']);
    expect(snapshotCalls).toBe(1);
  });

  it('rejects duplicate-row partial import via multiset count instead of Set membership collapse', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    // First run up to import failure so source is frozen and snapshot exists on disk.
    let failImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && failImport) {
          failImport = false;
          throw new Error('simulated network drop');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;
    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');
    expect(blocked.snapshotPath).toBeDefined();

    // Rewrite snapshot so `interactions` contains two rows with identical canonical content,
    // and update job fingerprint + pending state to chunk [1, 2) with imported=1.
    const snapshot = JSON.parse(await readFile(blocked.snapshotPath!, 'utf8')) as {
      version: 1;
      instanceId: string;
      configFingerprint: string;
      sourceMeta: Row;
      tables: Record<string, Row[]>;
    };
    const duplicateRow = { ...snapshot.tables.interactions[0] };
    snapshot.tables.interactions = [duplicateRow, { ...duplicateRow }];
    const rawSnapshot = stable(snapshot);
    await writeFile(blocked.snapshotPath!, rawSnapshot, { mode: 0o600 });
    const newFingerprint = sha256(rawSnapshot);

    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const currentJob = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    currentJob.sourceFingerprint = newFingerprint;
    currentJob.imported = { interactions: 1 };
    currentJob.pending = { operation: 'import', table: 'interactions', offset: 1, count: 1 };
    await writeFile(jobFile, JSON.stringify(currentJob), { mode: 0o600 });

    // Target only persisted ONE copy of duplicateRow (the second chunk never landed).
    rpc.setMeta({
      singleton: 1,
      version: 1,
      state: 'migrating',
      instance_id: config.instanceId,
      migration_id: job.migrationId,
      source_fingerprint: newFingerprint,
      verified: 0,
    });
    rpc.tables.set('interactions', [duplicateRow]);

    const second = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(second.phase).toBe('blocked');
    expect(second.blockers).toEqual(['feedback_supabase_import_outcome_unknown']);
    expect(second.imported.interactions).toBe(1);

    // Once target actually has BOTH copies, reconcile advances imported cursor to 2 and completes.
    rpc.tables.set('interactions', [duplicateRow, { ...duplicateRow }]);
    const completed = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(completed.phase, JSON.stringify(completed.blockers)).toBe('complete');
    expect(completed.imported.interactions).toBe(2);
  });

  it('rejects out-of-bounds or non-monotonic pending import offset/count in reconcile', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    let failImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && failImport) {
          failImport = false;
          throw new Error('simulated drop');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;
    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');

    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const savedJob = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;

    // Case 1: pending.offset does not match imported cursor (0 vs 5) -> state invalid.
    savedJob.imported = { interactions: 0 };
    savedJob.pending = { operation: 'import', table: 'interactions', offset: 5, count: 1 };
    await writeFile(jobFile, JSON.stringify(savedJob), { mode: 0o600 });
    const mismatchedOffset = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(mismatchedOffset.phase).toBe('blocked');
    expect(mismatchedOffset.blockers).toEqual(['feedback_migration_state_invalid']);
    expect(mismatchedOffset.imported.interactions).toBe(0);

    // Case 2: pending.offset + pending.count exceeds snapshot length -> state invalid.
    savedJob.imported = { interactions: 0 };
    savedJob.pending = { operation: 'import', table: 'interactions', offset: 0, count: 999 };
    await writeFile(jobFile, JSON.stringify(savedJob), { mode: 0o600 });
    const overLength = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(overLength.phase).toBe('blocked');
    expect(overLength.blockers).toEqual(['feedback_migration_state_invalid']);
    expect(overLength.imported.interactions).toBe(0);
  });
});

describe('State deserialization, size cap, and SQLite symlink hardening', () => {
  it('rejects oversized state files exceeding 1 MiB', async () => {
    const dir = await makeTempDir();
    const { job } = await prepareSqliteToSupabase(dir);
    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const inflated = { ...job, blockers: ['x'.repeat(1024 * 1024 + 64)] };
    await writeFile(jobFile, JSON.stringify(inflated), { mode: 0o600 });
    await expect(getSupabaseFeedbackMigration(dir, job.migrationId)).rejects.toThrow('feedback_migration_file_invalid');
  });

  it('rejects prototype pollution keys and corrupted imported/pending/scalar fields in state JSON', async () => {
    const dir = await makeTempDir();
    const { job } = await prepareSqliteToSupabase(dir);
    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const validRaw = await readFile(jobFile, 'utf8');

    const badPayloads: string[] = [
      validRaw.replace(/\}$/, ',"__proto__":{"polluted":true}}'),
      JSON.stringify({ ...job, imported: { interactions: -1 } }),
      JSON.stringify({ ...job, imported: { interactions: '0' } }),
      JSON.stringify({ ...job, imported: { unknown_table: 1 } }),
      JSON.stringify({ ...job, imported: [] }),
      JSON.stringify({ ...job, pending: { operation: 'import', table: 'interactions', offset: null, count: 1 } }),
      JSON.stringify({ ...job, pending: { operation: 'import', table: 'interactions', offset: 0, count: 0 } }),
      JSON.stringify({ ...job, sourceIdentity: { dev: -1, ino: 10 } }),
      JSON.stringify({ ...job, blockers: [42] }),
      JSON.stringify({ ...job, verified: 'yes' }),
    ];

    for (const payload of badPayloads) {
      await writeFile(jobFile, payload, { mode: 0o600 });
      await expect(getSupabaseFeedbackMigration(dir, job.migrationId)).rejects.toThrow('feedback_migration_state_invalid');
    }
  });

  it('fails closed with feedback_migration_identity_conflict on a dangling SQLite stage symlink', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);
    const stageDir = join(dir, 'feedback-supabase-migrations', job.migrationId, 'sqlite');
    await mkdir(stageDir, { recursive: true, mode: 0o700 });
    await symlink(join(dir, 'nonexistent-source.sqlite'), join(stageDir, 'botmux-feedback.sqlite'));

    const rpc = createMockSupabaseRpc({ instanceId: config.instanceId });
    globalThis.fetch = rpc.transport;

    const result = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(result.phase).toBe('blocked');
    expect(result.blockers).toEqual(['feedback_migration_identity_conflict']);
  });

  it('rejects a symlinked SQLite source file on both resume and cancel', async () => {
    const dir = await makeTempDir();
    const otherDir = await makeTempDir('supabase-symlink-target-');
    await seedSqliteStore(otherDir);
    await symlink(join(otherDir, 'botmux-feedback.sqlite'), join(dir, 'botmux-feedback.sqlite'));
    const { config, job } = await prepareSqliteToSupabase(dir);

    const rpc = createMockSupabaseRpc({ instanceId: config.instanceId });
    globalThis.fetch = rpc.transport;

    const resumed = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(resumed.phase).toBe('blocked');
    expect(resumed.blockers).toEqual(['feedback_migration_source_identity_conflict']);

    await expect(cancelSupabaseFeedbackMigration(dir, job.migrationId, {
      confirmed: true,
      actor: 'operator',
      reason: 'reject symlink source',
      evidence: 'test:symlink-source',
    })).rejects.toThrow('feedback_migration_source_identity_conflict');
  });
});

describe('Strict integer normalization and schema identifier defense', () => {
  it.each([
    ['empty string', 'duration_ms', ''],
    ['whitespace string', 'duration_ms', '   '],
    ['boolean false', 'sequence', false],
    ['boolean true', 'sequence', true],
    ['empty array', 'value', []],
    ['precision-loss float string', 'feedback_order', '9007199254740991.0000000000000001'],
    ['scientific notation', 'duration_ms', '1e3'],
    ['hex literal', 'duration_ms', '0x10'],
    ['leading zero', 'value', '01'],
    ['negative zero string', 'value', '-0'],
  ])('rejects invalid integer coercion (%s) from target rows during verification', async (_label, column, badValue) => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op, args, ctx) {
        if (op === 'migration_snapshot' && args[1] === 'feedback_event_stream_counter') {
          return { rows: [{ singleton: 1, [column]: badValue }], meta: ctx.meta };
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;

    const result = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(result.phase).toBe('blocked');
    expect(result.blockers).toEqual(['feedback_migration_integer_invalid']);
  });

  it('rejects malicious schema identifiers in persisted migration state', async () => {
    const dir = await makeTempDir();
    const { job } = await prepareSqliteToSupabase(dir);
    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);

    // Malicious Supabase schema with recomputed valid configFingerprint.
    const badSupabaseTarget = {
      backend: 'supabase' as const,
      supabase: { ...job.target.supabase, schema: 'feedback"; DROP TABLE x; --' },
    };
    const badSupabaseConfig = { ...job.sourceConfig, candidate: badSupabaseTarget };
    const badSupabaseJob = {
      ...job,
      target: badSupabaseTarget,
      sourceConfig: badSupabaseConfig,
      configFingerprint: sha256(stable(badSupabaseConfig)),
    };
    await writeFile(jobFile, JSON.stringify(badSupabaseJob), { mode: 0o600 });
    await expect(getSupabaseFeedbackMigration(dir, job.migrationId)).rejects.toThrow('feedback_storage_schema_invalid');

    // Malicious PostgreSQL source schema with recomputed valid configFingerprint.
    const badPgSource = {
      backend: 'postgresql' as const,
      postgres: {
        host: '127.0.0.1',
        port: 5432,
        database: 'botmux',
        user: 'botmux',
        schema: 'public"; CREATE TABLE pwned(x int); --',
        passwordRef: 'env:BOTMUX_TEST_PG_PASSWORD',
        tls: { mode: 'disable' as const },
        connectTimeoutMs: 3000,
      },
    };
    const badPgConfig = { ...job.sourceConfig, active: badPgSource };
    const badPgJob = {
      ...job,
      source: badPgSource,
      sourceConfig: badPgConfig,
      configFingerprint: sha256(stable(badPgConfig)),
    };
    await writeFile(jobFile, JSON.stringify(badPgJob), { mode: 0o600 });
    await expect(getSupabaseFeedbackMigration(dir, job.migrationId)).rejects.toThrow('feedback_storage_schema_invalid');
  });
});

describe('Cancellation and resume state machine hardening', () => {
  it('breaks cancelling + remote active deadlock so subsequent resume converges instead of looping', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    // Run until activation fails with uncommitted reply, leaving verified=true & sourceRetired=true.
    // Then test the race where job is in `cancelling` while remote meta.state is `active`.
    let failActivate = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op, _args, ctx) {
        if (op === 'migration_activate' && failActivate) {
          failActivate = false;
          ctx.setMeta({ ...ctx.meta, state: 'active', verified: 1 });
          throw new Error('activation reply lost');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;

    const afterActivateDrop = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(afterActivateDrop.phase).toBe('blocked');
    expect(afterActivateDrop.verified).toBe(true);
    expect(afterActivateDrop.sourceRetired).toBe(true);

    // Case A: simulate cancel race where checkCancellation saw `migrating` (before sourceRetired flag was saved)
    // and then remote flipped to `active` by the time finishCancellation executes.
    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const racedJob = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    // Put job in cancelling state with pending retire (not yet marked sourceRetired on disk) while remote is active.
    const cancellingJob: SupabaseFeedbackMigration = {
      ...racedJob,
      phase: 'cancelling',
      sourceRetired: undefined,
      pending: { operation: 'retire' },
      cancellation: {
        confirmed: true,
        actor: 'operator',
        reason: 'raced cancel',
        evidence: 'test:deadlock',
        at: new Date().toISOString(),
      },
    };
    await writeFile(jobFile, JSON.stringify(cancellingJob), { mode: 0o600 });

    // Resuming a job stuck in `cancelling` when remote is `active` must NOT deadlock; it must converge to `complete`.
    const converged = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(converged.phase, JSON.stringify(converged.blockers)).toBe('complete');

    // Case B: direct cancel hitting remote `active` inside finishCancellation transitions phase out of `cancelling` to `blocked`.
    const dir2 = await makeTempDir();
    await seedSqliteStore(dir2);
    const setup2 = await prepareSqliteToSupabase(dir2);
    let dropVerify = true;
    let statusChecksAfterDrop = 0;
    const rpc2 = createMockSupabaseRpc({
      instanceId: setup2.config.instanceId,
      onOperation(op, _args, ctx) {
        if (op === 'migration_snapshot' && dropVerify) {
          dropVerify = false;
          throw new Error('drop during verify');
        }
        if (!dropVerify && op === 'migration_status') {
          statusChecksAfterDrop++;
          // checkCancellation sees migrating (call 1), finishCancellation sees active (call 2).
          if (statusChecksAfterDrop >= 2) {
            ctx.setMeta({ ...ctx.meta, state: 'active', verified: 1 });
          }
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc2.transport;

    const blocked2 = await resumeSupabaseFeedbackMigration(dir2, setup2.job.migrationId);
    expect(blocked2.phase).toBe('blocked');

    await expect(cancelSupabaseFeedbackMigration(dir2, setup2.job.migrationId, {
      confirmed: true,
      actor: 'operator',
      reason: 'cancel races with activation',
      evidence: 'test:race-active',
    })).rejects.toThrow('feedback_migration_already_activated_resume_required');

    const persistedAfterCancel = await getSupabaseFeedbackMigration(dir2, setup2.job.migrationId);
    expect(persistedAfterCancel.phase).toBe('blocked');
    expect(persistedAfterCancel.blockers).toEqual(['feedback_migration_already_activated_resume_required']);

    // Subsequent resume is NOT trapped in cancelling loop; it diagnoses early activation cleanly.
    const resumed2 = await resumeSupabaseFeedbackMigration(dir2, setup2.job.migrationId);
    expect(resumed2.phase).toBe('blocked');
    expect(resumed2.blockers).toEqual(['feedback_migration_target_activated_early']);
  });

  it('fails closed on cancel when pending.operation is retire and source guard is missing or not frozen', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    let dropImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && dropImport) {
          dropImport = false;
          throw new Error('drop during import');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;
    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');

    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const saved = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    saved.pending = { operation: 'retire' };
    await writeFile(jobFile, JSON.stringify(saved), { mode: 0o600 });

    // Remove the SQLite source file while pending.operation === 'retire': must refuse cancellation fail-closed.
    await unlink(join(dir, 'botmux-feedback.sqlite'));
    await expect(cancelSupabaseFeedbackMigration(dir, job.migrationId, {
      confirmed: true,
      actor: 'operator',
      reason: 'retire status unknown without source',
      evidence: 'test:retire-missing',
    })).rejects.toThrow('feedback_source_retired');

    // Still not cancelled on disk.
    expect((await getSupabaseFeedbackMigration(dir, job.migrationId)).phase).toBe('blocked');
  });

  it('atomically and idempotently cleans residual SQLite optional-table triggers on cancel retry even after guard deletion', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    let dropImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && dropImport) {
          dropImport = false;
          throw new Error('drop during import');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;
    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');

    // Simulate a partial cancellation crash where restoreFeedbackSource already removed feedback_source_guard
    // and core triggers, while feedback_supabase_guard_feedback_event_stream_* triggers remain and job is `cancelling`.
    await restoreFeedbackSource(dir, job.sourceFreezeId);
    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const saved = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    await writeFile(jobFile, JSON.stringify({
      ...saved,
      phase: 'cancelling',
      cancellation: {
        confirmed: true,
        actor: 'operator',
        reason: 'retry after partial cancel',
        evidence: 'test:residual-triggers',
        at: new Date().toISOString(),
      },
    }), { mode: 0o600 });

    // Confirm optional-table trigger is indeed still present before retry.
    const checkDb = await openDatabaseSync(join(dir, 'botmux-feedback.sqlite'), { readOnly: true });
    try {
      const residual = checkDb.prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'feedback_supabase_guard_%'",
      ).all();
      expect(residual.length).toBeGreaterThan(0);
    } finally {
      checkDb.close();
    }

    // Retry cancellation via resumeSupabaseFeedbackMigration.
    const cancelled = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(cancelled.phase).toBe('cancelled');

    // All optional-table triggers must be gone and production feedback writes must succeed.
    const store = await SkillFeedbackStore.open(dir);
    try {
      expect(() => store.recordFeedback({
        platform: 'lark',
        platformAppId: 'app',
        platformMessageId: 'msg-1',
        operatorSubjectId: 'user-1',
        result: 'incorrect',
        callbackKey: 'cb-after-cancel-retry',
      })).not.toThrow();
    } finally {
      store.close();
    }
  });

  it('keeps resume phase monotonic when retrying after verification and source retirement', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    let failFirstActivate = true;
    const observedPhasesDuringRetry: string[] = [];
    let recording = false;
    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);

    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      async onOperation(op) {
        if (recording) {
          const onDisk = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
          observedPhasesDuringRetry.push(onDisk.phase);
        }
        if (op === 'migration_activate' && failFirstActivate) {
          failFirstActivate = false;
          throw new Error('activation transport timeout');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;

    const first = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(first).toMatchObject({ phase: 'blocked', verified: true, sourceRetired: true });

    // Retry while config.generation === expectedGeneration: must NOT regress to draining/snapshot/importing/verifying/retiring.
    recording = true;
    const completed = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(completed.phase, JSON.stringify(completed.blockers)).toBe('complete');
    for (const seen of observedPhasesDuringRetry) {
      expect(['draining', 'snapshot', 'importing', 'verifying', 'retiring']).not.toContain(seen);
    }

    // Simulate retry after config was already switched to expectedGeneration + 1 (e.g. crashed in activating).
    observedPhasesDuringRetry.length = 0;
    const completedRaw = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    await writeFile(jobFile, JSON.stringify({ ...completedRaw, phase: 'activating' }), { mode: 0o600 });
    await chmod(jobFile, 0o600);

    const finalized = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(finalized.phase, JSON.stringify(finalized.blockers)).toBe('complete');
    for (const seen of observedPhasesDuringRetry) {
      expect(['draining', 'snapshot', 'importing', 'verifying', 'retiring']).not.toContain(seen);
    }
  });
});

describe('Snapshot size bound and cancellation recovery branches', () => {
  it('resumes a real >64 MiB snapshot after a committed-but-lost first import', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);

    // Fill the real interactions table with large valid JSON payloads so the
    // generated source.json crosses the old 64 MiB read bound (~37 KiB/row).
    const database = await openDatabaseSync(join(dir, 'botmux-feedback.sqlite'));
    const contextJson = JSON.stringify({ data: 'x'.repeat(36 * 1024) });
    database.exec('BEGIN IMMEDIATE');
    const insert = database.prepare(
      'INSERT INTO interactions (interaction_id, context_json, created_at) VALUES (?, ?, ?)',
    );
    for (let i = 0; i < 2400; i++) {
      insert.run(`bulk-interaction-${i}`, contextJson, '2026-01-01T00:00:00Z');
    }
    database.exec('COMMIT');
    database.close();

    const { config, job } = await prepareSqliteToSupabase(dir);
    let loseFirstImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op, args, ctx) {
        if (op === 'migration_import' && loseFirstImport) {
          const [, table, rows] = args as [string, string, Row[]];
          // The target commits the chunk before the reply is lost to the client.
          ctx.tables.set(table, [...(ctx.tables.get(table) ?? []), ...rows]);
          loseFirstImport = false;
          throw new Error('simulated response loss after commit');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;

    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');
    expect(blocked.snapshotPath).toBeDefined();
    const snapshotBytes = (await stat(blocked.snapshotPath!)).size;
    expect(snapshotBytes).toBeGreaterThan(64 * 1024 * 1024);

    const completed = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(completed.phase, JSON.stringify(completed.blockers)).toBe('complete');
  }, 180_000);

  it('rejects a non-monotonic import offset even when offset+count stays within the snapshot', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const database = await openDatabaseSync(join(dir, 'botmux-feedback.sqlite'));
    const insert = database.prepare(
      'INSERT INTO interactions (interaction_id, context_json, created_at) VALUES (?, ?, ?)',
    );
    for (let i = 0; i < 3; i++) insert.run(`extra-interaction-${i}`, null, '2026-01-01T00:00:00Z');
    database.close();

    const { config, job } = await prepareSqliteToSupabase(dir);
    let dropImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && dropImport) {
          dropImport = false;
          throw new Error('simulated drop');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;

    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');

    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const saved = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    // Snapshot has >=4 rows; offset 1 + count 1 is in bounds but does not match
    // the persisted cursor 0.
    saved.imported = { interactions: 0 };
    saved.pending = { operation: 'import', table: 'interactions', offset: 1, count: 1 };
    await writeFile(jobFile, JSON.stringify(saved), { mode: 0o600 });

    const result = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(result.phase).toBe('blocked');
    expect(result.blockers).toEqual(['feedback_migration_state_invalid']);
    expect(result.imported.interactions).toBe(0);
  });

  it('finishes a cancelling job with pending retire through the resume inner cancellation branch', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    let dropImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && dropImport) {
          dropImport = false;
          throw new Error('simulated drop');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;
    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');

    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const saved = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    await writeFile(jobFile, JSON.stringify({
      ...saved,
      phase: 'cancelling',
      pending: { operation: 'retire' },
      cancellation: {
        confirmed: true,
        actor: 'operator',
        reason: 'retry cancellation during retire pending',
        evidence: 'test:cancelling-retire-inner',
        at: new Date().toISOString(),
      },
    }), { mode: 0o600 });

    const cancelled = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(cancelled.phase, JSON.stringify(cancelled.blockers)).toBe('cancelled');

    const store = await SkillFeedbackStore.open(dir);
    try {
      expect(() => store.recordFeedback({
        platform: 'lark',
        platformAppId: 'app',
        platformMessageId: 'msg-1',
        operatorSubjectId: 'user-1',
        result: 'incorrect',
        callbackKey: 'cb-after-retire-cancel',
      })).not.toThrow();
    } finally {
      store.close();
    }
  });

  it('fails closed through resume when cancelling+pending retire but the source database is gone', async () => {
    const dir = await makeTempDir();
    await seedSqliteStore(dir);
    const { config, job } = await prepareSqliteToSupabase(dir);

    let dropImport = true;
    const rpc = createMockSupabaseRpc({
      instanceId: config.instanceId,
      onOperation(op) {
        if (op === 'migration_import' && dropImport) {
          dropImport = false;
          throw new Error('simulated drop');
        }
        return undefined;
      },
    });
    globalThis.fetch = rpc.transport;
    const blocked = await resumeSupabaseFeedbackMigration(dir, job.migrationId);
    expect(blocked.phase).toBe('blocked');

    const jobFile = join(dir, 'feedback-supabase-migrations', `${job.migrationId}.json`);
    const saved = JSON.parse(await readFile(jobFile, 'utf8')) as SupabaseFeedbackMigration;
    await writeFile(jobFile, JSON.stringify({
      ...saved,
      phase: 'cancelling',
      pending: { operation: 'retire' },
      cancellation: {
        confirmed: true,
        actor: 'operator',
        reason: 'retry cancellation after source loss',
        evidence: 'test:cancelling-retire-missing-source',
        at: new Date().toISOString(),
      },
    }), { mode: 0o600 });
    await unlink(join(dir, 'botmux-feedback.sqlite'));

    await expect(resumeSupabaseFeedbackMigration(dir, job.migrationId))
      .rejects.toThrow('feedback_source_retired');
    const persisted = await getSupabaseFeedbackMigration(dir, job.migrationId);
    expect(persisted.phase).toBe('cancelling');
  });
});
