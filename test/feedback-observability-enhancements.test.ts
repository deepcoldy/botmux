import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabaseSync } from '../src/services/sqlite-compat.js';
import { feedbackRows, workingFeedbackSnapshot, createFeedbackSnapshot } from '../src/services/feedback-snapshot.js';
import { beginFeedbackMaintenance, freezeFeedbackSource } from '../src/services/feedback-maintenance.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { FeedbackExtensionStore } from '../src/services/feedback-extension-store.js';
import { reconcileFeedbackSurfaces } from '../src/services/feedback-extension-runtime.js';
import { readFeedbackExtensionConfig, saveFeedbackExtensionConfig } from '../src/services/feedback-extension-config.js';
import { hookAllowsChat, normalizeFeedbackHook } from '../src/services/feedback-hook-config.js';
import { HOOK_EVENT_MAX_BYTES, runFeedbackHook, type HookEvent } from '../src/services/feedback-hook-runner.js';
import { pendingFeedbackHookAuthorized } from '../src/services/feedback-extension-host.js';
import { feedbackSupabaseSchemaSql } from '../src/services/feedback-supabase-schema.js';
import { ensurePostgresFeedbackSchema } from '../src/services/feedback-postgres-schema.js';
import { openPostgresFeedbackStore } from '../src/services/feedback-postgres-store.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { defaultFeedbackTemplate } from '../src/services/feedback-template.js';
import { recordRelayedTurnDelivery } from '../src/core/relayed-turn-delivery.js';
import {
  drainPiTranscript,
  PI_TURN_BOUNDARY_TIMEOUT_MS,
  resetPiPendingTurnState,
} from '../src/services/pi-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { BridgeTurnQueue, makeFingerprint, normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import {
  projectLarkTurnInbound,
  recordSessionTurnInput,
  stageSessionTurnInbound,
  updateSessionTurnNativeAnchor,
} from '../src/services/session-turns.js';
import registerBotmuxTurnBoundaryExtension, {
  PI_TURN_BOUNDARY_CUSTOM_TYPE,
} from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { spawnSyncTsScript, tsEvalArgs } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import type { Session } from '../src/types.js';

const dirs: string[] = [];
afterEach(() => {
  resetPiPendingTurnState();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function createV8Fixture(dataDir: string): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dataDir, 'botmux-feedback.sqlite'));
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE interactions(interaction_id TEXT PRIMARY KEY, context_json TEXT, created_at TEXT NOT NULL);
    CREATE TABLE skill_runs(skill_run_id TEXT PRIMARY KEY, interaction_id TEXT NOT NULL REFERENCES interactions(interaction_id), skill_ref TEXT NOT NULL, context_json TEXT, created_at TEXT NOT NULL);
    CREATE TABLE responses(response_id TEXT PRIMARY KEY, interaction_id TEXT NOT NULL REFERENCES interactions(interaction_id), skill_run_id TEXT REFERENCES skill_runs(skill_run_id), content_hash TEXT NOT NULL, content_ref TEXT, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX responses_identity ON responses(interaction_id, content_hash);
    CREATE TABLE deliveries(
      delivery_id TEXT PRIMARY KEY, response_id TEXT NOT NULL REFERENCES responses(response_id),
      platform TEXT NOT NULL, platform_message_id TEXT NOT NULL, platform_app_id TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'L1' CHECK(level IN ('L0','L1','L2')),
      policy_snapshot_json TEXT, base_card_json TEXT, requester_subject_id TEXT, context_json TEXT, created_at TEXT NOT NULL,
      bot_app_id TEXT, session_id TEXT, turn_id TEXT, native_session_id TEXT, dispatch_attempt INTEGER,
      chat_id TEXT, topic_root_id TEXT, scope TEXT, workflow_id TEXT, task_id TEXT, parent_task_id TEXT,
      cli_id TEXT, cli_version TEXT, model TEXT, reasoning_effort TEXT, skill_name TEXT, skill_version TEXT,
      card_mode TEXT, status TEXT, duration_ms INTEGER, usage_json TEXT, completed_at TEXT,
      webhook_destinations_json TEXT, correlation_discriminator TEXT NOT NULL DEFAULT '',
      UNIQUE(platform,platform_app_id,platform_message_id)
    );
    CREATE UNIQUE INDEX deliveries_correlation_identity
      ON deliveries(bot_app_id, session_id, turn_id, IFNULL(native_session_id,''), IFNULL(dispatch_attempt,0), correlation_discriminator, response_id)
      WHERE bot_app_id IS NOT NULL AND session_id IS NOT NULL AND turn_id IS NOT NULL;
    CREATE TABLE feedback_revisions(
      feedback_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL REFERENCES deliveries(delivery_id),
      operator_subject_id TEXT NOT NULL, revision INTEGER NOT NULL, result TEXT NOT NULL, semantic TEXT,
      reason_key TEXT, comment_text TEXT, callback_key TEXT NOT NULL UNIQUE,
      supersedes_feedback_id TEXT REFERENCES feedback_revisions(feedback_id), created_at TEXT NOT NULL,
      UNIQUE(delivery_id,operator_subject_id,revision)
    );
    CREATE TABLE turn_terminals(
      bot_app_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      dispatch_attempt INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled','ambiguous')),
      completed_at TEXT NOT NULL, duration_ms INTEGER, usage_json TEXT,
      completed_at_estimated INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(bot_app_id,session_id,turn_id,dispatch_attempt)
    );
    CREATE TABLE turn_completion_events(
      event_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(delivery_id),
      event_type TEXT NOT NULL CHECK(event_type='turn.completed'), version INTEGER NOT NULL CHECK(version=1),
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE feedback_events(
      event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL CHECK(event_type IN ('turn.completed','feedback.revised')),
      version INTEGER NOT NULL CHECK(version=1), aggregate_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE feedback_outbox(
      outbox_id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES feedback_events(event_id),
      destination_id TEXT NOT NULL, destination_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','inflight','delivered','failed')),
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, claimed_at INTEGER, claim_token TEXT,
      last_http_status INTEGER, last_error TEXT, delivered_at TEXT, created_at TEXT NOT NULL,
      UNIQUE(event_id,destination_id)
    );
    INSERT INTO interactions VALUES('int_v8',NULL,'2026-10-01T00:00:00.000Z');
    INSERT INTO responses VALUES('resp_v8','int_v8',NULL,'sha256:legacy',NULL,'2026-10-01T00:00:00.000Z');
    INSERT INTO deliveries(delivery_id,response_id,platform,platform_message_id,platform_app_id,level,created_at,bot_app_id,session_id,turn_id,native_session_id,chat_id,topic_root_id,card_mode,status,correlation_discriminator)
      VALUES('del_v8','resp_v8','lark','om_v8','app_a','L1','2026-10-01T00:00:00.000Z','app_a','sid_v8','turn_v8','ns_v8','oc_1','om_root','feedback','delivered','');
    PRAGMA user_version=8;
  `);
  db.close();
}

describe('nativeTurnId persistence and cross-backend schema parity', () => {
  it('migrates v8 SQLite idempotently to v9, keeps legacy rows readable, and round-trips nativeTurnId', async () => {
    const dataDir = tempDir('feedback-v8-to-v9-');
    await createV8Fixture(dataDir);

    const stores = await Promise.all([SkillFeedbackStore.open(dataDir), SkillFeedbackStore.open(dataDir)]);
    const store = stores[0];
    stores[1].close();
    try {
      expect(store.schemaVersion()).toBe(10);
      const legacy = store.findDeliveryById('del_v8');
      expect(legacy).toMatchObject({ deliveryId: 'del_v8', nativeSessionId: 'ns_v8' });
      expect(legacy?.nativeTurnId).toBeUndefined();

      const recorded = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_1', turnId: 'turn_1',
        nativeSessionId: 'ns_1', nativeTurnId: 'nt_opening_entry_1',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_new',
        chatId: 'oc_1', topicRootId: 'om_root', dispatchAttempt: 1,
        content: 'answer text', cardMode: 'feedback', status: 'delivered',
        cliId: 'pi', model: 'model-a',
      });
      expect(recorded.nativeTurnId).toBe('nt_opening_entry_1');
      expect(store.findDeliveryById(recorded.deliveryId)?.nativeTurnId).toBe('nt_opening_entry_1');
      expect(store.findDeliveryByPlatformMessage('lark', 'app_a', 'om_new')?.nativeTurnId).toBe('nt_opening_entry_1');
      expect(store.listSubjectDeliveries('app_a', 'oc_1', 'om_root').find(d => d.deliveryId === recorded.deliveryId)?.nativeTurnId)
        .toBe('nt_opening_entry_1');

      const completed = store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_1', turnId: 'turn_1', dispatchAttempt: 1, status: 'completed',
      });
      expect(completed?.nativeTurnId).toBe('nt_opening_entry_1');
      expect(store.listTurnCompletionEvents()[0]?.payload.nativeTurnId).toBe('nt_opening_entry_1');
      expect(store.integrityCheck()).toEqual({ integrity: 'ok', foreignKeys: [] });
    } finally {
      store.close();
    }

    // Maintenance freeze + working snapshot must accept v9 SQLite and carry native_turn_id through migration rows.
    await beginFeedbackMaintenance(dataDir, 'mig-v9-check');
    await freezeFeedbackSource(dataDir, 'mig-v9-check');
    const snap = await createFeedbackSnapshot(dataDir, 'mig-v9-check');
    const working = await workingFeedbackSnapshot(snap.snapshotPath);
    try {
      const deliveryRows = feedbackRows(working, 'deliveries');
      expect(deliveryRows.find(r => r.delivery_id === 'del_v8')?.native_turn_id).toBeNull();
      expect(deliveryRows.find(r => r.platform_message_id === 'om_new')?.native_turn_id).toBe('nt_opening_entry_1');
    } finally {
      working.close();
    }
  });

  it('keeps delivery_id hashing and correlation uniqueness invariant to nativeTurnId', async () => {
    const dirA = tempDir('feedback-id-invariance-a-');
    const dirB = tempDir('feedback-id-invariance-b-');
    const storeA = await SkillFeedbackStore.open(dirA);
    const storeB = await SkillFeedbackStore.open(dirB);
    try {
      const base = {
        botAppId: 'app_a', sessionId: 'sid_1', turnId: 'turn_1', nativeSessionId: 'ns_1',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_1',
        dispatchAttempt: 0, content: 'same answer', cardMode: 'card' as const, status: 'delivered' as const,
      };
      const withoutNativeTurn = storeA.recordTurnDelivery(base);
      const withNativeTurn = storeB.recordTurnDelivery({ ...base, nativeTurnId: 'nt_1' });
      expect(withNativeTurn.deliveryId).toBe(withoutNativeTurn.deliveryId);
      // Changing only nativeTurnId with a different platform message must still hit correlation rebind.
      expect(() => storeB.recordTurnDelivery({ ...base, platformMessageId: 'om_2', nativeTurnId: 'nt_other' }))
        .toThrow('turn_delivery_correlation_rebind');
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('propagates cached nativeTurnId through recordRelayedTurnDelivery', async () => {
    const dataDir = tempDir('feedback-relayed-ntid-');
    const store = await SkillFeedbackStore.open(dataDir);
    try {
      const ds = {
        larkAppId: 'app_a',
        chatId: 'oc_1',
        session: { sessionId: 'sid_1', rootMessageId: 'om_root', status: 'active', cliId: 'codex', cliSessionId: 'ns_1' },
        managedTurnOrigin: { turnId: 'turn_1', dispatchAttempt: 2, capability: 'cap' },
        turnNativeTurnIds: new Map<string, string>([[`${'turn_1'}\0${2}`, 'codex-turn-42']]),
      } as any;
      const result = await recordRelayedTurnDelivery({
        ds, body: { messageId: 'om_relayed_1', content: 'relayed final answer' }, store,
      });
      expect(result).toMatchObject({ ok: true, duplicate: false });
      expect(store.findDeliveryByPlatformMessage('lark', 'app_a', 'om_relayed_1')?.nativeTurnId).toBe('codex-turn-42');

      // Attempt 2 must never inherit attempt 1's or an un-attempted bare turnId's nativeTurnId.
      const dsRetry = {
        larkAppId: 'app_a',
        chatId: 'oc_1',
        session: { sessionId: 'sid_1', rootMessageId: 'om_root', status: 'active', cliId: 'codex', cliSessionId: 'ns_1' },
        managedTurnOrigin: { turnId: 'turn_retry', dispatchAttempt: 2, capability: 'cap' },
        turnNativeTurnIds: new Map<string, string>([
          [`${'turn_retry'}\0${1}`, 'nt-attempt-1'],
          ['turn_retry', 'nt-bare'],
        ]),
      } as any;
      const retryResult = await recordRelayedTurnDelivery({
        ds: dsRetry, body: { messageId: 'om_relayed_2', content: 'retry answer' }, store,
      });
      expect(retryResult).toMatchObject({ ok: true, duplicate: false });
      expect(store.findDeliveryByPlatformMessage('lark', 'app_a', 'om_relayed_2')?.nativeTurnId).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('populates nativeTurnId from persisted session-turns anchor during direct host cmdSend delivery and leaves it undefined when absent', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
    const runDirectSend = (withAnchor: boolean) => {
      const root = tempDir('feedback-cmdsend-ntid-');
      const dataDir = join(root, 'data');
      const turnId = 'om_human_turn_1';
      const session = {
        sessionId: 'sid_direct', status: 'active', cliId: 'codex', cliSessionId: 'ns_direct_1',
        larkAppId: 'cli_test', chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread',
        chatType: 'group', workingDir: root, ownerOpenId: 'ou_owner',
      } as Session;
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: session.sessionId, turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: 'cli_test', larkAppSecret: 'test-secret', cliId: 'codex', replyCardMode: 'legacy',
        feedback: { enabled: true, audience: 'everyone' },
      }]));
      seedPersistedSessionRows(dataDir, 'cli_test', { [session.sessionId]: session });
      if (withAnchor) {
        stageSessionTurnInbound(dataDir, session.sessionId, turnId, projectLarkTurnInbound({
          messageId: turnId, rootId: 'om_root', senderId: 'ou_owner', senderType: 'user',
          createTime: '0', msgType: 'text', content: 'hello',
        }, []));
        recordSessionTurnInput({ dataDir, sessionId: session.sessionId, turnId, input: 'hello', cliId: 'codex' });
        updateSessionTurnNativeAnchor(dataDir, session.sessionId, turnId, 'ns_direct_1', 'native-turn-anchor-99');
      }
      const res = spawnSyncTsScript(fixture, ['send', 'direct final answer', '--response-kind', 'final', '--no-mention'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000,
        env: {
          PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: join(root, 'bots.json'), BOTMUX_SESSION_ID: session.sessionId,
          BOTMUX_TURN_ID: turnId, BOTMUX_LARK_APP_ID: 'cli_test',
        },
      });
      expect(res.status, String(res.stderr)).toBe(0);
      return dataDir;
    };

    const dirWithAnchor = runDirectSend(true);
    const storeWith = await SkillFeedbackStore.open(dirWithAnchor);
    try {
      const deliveries = storeWith.listSubjectDeliveries('cli_test', 'oc_test', 'om_root');
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.nativeTurnId).toBe('native-turn-anchor-99');
    } finally {
      storeWith.close();
    }

    const dirWithoutAnchor = runDirectSend(false);
    const storeWithout = await SkillFeedbackStore.open(dirWithoutAnchor);
    try {
      const deliveries = storeWithout.listSubjectDeliveries('cli_test', 'oc_test', 'om_root');
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.nativeTurnId).toBeUndefined();
    } finally {
      storeWithout.close();
    }
  });

  it('normalizes whitespace-only nativeTurnId to NULL across SQLite reads and events', async () => {
    const dataDir = tempDir('feedback-empty-ntid-');
    const store = await SkillFeedbackStore.open(dataDir);
    try {
      const delivery = store.recordTurnDelivery({
        botAppId: 'app_a', sessionId: 'sid_1', turnId: 'turn_empty',
        nativeTurnId: '   ',
        platform: 'lark', platformAppId: 'app_a', platformMessageId: 'om_empty',
        chatId: 'oc_1', topicRootId: 'om_root', content: 'answer', cardMode: 'feedback', status: 'delivered',
      });
      expect(delivery.nativeTurnId).toBeUndefined();
      expect(store.findDeliveryById(delivery.deliveryId)?.nativeTurnId).toBeUndefined();
      const completed = store.recordTurnTerminal({
        botAppId: 'app_a', sessionId: 'sid_1', turnId: 'turn_empty', status: 'completed',
      });
      expect(completed?.nativeTurnId).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('skips ALTER TABLE when PostgreSQL already has native_turn_id, migrates when absent, round-trips native_turn_id in PostgresFeedbackStore, and generates consistent Supabase DDL', async () => {
    const queriesMissing: string[] = [];
    const fakeClientMissing = {
      query: vi.fn(async (sql: string) => {
        queriesMissing.push(sql);
        if (sql.includes('FROM pg_namespace')) return { rowCount: 1, rows: [{}] };
        if (sql.includes('to_regclass')) return { rowCount: 1, rows: [{ name: 'feedback_test.feedback_storage_meta' }] };
        if (sql.includes('FROM feedback_storage_meta')) {
          return { rowCount: 1, rows: [{ version: 1, instance_id: 'inst-1', state: 'active', migration_id: null }] };
        }
        if (sql.includes('information_schema.columns')) return { rowCount: 0, rows: [] };
        return { rowCount: 0, rows: [] };
      }),
    } as any;
    await ensurePostgresFeedbackSchema(fakeClientMissing, 'feedback_test', 'inst-1');
    expect(queriesMissing.some(sql => /ALTER TABLE "feedback_test"\.deliveries ADD COLUMN IF NOT EXISTS native_turn_id TEXT/i.test(sql)))
      .toBe(true);

    // Already migrated: must NOT acquire ACCESS EXCLUSIVE lock via ALTER TABLE.
    const queriesPresent: string[] = [];
    const fakeClientPresent = {
      query: vi.fn(async (sql: string) => {
        queriesPresent.push(sql);
        if (sql.includes('FROM pg_namespace')) return { rowCount: 1, rows: [{}] };
        if (sql.includes('to_regclass')) return { rowCount: 1, rows: [{ name: 'feedback_test.feedback_storage_meta' }] };
        if (sql.includes('FROM feedback_storage_meta')) {
          return { rowCount: 1, rows: [{ version: 1, instance_id: 'inst-1', state: 'active', migration_id: null }] };
        }
        if (sql.includes('information_schema.columns')) return { rowCount: 1, rows: [{}] };
        return { rowCount: 0, rows: [] };
      }),
    } as any;
    await ensurePostgresFeedbackSchema(fakeClientPresent, 'feedback_test', 'inst-1');
    expect(queriesPresent.some(sql => /ALTER TABLE/i.test(sql))).toBe(false);

    // Behavioral round-trip through production openPostgresFeedbackStore (no test-only class export).
    const tables = {
      responses: new Map<string, Record<string, any>>(),
      deliveries: new Map<string, Record<string, any>>(),
      turn_terminals: new Map<string, Record<string, any>>(),
      turn_completion_events: new Map<string, Record<string, any>>(),
    };
    const mockClient = {
      release: vi.fn(),
      query: vi.fn(async (sql: string, params: any[] = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(norm) || /pg_advisory_xact_lock/i.test(norm)) {
          return { rowCount: 0, rows: [] };
        }
        if (/FROM\s+pg_namespace\b/i.test(norm)) return { rowCount: 1, rows: [{}] };
        if (/to_regclass/i.test(norm)) return { rowCount: 1, rows: [{ name: 'feedback_test.feedback_storage_meta' }] };
        if (/information_schema\.columns/i.test(norm)) return { rowCount: 1, rows: [{}] };
        if (/^SELECT\b.*\bFROM\s+feedback_storage_meta\b/i.test(norm)) {
          return { rowCount: 1, rows: [{ version: 1, instance_id: 'inst-1', state: 'active', migration_id: null }] };
        }
        const insertMatch = norm.match(/^INSERT INTO (\w+)\s*\(([^)]+)\)/i);
        if (insertMatch) {
          const [, table, colsRaw] = insertMatch;
          const cols = colsRaw.split(',').map(c => c.trim());
          const rec = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
          if (table === 'responses' && !tables.responses.has(rec.response_id)) tables.responses.set(rec.response_id, rec);
          if (table === 'deliveries' && !tables.deliveries.has(rec.delivery_id)) tables.deliveries.set(rec.delivery_id, rec);
          if (table === 'turn_terminals') {
            const key = `${rec.bot_app_id}|${rec.session_id}|${rec.turn_id}|${rec.dispatch_attempt}`;
            if (!tables.turn_terminals.has(key)) tables.turn_terminals.set(key, rec);
          }
          if (table === 'turn_completion_events' && !tables.turn_completion_events.has(rec.delivery_id)) {
            tables.turn_completion_events.set(rec.delivery_id, rec);
          }
          return { rowCount: 1, rows: [] };
        }
        if (/^SELECT\b.*\bFROM\s+responses\b.*\bWHERE\s+response_id\s*=/i.test(norm)) {
          const row = tables.responses.get(params[0]);
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
        }
        if (/^SELECT\b.*\bFROM\s+deliveries\s+d\s+JOIN\s+responses\s+r\b/i.test(norm)) {
          const d = tables.deliveries.get(params[0]);
          const r = d ? tables.responses.get(d.response_id) : undefined;
          const t = d ? tables.turn_terminals.get(`${d.bot_app_id}|${d.session_id}|${d.turn_id}|${d.dispatch_attempt ?? 0}`) : undefined;
          if (!d || !r || !t) return { rowCount: 0, rows: [] };
          return {
            rowCount: 1,
            rows: [{
              ...d, content_hash: r.content_hash, content_ref: r.content_ref,
              terminal_status: t.status, terminal_completed_at: t.completed_at,
              completed_at_estimated: t.completed_at_estimated,
              terminal_duration_ms: t.duration_ms, terminal_usage_json: t.usage_json,
              terminal_native_turn_id: t.native_turn_id ?? null,
            }],
          };
        }
        if (/^SELECT\b.*\bFROM\s+deliveries\b.*\bWHERE\s+delivery_id\s*=/i.test(norm)) {
          const row = tables.deliveries.get(params[0]);
          return { rowCount: row ? 1 : 0, rows: row ? [{ ...row }] : [] };
        }
        if (/^SELECT\s+delivery_id\s+FROM\s+deliveries\b/i.test(norm)) {
          const rows = [...tables.deliveries.values()]
            .filter(d => d.bot_app_id === params[0] && d.session_id === params[1] && d.turn_id === params[2] && (d.dispatch_attempt ?? 0) === params[3])
            .map(d => ({ delivery_id: d.delivery_id }));
          return { rowCount: rows.length, rows };
        }
        if (/^SELECT\b.*\bFROM\s+turn_completion_events\b/i.test(norm)) {
          const row = tables.turn_completion_events.get(params[0]);
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
        }
        if (/^SELECT\b.*\bFROM\s+turn_terminals\b/i.test(norm)) {
          const row = tables.turn_terminals.get(`${params[0]}|${params[1]}|${params[2]}|${params[3]}`);
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
        }
        if (/^UPDATE\s+deliveries\s+SET\s+status=/i.test(norm)) {
          const d = tables.deliveries.get(params[5]);
          if (d) {
            d.status = params[0];
            d.duration_ms = params[1] ?? d.duration_ms;
            d.usage_json = params[2] ?? d.usage_json;
            d.completed_at = params[3];
            if (!d.native_turn_id && params[4]) d.native_turn_id = params[4];
          }
          return { rowCount: d ? 1 : 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }),
    };
    const connectSpy = vi.spyOn(Pool.prototype, 'connect').mockImplementation((async () => mockClient) as any);
    const querySpy = vi.spyOn(Pool.prototype, 'query').mockImplementation((mockClient.query as any));
    const endSpy = vi.spyOn(Pool.prototype, 'end').mockImplementation((async () => {}) as any);
    try {
      const pgStore = await openPostgresFeedbackStore({
        kind: 'postgres', host: '127.0.0.1', port: 5432, database: 'feedback',
        user: 'botmux', schema: 'feedback_test', passwordRef: 'env:PG_PASS',
        tls: { mode: 'disable' }, connectTimeoutMs: 1000,
      }, 'secret', 'inst-1');
      try {
        const pgDelivery = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg',
          nativeSessionId: 'ns_pg', nativeTurnId: 'nt_pg_1',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_1',
          chatId: 'oc_pg', topicRootId: 'om_root_pg', dispatchAttempt: 1,
          content: 'pg answer', cardMode: 'feedback', status: 'delivered',
        });
        expect(pgDelivery.nativeTurnId).toBe('nt_pg_1');
        expect((await pgStore.findDeliveryById(pgDelivery.deliveryId))?.nativeTurnId).toBe('nt_pg_1');
        const pgCompleted = await pgStore.recordTurnTerminal({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg', dispatchAttempt: 1, status: 'completed',
        });
        expect(pgCompleted?.nativeTurnId).toBe('nt_pg_1');

        // Empty/whitespace nativeTurnId normalizes to null/undefined in Postgres too.
        const pgEmpty = await pgStore.recordTurnDelivery({
          botAppId: 'app_pg', sessionId: 'sid_pg', turnId: 'turn_pg_empty',
          nativeTurnId: '  ',
          platform: 'lark', platformAppId: 'app_pg', platformMessageId: 'om_pg_2',
          content: 'pg answer 2', cardMode: 'card', status: 'delivered',
        });
        expect(pgEmpty.nativeTurnId).toBeUndefined();
      } finally {
        await pgStore.close();
      }
    } finally {
      connectSpy.mockRestore();
      querySpy.mockRestore();
      endSpy.mockRestore();
    }

    const supabaseSql = feedbackSupabaseSchemaSql('feedback_test', '54b7e556-dd56-4018-99f9-a6c84f3d5c47');
    expect(supabaseSql).toMatch(/ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS native_turn_id TEXT;/i);
    const reconcileBlock = supabaseSql.slice(
      supabaseSql.indexOf('CREATE OR REPLACE FUNCTION feedback_reconcile'),
      supabaseSql.indexOf('CREATE OR REPLACE FUNCTION feedback_rpc'),
    );
    const recordDeliveryStart = supabaseSql.search(/WHEN\s+'createDelivery'\s*,\s*'recordTurnDelivery'/);
    const recordDeliveryBlock = supabaseSql.slice(
      recordDeliveryStart,
      supabaseSql.indexOf("WHEN 'recordTurnTerminal'", recordDeliveryStart),
    );
    expect(reconcileBlock).toContain("'native_turn_id'");
    expect(recordDeliveryBlock).toContain("'native_turn_id'");
    // Unique correlation index must stay untouched without native_turn_id.
    const indexLine = supabaseSql.split('\n').find(line => line.includes('CREATE UNIQUE INDEX IF NOT EXISTS deliveries_correlation_identity'));
    expect(indexLine).toBeDefined();
    expect(indexLine).not.toContain('native_turn_id');
  });
});

describe('CLI runtime nativeTurnId capture', () => {
  const piExtensionImpls = [
    ['typed twin (.ts)', async () => registerBotmuxTurnBoundaryExtension],
    ['runtime source (.mjs)', async (): Promise<typeof registerBotmuxTurnBoundaryExtension> =>
      (await import('../src/adapters/cli/pi-turn-boundary-extension.mjs' as string)).default],
  ] as const;

  for (const [label, load] of piExtensionImpls) {
    it(`Pi boundary extension (${label}) preserves opening user entry id across retries, steer, and followUp`, async () => {
      const register = await load();
      const entries: any[] = [
        { type: 'message', id: 'hist-user-0', message: { role: 'user', content: 'old before resume' } },
      ];
      const handlers: Record<string, (event?: any, ctx?: any) => any> = {};
      const appendEntry = vi.fn((customType: string, data: unknown) => {
        entries.push({ type: 'custom', id: `c-${entries.length}`, customType, data });
      });
      const ctx = {
        sessionManager: {
          getSessionId: () => '11111111-1111-4111-8111-111111111111',
          getBranch: () => entries,
          getEntries: () => entries,
        },
      };
      register({ on: (event: string, fn: any) => { handlers[event] = fn; }, appendEntry } as any);
      handlers.session_start({ reason: 'resume' }, ctx);
      // Declaration marker does not leak pre-resume history.
      expect(appendEntry).toHaveBeenLastCalledWith(PI_TURN_BOUNDARY_CUSTOM_TYPE, { lastStopReason: null });

      // Turn 1: opening user -> error retry -> mid-turn steer user -> followUp user -> settle
      entries.push({ type: 'message', id: 'u-turn-1', message: { role: 'user', content: 'first prompt' } });
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'error' }] }, ctx);
      handlers.input({ streamingBehavior: 'steer' });
      entries.push({ type: 'message', id: 'u-steer-1', message: { role: 'user', content: 'steered input' } });
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, ctx);
      handlers.input({ streamingBehavior: 'followUp' });
      entries.push({ type: 'message', id: 'u-followup-1', message: { role: 'user', content: 'queued follow up' } });
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, ctx);
      handlers.agent_settled({}, ctx);
      expect(appendEntry).toHaveBeenLastCalledWith(PI_TURN_BOUNDARY_CUSTOM_TYPE, {
        lastStopReason: 'stop',
        nativeTurnId: 'u-turn-1',
      });

      // Turn 2: latch in agent_end survives mid-turn branch compaction before agent_settled.
      entries.push({ type: 'message', id: 'u-turn-2', message: { role: 'user', content: 'second prompt' } });
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'error' }] }, ctx);
      // Simulate compaction removing earlier entries before retry + settle.
      entries.splice(0, entries.length, { type: 'message', id: 'u-after-compact', message: { role: 'user', content: 'after compact' } });
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, ctx);
      handlers.agent_settled({}, ctx);
      expect(appendEntry).toHaveBeenLastCalledWith(PI_TURN_BOUNDARY_CUSTOM_TYPE, {
        lastStopReason: 'stop',
        nativeTurnId: 'u-turn-2',
      });

      // Branch switch where previous baseline disappears without any boundary marker: must NOT leak historical entry 0.
      entries.splice(0, entries.length, { type: 'message', id: 'historical-u0', message: { role: 'user', content: 'old branch user' } });
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, ctx);
      handlers.agent_settled({}, ctx);
      expect(appendEntry).toHaveBeenLastCalledWith(PI_TURN_BOUNDARY_CUSTOM_TYPE, {
        lastStopReason: 'stop',
      });

      // Branch rewrite that deletes the current baseline marker while retaining an older declaration + historical U1 + current U2:
      // must NOT fall back to the older declaration and mis-pick historical U1.
      entries.splice(
        0,
        entries.length,
        { type: 'custom', id: 'decl-old', customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: null } },
        { type: 'message', id: 'u-hist-1', message: { role: 'user', content: 'old turn 1' } },
        { type: 'message', id: 'u-cur-2', message: { role: 'user', content: 'new turn 2' } },
      );
      handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, ctx);
      handlers.agent_settled({}, ctx);
      expect(appendEntry).toHaveBeenLastCalledWith(PI_TURN_BOUNDARY_CUSTOM_TYPE, {
        lastStopReason: 'stop',
      });
    });
  }

  it('Pi transcript clears openingUserEntryId on held-error timeout so the next turn gets U2 instead of inheriting U1', () => {
    const dir = tempDir('pi-timeout-clear-');
    const transcript = join(dir, '20261223_33333333-3333-4333-8333-333333333333.jsonl');
    const now = Date.now();
    const lines = [
      { type: 'custom', timestamp: now, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: null } },
      { type: 'message', id: 'u-timeout-1', timestamp: now + 10, message: { role: 'user', content: [{ type: 'text', text: 'first turn' }] } },
      { type: 'message', id: 'a-timeout-1', timestamp: now + 20, message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider died', content: [] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n';
    writeFileSync(transcript, lines);

    const first = drainPiTranscript(transcript, 0, now + 30);
    expect(first.events.some(e => e.kind === 'assistant_final')).toBe(false);

    // Timeout fires with no new bytes -> flushes held error for U1 AND clears openingUserEntryId.
    const timedOut = drainPiTranscript(transcript, first.newOffset, now + 30 + PI_TURN_BOUNDARY_TIMEOUT_MS + 1);
    expect(timedOut.events).toHaveLength(1);
    expect(timedOut.events[0]).toMatchObject({ kind: 'assistant_final', nativeTurnId: 'u-timeout-1' });

    // Next turn U2 arrives -> must carry U2 on both user and final, never inheriting U1.
    const nextLines = [
      { type: 'message', id: 'u-next-2', timestamp: now + 400_000, message: { role: 'user', content: [{ type: 'text', text: 'second turn' }] } },
      { type: 'message', id: 'a-next-2', timestamp: now + 400_010, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'second answer' }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n';
    writeFileSync(transcript, lines + nextLines);
    const second = drainPiTranscript(transcript, timedOut.newOffset, now + 400_020);
    expect(second.events.find(e => e.kind === 'user')?.nativeTurnId).toBe('u-next-2');
    expect(second.events.find(e => e.kind === 'assistant_final')?.nativeTurnId).toBe('u-next-2');
  });

  it('Pi late-attach success and failure stay undefined instead of guessing a batch marker id, and followUp errors keep their own id', () => {
    const dir = tempDir('pi-followup-late-');
    const transcript = join(dir, '20261223_22222222-2222-4222-8222-222222222222.jsonl');
    const now = Date.now();
    writeFileSync(transcript, [
      { type: 'custom', timestamp: now, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: null } },
      { type: 'message', id: 'u-turn-1', timestamp: now + 10, message: { role: 'user', content: [{ type: 'text', text: 'first prompt' }] } },
      { type: 'message', id: 'a-turn-1', timestamp: now + 20, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'first answer' }] } },
      { type: 'message', id: 'u-followup-2', timestamp: now + 30, message: { role: 'user', content: [{ type: 'text', text: 'follow up prompt' }] } },
      { type: 'message', id: 'a-followup-2', timestamp: now + 40, message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limit', content: [] } },
      { type: 'custom', timestamp: now + 50, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: 'error', nativeTurnId: 'u-turn-1' } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    const drained = drainPiTranscript(transcript, 0, now + 60);
    const finals = drained.events.filter(e => e.kind === 'assistant_final');
    expect(finals).toHaveLength(2);
    expect(finals[0]?.nativeTurnId).toBe('u-turn-1');
    expect(finals[1]?.nativeTurnId).toBe('u-followup-2');

    // Late-attach failure: worker attaches after opening user record and only sees error + batch marker { nativeTurnId: 'u-batch-1' }.
    const lateErrPath = join(dir, '20261223_44444444-4444-4444-8444-444444444444.jsonl');
    writeFileSync(lateErrPath, [
      { type: 'message', id: 'a-late-err', timestamp: now + 40, message: { role: 'assistant', stopReason: 'error', errorMessage: 'boom', content: [] } },
      { type: 'custom', timestamp: now + 50, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: 'error', nativeTurnId: 'u-batch-1' } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const lateErr = drainPiTranscript(lateErrPath, 0, now + 60);
    const lateErrFinal = lateErr.events.find(e => e.kind === 'assistant_final');
    expect(lateErrFinal).toBeDefined();
    expect(lateErrFinal?.nativeTurnId).toBeUndefined();

    // Late-attach success: worker attaches after opening user record and only sees assistant_final + batch marker { nativeTurnId: 'u-batch-1' }.
    const lateOkPath = join(dir, '20261223_55555555-5555-4555-8555-555555555555.jsonl');
    writeFileSync(lateOkPath, [
      { type: 'message', id: 'a-late-ok', timestamp: now + 40, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'late ok answer' }] } },
      { type: 'custom', timestamp: now + 50, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: 'stop', nativeTurnId: 'u-batch-1' } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const lateOk = drainPiTranscript(lateOkPath, 0, now + 60);
    const lateOkFinal = lateOk.events.find(e => e.kind === 'assistant_final');
    expect(lateOkFinal).toBeDefined();
    expect(lateOkFinal?.nativeTurnId).toBeUndefined();

    // CodexBridgeQueue must never speculatively stamp nativeTurnId from cli_settled onto an unobserved turn.
    const q = new CodexBridgeQueue(() => now + 60);
    q.mark('t-1', 'first', now);
    q.ingest([
      { uuid: 'e1', timestampMs: now + 10, kind: 'user', text: 'first', sourceSessionId: 's-1' },
      { uuid: 'e2', timestampMs: now + 20, kind: 'assistant_final', text: 'done 1', sourceSessionId: 's-1' },
      { uuid: 'e3', timestampMs: now + 30, kind: 'cli_settled', text: '', sourceSessionId: 's-1', nativeTurnId: 'u-batch-1' },
    ]);
    const emitted = q.drainEmittable();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.nativeTurnId).toBeUndefined();
  });

  it('Pi transcript keeps nativeTurnId undefined when the opening user lacks an id even if a mid-turn steer carries one', () => {
    const dir = tempDir('pi-missing-open-id-');
    const transcript = join(dir, '20261223_66666666-6666-4666-8666-666666666666.jsonl');
    const now = Date.now();
    writeFileSync(transcript, [
      { type: 'custom', timestamp: now, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: null } },
      // Turn 1: opening user entry has NO id; mid-turn steer HAS id -> must stay undefined!
      { type: 'message', timestamp: now + 10, message: { role: 'user', content: [{ type: 'text', text: 'turn 1 without id' }] } },
      { type: 'message', id: 'a1-tool', timestamp: now + 20, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: {} }] } },
      { type: 'message', id: 'u1-steer-with-id', timestamp: now + 30, message: { role: 'user', content: [{ type: 'text', text: 'steered input' }] } },
      { type: 'message', id: 'a1-final', timestamp: now + 40, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'turn 1 answer' }] } },
      // Turn 2: fresh opening user WITH id -> must capture turn 2's id cleanly.
      { type: 'message', id: 'u2-open', timestamp: now + 50, message: { role: 'user', content: [{ type: 'text', text: 'turn 2 with id' }] } },
      { type: 'message', id: 'a2-final', timestamp: now + 60, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'turn 2 answer' }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    const drained = drainPiTranscript(transcript, 0, now + 70);
    const users = drained.events.filter(e => e.kind === 'user');
    const finals = drained.events.filter(e => e.kind === 'assistant_final');
    expect(users).toHaveLength(3);
    expect(users[0]?.nativeTurnId).toBeUndefined();
    expect(users[1]?.nativeTurnId).toBeUndefined();
    expect(users[2]?.nativeTurnId).toBe('u2-open');
    expect(finals).toHaveLength(2);
    expect(finals[0]?.nativeTurnId).toBeUndefined();
    expect(finals[1]?.nativeTurnId).toBe('u2-open');
  });

  it('Pi transcript drain + CodexBridgeQueue preserves opening nativeTurnId through steer and late-attach settle', () => {
    const dir = tempDir('pi-native-turn-');
    const transcript = join(dir, '20261223_11111111-1111-4111-8111-111111111111.jsonl');
    const now = Date.now();
    writeFileSync(transcript, [
      { type: 'custom', timestamp: now, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: null } },
      { type: 'message', id: 'pi-u1', timestamp: now + 10, message: { role: 'user', content: [{ type: 'text', text: 'initial question' }] } },
      { type: 'message', id: 'pi-a1', timestamp: now + 20, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: {} }] } },
      { type: 'message', id: 'pi-u2', timestamp: now + 30, message: { role: 'user', content: [{ type: 'text', text: 'steered refinement' }] } },
      { type: 'message', id: 'pi-a2', timestamp: now + 40, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'merged final answer' }] } },
      { type: 'custom', timestamp: now + 50, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason: 'stop', nativeTurnId: 'pi-u1' } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    const drained = drainPiTranscript(transcript, 0, now + 60);
    const finalEvent = drained.events.find(e => e.kind === 'assistant_final');
    expect(finalEvent?.nativeTurnId).toBe('pi-u1');

    const queue = new CodexBridgeQueue(() => now + 60);
    queue.mark('turn-1', 'initial question', now);
    queue.mark('turn-2', 'steered refinement', now + 25);
    queue.ingest(drained.events);
    const ready = queue.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ turnId: 'turn-2', finalText: 'merged final answer', nativeTurnId: 'pi-u1' });
  });

  it('Claude BridgeTurnQueue captures opening user UUID as nativeTurnId without mutating local userUuid semantics', () => {
    const queue = new BridgeTurnQueue();
    const text = 'please explain this module';
    const markTimeMs = Date.now();
    const ts = new Date(markTimeMs + 100).toISOString();
    queue.mark('om_turn_1', makeFingerprint(text), markTimeMs, normaliseForFingerprint(text));
    queue.ingest([
      { type: 'user', uuid: 'claude-user-uuid-1', timestamp: ts, message: { role: 'user', content: text } },
      { type: 'assistant', uuid: 'claude-asst-uuid-1', parentUuid: 'claude-user-uuid-1', timestamp: ts,
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Here is the explanation.' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: 'claude-dur-uuid-1', timestamp: ts },
    ]);
    const ready = queue.drainEmittable({ terminalBoundary: true });
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ turnId: 'om_turn_1', nativeTurnId: 'claude-user-uuid-1' });
    expect(ready[0].userUuid).toBeUndefined();

    // Mid-turn attachment path also captures nativeTurnId on the started turn.
    const queueMid = new BridgeTurnQueue();
    queueMid.mark('om_turn_mid', makeFingerprint(text), markTimeMs, normaliseForFingerprint(text), { midTurn: true });
    queueMid.ingest([
      { type: 'user', uuid: 'claude-mid-uuid-1', timestamp: ts, message: { role: 'user', content: text } },
      { type: 'assistant', uuid: 'claude-mid-asst-1', parentUuid: 'claude-mid-uuid-1', timestamp: ts,
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Mid-turn reply.' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: 'claude-mid-dur-1', timestamp: ts },
    ]);
    const readyMid = queueMid.drainEmittable({ terminalBoundary: true });
    expect(readyMid).toHaveLength(1);
    expect(readyMid[0]).toMatchObject({ turnId: 'om_turn_mid', nativeTurnId: 'claude-mid-uuid-1' });
  });
});

describe('enriched feedback.revised hook payload and 64 KiB boundary', () => {
  it('populates full feedback details and delivery execution metadata while omitting absent optional fields', async () => {
    const dir = tempDir('feedback-hook-payload-');
    const source = await SkillFeedbackStore.open(dir);
    const extensions = await FeedbackExtensionStore.open(dir);
    try {
      const delivery = source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_1', turnId: 'turn_1',
        nativeSessionId: 'ns_1', nativeTurnId: 'nt_1',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_ans_1',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1',
        content: 'final answer', cardMode: 'feedback', status: 'delivered',
        cliId: 'pi', cliVersion: '0.90.0', model: 'model-x', reasoningEffort: 'high',
        skillName: 'code-review', skillVersion: '1.2.0',
        workflowId: 'wf_1', taskId: 'task_1', parentTaskId: 'parent_task_1',
        durationMs: 0,
      });
      source.recordTurnTerminal({
        botAppId: 'app_1', sessionId: 'sid_1', turnId: 'turn_1',
        status: 'completed', durationMs: 0, completedAt: '2026-12-23T10:00:00.000Z',
      });
      const first = source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_ans_1',
        operatorSubjectId: 'on_user_1', result: 'conclusive_usable', semantic: 'positive', callbackKey: 'cb_1',
      });
      const second = source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_ans_1',
        operatorSubjectId: 'on_user_1', result: 'incorrect', semantic: 'negative',
        reasonKey: 'incomplete_evidence', comment: 'Missing edge case check', callbackKey: 'cb_2',
      });

      const hook = normalizeFeedbackHook({
        id: 'obs-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
        command: ['/bin/true'], cwd: '/tmp',
        allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
        timeoutMs: 1000, concurrency: 1, envRefs: {}, enabled: true,
      });
      await reconcileFeedbackSurfaces({
        appId: 'app_1', sourceKey: 'src', source, extensions, now: Date.now,
        send: async () => { throw new Error('unexpected send'); },
        answerUrl: () => 'https://example.com', removeInline: async () => {},
        config: {
          version: 1, hostId: 'host-1', templates: [], actions: [], presentations: {},
          hooks: [hook],
          subscriptions: [{ id: 'sub-all', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
        },
      });
      const hookJobs = extensions.jobsForApp('app_1').filter(j => j.kind === 'hook');
      expect(hookJobs).toHaveLength(2);
      const rev1 = hookJobs.find(j => (j.payload.event as any).feedback.feedbackId === first.feedback.feedbackId)!.payload.event as HookEvent;
      const rev2 = hookJobs.find(j => (j.payload.event as any).feedback.feedbackId === second.feedback.feedbackId)!.payload.event as HookEvent;

      expect(rev1.feedback).toEqual({
        feedbackId: first.feedback.feedbackId, revision: 1, buttonKey: 'conclusive_usable', semantic: 'positive',
      });
      expect(rev2.feedback).toEqual({
        feedbackId: second.feedback.feedbackId, revision: 2, buttonKey: 'incorrect', semantic: 'negative',
        supersedesFeedbackId: first.feedback.feedbackId, reasonKey: 'incomplete_evidence', comment: 'Missing edge case check',
      });
      expect(rev2.execution).toEqual({
        sessionId: 'sid_1', turnId: 'turn_1', nativeSessionId: 'ns_1', nativeTurnId: 'nt_1',
        topicRootId: 'om_root_1', cliId: 'pi', cliVersion: '0.90.0', model: 'model-x', reasoningEffort: 'high',
        skillName: 'code-review', skillVersion: '1.2.0', workflowId: 'wf_1', taskId: 'task_1', parentTaskId: 'parent_task_1',
        status: 'completed', durationMs: 0, completedAt: '2026-12-23T10:00:00.000Z',
      });
      expect(delivery.deliveryId).toBe((rev2.answer as any).deliveryId);
    } finally {
      extensions.close();
      source.close();
    }
  });

  it('bounds oversized multi-byte comments to fit the 64 KiB runner cap without corrupting UTF-16 surrogates', async () => {
    const dir = tempDir('feedback-hook-64k-');
    const source = await SkillFeedbackStore.open(dir);
    const extensions = await FeedbackExtensionStore.open(dir);
    try {
      source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_1', turnId: 'turn_1',
        nativeSessionId: 'ns_1', nativeTurnId: 'nt_1',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_big',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1',
        content: 'answer', cardMode: 'feedback', status: 'delivered',
      });
      const hugeComment = '反馈说明🚀"quote"\n'.repeat(6000);
      expect(Buffer.byteLength(hugeComment)).toBeGreaterThan(HOOK_EVENT_MAX_BYTES);
      source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_big',
        operatorSubjectId: 'on_user_1', result: 'incorrect', semantic: 'negative',
        reasonKey: 'wrong', comment: hugeComment, callbackKey: 'cb_big',
      });
      const runner = tsEvalArgs(`let raw='';for await (const c of process.stdin) raw+=c;
        const ev=JSON.parse(raw);process.stdout.write(JSON.stringify({schemaVersion:1,executionId:ev.executionId,
        outcome:'succeeded',publicMessage:'ok',receiptRefs:['event:accepted']}));`);
      const hook = normalizeFeedbackHook({
        id: 'obs-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
        command: [runner.command, ...runner.args], cwd: process.cwd(),
        allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
        timeoutMs: 3000, concurrency: 1, envRefs: {}, enabled: true,
      });
      await reconcileFeedbackSurfaces({
        appId: 'app_1', sourceKey: 'src', source, extensions, now: Date.now,
        send: async () => { throw new Error('unexpected send'); },
        answerUrl: () => 'https://example.com', removeInline: async () => {},
        config: {
          version: 1, hostId: 'host-1', templates: [], actions: [], presentations: {},
          hooks: [hook],
          subscriptions: [{ id: 'sub-all', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
        },
      });
      const event = extensions.jobsForApp('app_1')[0]!.payload.event as HookEvent;
      const serialized = JSON.stringify(event);
      expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(HOOK_EVENT_MAX_BYTES);
      expect(event.feedback?.commentTruncated).toBe(true);
      expect(typeof event.feedback?.comment).toBe('string');
      // Must not leave a trailing unpaired high surrogate.
      const comment = event.feedback!.comment!;
      const lastCode = comment.charCodeAt(comment.length - 1);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
      // Must pass runFeedbackHook cleanly.
      const outcome = await runFeedbackHook({ hook, event, hostId: 'host-1', env: {} });
      expect(outcome.outcome).toBe('succeeded');
    } finally {
      extensions.close();
      source.close();
    }
  });

  it('does not set commentTruncated when dropping oversized context lets the full comment fit, and still bounds oversized execution metadata within 64 KiB', async () => {
    const dir = tempDir('feedback-hook-ctx-exec-64k-');
    const source = await SkillFeedbackStore.open(dir);
    const extensions = await FeedbackExtensionStore.open(dir);
    try {
      const runner = tsEvalArgs(`let raw='';for await (const c of process.stdin) raw+=c;
        const ev=JSON.parse(raw);process.stdout.write(JSON.stringify({schemaVersion:1,executionId:ev.executionId,
        outcome:'succeeded',publicMessage:'ok',receiptRefs:['event:ok']}));`);
      const hook = normalizeFeedbackHook({
        id: 'obs-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
        command: [runner.command, ...runner.args], cwd: process.cwd(),
        allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
        timeoutMs: 3000, concurrency: 1, envRefs: {}, enabled: true,
      });

      // Case 1: short comment + huge context -> context dropped to null, full comment preserved, commentTruncated NOT set.
      source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_ctx', turnId: 'turn_ctx',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_ctx',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1', content: 'ans',
        cardMode: 'feedback', status: 'delivered',
        context: { feedbackSubjectBinding: { version: 1, subjectId: 'om_root_1', context: { blob: 'x'.repeat(70_000) } } },
      });
      source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_ctx',
        operatorSubjectId: 'on_1', result: 'incorrect', semantic: 'negative', comment: 'short exact comment', callbackKey: 'cb_ctx',
      });

      // Case 2: oversized execution metadata (> 64 KiB) -> still bounded <= 64 KiB and accepted by runner.
      source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_exec', turnId: 'turn_exec',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_exec',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1', content: 'ans',
        cardMode: 'feedback', status: 'delivered',
        skillName: 's'.repeat(70_000),
      });
      source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_exec',
        operatorSubjectId: 'on_1', result: 'incorrect', semantic: 'negative', comment: 'brief', callbackKey: 'cb_exec',
      });

      await reconcileFeedbackSurfaces({
        appId: 'app_1', sourceKey: 'src', source, extensions, now: Date.now,
        send: async () => { throw new Error('unexpected send'); },
        answerUrl: () => 'https://example.com', removeInline: async () => {},
        config: {
          version: 1, hostId: 'host-1', templates: [], actions: [], presentations: {},
          hooks: [hook],
          subscriptions: [{ id: 'sub-all', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
        },
      });
      const jobs = extensions.jobsForApp('app_1');
      expect(jobs).toHaveLength(2);
      const evCtx = jobs.find(j => (j.payload.event as any).answer.messageIds[0] === 'om_ctx')!.payload.event as HookEvent;
      expect(Buffer.byteLength(JSON.stringify(evCtx))).toBeLessThanOrEqual(HOOK_EVENT_MAX_BYTES);
      expect(evCtx.context).toBeNull();
      expect(evCtx.feedback?.comment).toBe('short exact comment');
      expect(evCtx.feedback?.commentTruncated).toBeUndefined();

      const evExec = jobs.find(j => (j.payload.event as any).answer.messageIds[0] === 'om_exec')!.payload.event as HookEvent;
      expect(Buffer.byteLength(JSON.stringify(evExec))).toBeLessThanOrEqual(HOOK_EVENT_MAX_BYTES);
      expect((await runFeedbackHook({ hook, event: evExec, hostId: 'host-1', env: {} })).outcome).toBe('succeeded');
    } finally {
      extensions.close();
      source.close();
    }
  });

  it('preserves backward compatibility for >128-char policy keys and rejects/audits irreducible >64 KiB hook events without mutating buttonKey', async () => {
    // Legacy configs and persisted SQLite policy snapshots with >128-char keys must stay readable.
    const longKey = 'k'.repeat(129);
    const longPolicy = normalizeFeedbackPolicy({
      enabled: true,
      buttons: [
        { key: longKey, label: 'Legacy Positive', semantic: 'positive' },
        { key: 'mid', label: 'Progress', semantic: 'progress' },
        { key: 'bad', label: 'Bad', semantic: 'negative' },
      ],
      negativeFollowup: { reasons: [{ key: `r_${longKey}`, label: 'Legacy Reason' }] },
    });
    expect(longPolicy.buttons[0]?.key).toBe(longKey);
    expect(longPolicy.negativeFollowup.reasons[0]?.key).toBe(`r_${longKey}`);

    const dir = tempDir('feedback-hook-irreducible-64k-');
    const source = await SkillFeedbackStore.open(dir);
    const extensions = await FeedbackExtensionStore.open(dir);
    try {
      // Persisted SQLite snapshot with >128-char key reads back via findDeliveryById without throwing.
      const legacyDelivery = source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_legacy_key', turnId: 'turn_legacy_key',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_legacy_key',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1', content: 'ans',
        cardMode: 'feedback', status: 'delivered', policy: longPolicy,
      });
      expect(source.findDeliveryById(legacyDelivery.deliveryId)?.policy?.buttons[0]?.key).toBe(longKey);

      const runner = tsEvalArgs(`let raw='';for await (const c of process.stdin) raw+=c;
        const ev=JSON.parse(raw);process.stdout.write(JSON.stringify({schemaVersion:1,executionId:ev.executionId,
        outcome:'succeeded',publicMessage:'ok',receiptRefs:['event:ok']}));`);
      const hook = normalizeFeedbackHook({
        id: 'obs-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
        command: [runner.command, ...runner.args], cwd: process.cwd(),
        allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
        timeoutMs: 3000, concurrency: 1, envRefs: {}, enabled: true,
      });

      // Case 1: 70 KiB buttonKey -> irreducible; must NOT truncate buttonKey or enqueue, MUST audit feedback_hook_event_too_large.
      const hugeButtonKey = 'btn_' + 'a'.repeat(70_000);
      source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_big_btn', turnId: 'turn_big_btn',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_big_btn',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1', content: 'ans',
        cardMode: 'feedback', status: 'delivered',
      });
      source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_big_btn',
        operatorSubjectId: 'on_1', result: hugeButtonKey, semantic: 'negative', callbackKey: 'cb_big_btn',
      });

      // Case 2: 70 KiB operatorSubjectId -> irreducible; must NOT enqueue, MUST audit feedback_hook_event_too_large.
      source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_big_actor', turnId: 'turn_big_actor',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_big_actor',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1', content: 'ans',
        cardMode: 'feedback', status: 'delivered',
      });
      source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_big_actor',
        operatorSubjectId: 'on_' + 'b'.repeat(70_000), result: 'incorrect', semantic: 'negative', callbackKey: 'cb_big_actor',
      });

      // Case 3: normal event after the two oversized ones -> still enqueues and executes cleanly.
      source.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_normal', turnId: 'turn_normal',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_normal',
        chatId: 'oc_chat_1', topicRootId: 'om_root_1', content: 'ans',
        cardMode: 'feedback', status: 'delivered',
      });
      source.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_normal',
        operatorSubjectId: 'on_1', result: 'incorrect', semantic: 'negative', callbackKey: 'cb_normal',
      });

      await reconcileFeedbackSurfaces({
        appId: 'app_1', sourceKey: 'src', source, extensions, now: Date.now,
        send: async () => { throw new Error('unexpected send'); },
        answerUrl: () => 'https://example.com', removeInline: async () => {},
        config: {
          version: 1, hostId: 'host-1', templates: [], actions: [], presentations: {},
          hooks: [hook],
          subscriptions: [{ id: 'sub-all', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
        },
      });

      const jobs = extensions.jobsForApp('app_1');
      expect(jobs).toHaveLength(1);
      expect((jobs[0]!.payload.event as any).answer.messageIds).toEqual(['om_normal']);
      expect((await runFeedbackHook({ hook, event: jobs[0]!.payload.event as HookEvent, hostId: 'host-1', env: {} })).outcome)
        .toBe('succeeded');

      // Narrowing subscription to a truncated prefix must never authorize the original 70 KiB buttonKey event.
      expect(pendingFeedbackHookAuthorized({
        version: 1, hostId: 'host-1', templates: [], actions: [], presentations: {},
        hooks: [hook],
        subscriptions: [{ id: 'sub-prefix', appId: 'app_1', chatId: 'oc_chat_1', buttonKey: hugeButtonKey.slice(0, 64), hookId: 'obs-hook' }],
      }, 'obs-hook', {
        type: 'feedback.revised', bot: { appId: 'app_1' }, scope: { chatId: 'oc_chat_1' },
        feedback: { buttonKey: hugeButtonKey }, action: null,
      })).toBe(false);

      // Verify both oversized events were audited with feedback_hook_event_too_large.
      const extDb = await openDatabaseSync(join(dir, 'feedback-extensions.sqlite'), { readOnly: true });
      try {
        const audits = extDb.prepare("SELECT outcome FROM reconciliations WHERE outcome='feedback_hook_event_too_large'").all() as Array<{ outcome: string }>;
        expect(audits).toHaveLength(2);
      } finally {
        extDb.close();
      }
    } finally {
      extensions.close();
      source.close();
    }
  });
});

describe('wildcard subscriptions, event-only hooks, fail-closed auth, and dedup stability', () => {
  it('validates allowedChatIds wildcards and empty allowedActionIds strictly without permitting partial globs', () => {
    const base = {
      id: 'obs-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
      command: ['/bin/true'], cwd: '/tmp',
      allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
      timeoutMs: 1000, concurrency: 1, envRefs: {}, enabled: true,
    };
    const normalized = normalizeFeedbackHook(base);
    expect(normalized.allowedChatIds).toEqual(['*']);
    expect(normalized.allowedActionIds).toEqual([]);
    expect(hookAllowsChat(normalized, 'oc_any_chat')).toBe(true);
    expect(hookAllowsChat(normalized, '')).toBe(false);
    expect(hookAllowsChat(normalized, '*')).toBe(false);

    expect(normalizeFeedbackHook({ ...base, allowedChatIds: ['*', 'oc_1'] }).allowedChatIds).toEqual(['*', 'oc_1']);

    for (const invalid of [
      { allowedChatIds: ['oc_*'] },
      { allowedChatIds: ['*chat'] },
      { allowedChatIds: ['**'] },
      { allowedChatIds: [' * '] },
      { allowedChatIds: ['*', '*'] },
      { allowedChatIds: [] },
      { allowedBotAppIds: ['*'] },
      { allowedActionIds: ['*'] },
      { allowedActionIds: 'none' },
      { allowedActionIds: ['act', 'act'] },
    ]) {
      expect(() => normalizeFeedbackHook({ ...base, ...invalid }), JSON.stringify(invalid)).toThrow(/feedbackHook/);
    }
  });

  it('enforces fail-closed config validation for wildcard subscriptions and keeps card actions strictly gated', async () => {
    const dir = tempDir('feedback-wildcard-config-');
    const initial = await readFeedbackExtensionConfig(dir);
    const eventOnlyHook = {
      id: 'event-hook', version: 1, protocolVersion: 1, hostId: initial.hostId,
      command: ['/bin/true'], cwd: '/tmp',
      allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
      timeoutMs: 1000, concurrency: 1, envRefs: {}, enabled: true,
    };
    const scopedHook = {
      id: 'scoped-hook', version: 1, protocolVersion: 1, hostId: initial.hostId,
      command: ['/bin/true'], cwd: '/tmp',
      allowedBotAppIds: ['app_1'], allowedChatIds: ['oc_only'], allowedActionIds: ['escalate'],
      timeoutMs: 1000, concurrency: 1, envRefs: {}, enabled: true,
    };

    // Valid event-only wildcard subscription.
    const saved = await saveFeedbackExtensionConfig(dir, initial.version, {
      ...initial,
      hooks: [eventOnlyHook, scopedHook],
      subscriptions: [
        { id: 'sub-wild', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'event-hook' },
        { id: 'sub-scoped-btn-wild', appId: 'app_1', chatId: 'oc_only', buttonKey: '*', hookId: 'scoped-hook' },
      ],
    }, 'admin');
    expect(saved.subscriptions).toHaveLength(2);

    // Reject wildcard chatId subscription when hook lacks '*' in allowedChatIds.
    await expect(saveFeedbackExtensionConfig(dir, saved.version, {
      ...saved,
      subscriptions: [{ id: 'bad-wild', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'scoped-hook' }],
    }, 'admin')).rejects.toThrow('feedback_subscription_invalid');

    // Reject partial globs in subscription chatId or buttonKey.
    for (const sub of [
      { id: 'bad-chat-glob', appId: 'app_1', chatId: 'oc_*', buttonKey: '*', hookId: 'event-hook' },
      { id: 'bad-btn-glob', appId: 'app_1', chatId: '*', buttonKey: 'inc*', hookId: 'event-hook' },
      { id: 'bad-app-wild', appId: '*', chatId: '*', buttonKey: '*', hookId: 'event-hook' },
    ]) {
      await expect(saveFeedbackExtensionConfig(dir, saved.version, {
        ...saved, subscriptions: [sub],
      }, 'admin')).rejects.toThrow('feedback_subscription_invalid');
    }

    // Reject binding a card action to an event-only hook (allowedActionIds: []).
    await expect(saveFeedbackExtensionConfig(dir, saved.version, {
      ...saved,
      actions: [{ id: 'escalate', label: 'Escalate', hookId: 'event-hook' }],
    }, 'admin')).rejects.toThrow('feedback_action_hook_invalid');

    // Reject binding scoped-hook action into an unauthorized chat rule.
    await expect(saveFeedbackExtensionConfig(dir, saved.version, {
      ...saved,
      templates: [defaultFeedbackTemplate()],
      actions: [{ id: 'escalate', label: 'Escalate', hookId: 'scoped-hook' }],
      presentations: {
        app_1: {
          default: { enabled: false },
          rules: [{ id: 'r1', match: { chatId: 'oc_other' }, enabled: true, actionIds: ['escalate'] }],
        },
      },
    }, 'admin')).rejects.toThrow('feedback_action_not_authorized');
  });

  it('deduplicates coexisting wildcard and specific subscriptions for the same hook with stable executionId and keeps auth consistent across enqueue/claim/runner', async () => {
    const dirA = tempDir('feedback-dedup-both-');
    const dirB = tempDir('feedback-dedup-specific-only-');
    const sourceA = await SkillFeedbackStore.open(dirA);
    const extensionsA = await FeedbackExtensionStore.open(dirA);
    try {
      const runner = tsEvalArgs(`let raw='';for await (const c of process.stdin) raw+=c;
        const ev=JSON.parse(raw);process.stdout.write(JSON.stringify({schemaVersion:1,executionId:ev.executionId,
        outcome:'succeeded',publicMessage:'ok',receiptRefs:['obs:1']}));`);
      const hookA = normalizeFeedbackHook({
        id: 'obs-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
        command: [runner.command, ...runner.args], cwd: process.cwd(),
        allowedBotAppIds: ['app_1'], allowedChatIds: ['*'], allowedActionIds: [],
        timeoutMs: 3000, concurrency: 1, envRefs: {}, enabled: true,
      });
      const hookB = normalizeFeedbackHook({
        id: 'second-hook', version: 1, protocolVersion: 1, hostId: 'host-1',
        command: [runner.command, ...runner.args], cwd: process.cwd(),
        allowedBotAppIds: ['app_1'], allowedChatIds: ['oc_1'], allowedActionIds: [],
        timeoutMs: 3000, concurrency: 1, envRefs: {}, enabled: true,
      });

      const policy = normalizeFeedbackPolicy({ enabled: true });
      sourceA.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_1', turnId: 'turn_1',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_1',
        chatId: 'oc_1', topicRootId: 'om_root', content: 'answer',
        cardMode: 'feedback', status: 'delivered', policy,
      });
      // Delivery without chatId must never match wildcard '*'.
      sourceA.recordTurnDelivery({
        botAppId: 'app_1', sessionId: 'sid_2', turnId: 'turn_2',
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_no_chat',
        content: 'answer without chat', cardMode: 'feedback', status: 'delivered', policy,
      });
      sourceA.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_1',
        operatorSubjectId: 'on_1', result: 'incorrect', semantic: 'negative', callbackKey: 'cb_1',
      });
      sourceA.recordFeedback({
        platform: 'lark', platformAppId: 'app_1', platformMessageId: 'om_no_chat',
        operatorSubjectId: 'on_1', result: 'incorrect', semantic: 'negative', callbackKey: 'cb_no_chat',
      });

      const configBoth = {
        version: 1, hostId: 'host-1', templates: [], actions: [], presentations: {},
        hooks: [hookA, hookB],
        subscriptions: [
          { id: 'sub-wild', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' },
          { id: 'sub-specific', appId: 'app_1', chatId: 'oc_1', buttonKey: 'incorrect', hookId: 'obs-hook' },
          { id: 'sub-other-hook', appId: 'app_1', chatId: 'oc_1', buttonKey: '*', hookId: 'second-hook' },
        ],
      };
      await reconcileFeedbackSurfaces({
        appId: 'app_1', sourceKey: 'src', source: sourceA, extensions: extensionsA, now: Date.now,
        send: async () => { throw new Error('unexpected send'); },
        answerUrl: () => 'https://example.com', removeInline: async () => {},
        config: configBoth,
      });

      const jobsA = extensionsA.jobsForApp('app_1').filter(j => j.kind === 'hook');
      // One job for obs-hook (deduplicated across sub-wild + sub-specific), one for second-hook; zero for om_no_chat.
      expect(jobsA.map(j => j.payload.hookId).sort()).toEqual(['obs-hook', 'second-hook']);
      const obsJob = jobsA.find(j => j.payload.hookId === 'obs-hook')!;
      const obsEvent = obsJob.payload.event as HookEvent;

      // Re-reconcile the SAME feedback event in a separate extension store with ONLY sub-specific -> identical executionId!
      const extensionsA2 = await FeedbackExtensionStore.open(dirB);
      try {
        await reconcileFeedbackSurfaces({
          appId: 'app_1', sourceKey: 'src', source: sourceA, extensions: extensionsA2, now: Date.now,
          send: async () => { throw new Error('unexpected send'); },
          answerUrl: () => 'https://example.com', removeInline: async () => {},
          config: {
            ...configBoth,
            subscriptions: [{ id: 'sub-specific-renamed', appId: 'app_1', chatId: 'oc_1', buttonKey: 'incorrect', hookId: 'obs-hook' }],
          },
        });
        const jobSpecificOnly = extensionsA2.jobsForApp('app_1').find(j => j.payload.hookId === 'obs-hook')!;
        expect(jobSpecificOnly.id).toBe(obsJob.id);
        expect((jobSpecificOnly.payload.event as HookEvent).executionId).toBe(obsEvent.executionId);
      } finally {
        extensionsA2.close();
      }

      // Claim-time authorization: agrees with enqueue-time and fails closed when scope narrows.
      expect(pendingFeedbackHookAuthorized(configBoth, 'obs-hook', obsEvent as any)).toBe(true);
      const narrowedConfig = {
        ...configBoth,
        hooks: [{ ...hookA, allowedChatIds: ['oc_other'] }, hookB],
      };
      expect(pendingFeedbackHookAuthorized(narrowedConfig, 'obs-hook', obsEvent as any)).toBe(false);
      // Literal '*' in runtime event scope or buttonKey must always fail closed.
      expect(pendingFeedbackHookAuthorized(configBoth, 'obs-hook', {
        ...obsEvent, scope: { chatId: '*' },
      } as any)).toBe(false);
      expect(pendingFeedbackHookAuthorized(configBoth, 'obs-hook', {
        ...obsEvent, feedback: { ...obsEvent.feedback, buttonKey: '*' },
      } as any)).toBe(false);
      // Wildcard subscription MUST fail closed when hook definition is absent from config.hooks.
      expect(pendingFeedbackHookAuthorized({
        ...configBoth,
        hooks: [],
        subscriptions: [{ id: 'sub-wild', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
      }, 'obs-hook', obsEvent as any)).toBe(false);

      // Reconcile with an unnormalized hook missing allowedChatIds must fail closed for chatId: '*'.
      const dirUnnorm = tempDir('feedback-unnorm-wild-');
      const extensionsUnnorm = await FeedbackExtensionStore.open(dirUnnorm);
      try {
        await reconcileFeedbackSurfaces({
          appId: 'app_1', sourceKey: 'src', source: sourceA, extensions: extensionsUnnorm, now: Date.now,
          send: async () => { throw new Error('unexpected send'); },
          answerUrl: () => 'https://example.com', removeInline: async () => {},
          config: {
            ...configBoth,
            hooks: [{ id: 'obs-hook', version: 1, enabled: true } as any],
            subscriptions: [{ id: 'sub-wild', appId: 'app_1', chatId: '*', buttonKey: '*', hookId: 'obs-hook' }],
          },
        });
        expect(extensionsUnnorm.jobsForApp('app_1')).toHaveLength(0);
      } finally {
        extensionsUnnorm.close();
      }

      // Runner-time authorization: event-only hook accepts feedback.revised, blocks action.requested (with or without action).
      expect((await runFeedbackHook({ hook: hookA, event: obsEvent, hostId: 'host-1', env: {} })).outcome).toBe('succeeded');
      expect((await runFeedbackHook({
        hook: hookA,
        event: { ...obsEvent, type: 'action.requested', action: { id: 'help' } },
        hostId: 'host-1', env: {},
      })).outcome).toBe('blocked');
      expect((await runFeedbackHook({
        hook: hookA,
        event: { ...obsEvent, type: 'action.requested', action: null },
        hostId: 'host-1', env: {},
      })).outcome).toBe('blocked');
      expect((await runFeedbackHook({
        hook: hookA,
        event: { ...obsEvent, scope: { chatId: '*' } },
        hostId: 'host-1', env: {},
      })).outcome).toBe('blocked');
      // Direct runner fail-closed checks on feedback.revised shape (even when hook allows actions).
      const hookWithAction = normalizeFeedbackHook({
        ...hookA, id: 'act-hook', allowedActionIds: ['escalate'],
      });
      expect((await runFeedbackHook({
        hook: hookWithAction,
        event: { ...obsEvent, type: 'feedback.revised', action: { id: 'escalate' } },
        hostId: 'host-1', env: {},
      })).outcome).toBe('blocked');
      expect((await runFeedbackHook({
        hook: hookA,
        event: { ...obsEvent, type: 'feedback.revised', feedback: { ...obsEvent.feedback, buttonKey: '*' } },
        hostId: 'host-1', env: {},
      })).outcome).toBe('blocked');
      expect((await runFeedbackHook({
        hook: hookA,
        event: { ...obsEvent, type: 'feedback.revised', feedback: null },
        hostId: 'host-1', env: {},
      })).outcome).toBe('blocked');
    } finally {
      extensionsA.close();
      sourceA.close();
    }
  });
});
