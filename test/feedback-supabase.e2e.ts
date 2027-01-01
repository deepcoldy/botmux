import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { feedbackSupabaseSchemaSql } from '../src/services/feedback-supabase-schema.js';
import { ensurePostgresFeedbackSchema } from '../src/services/feedback-postgres-schema.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { FEEDBACK_TABLES } from '../src/services/feedback-tables.js';
import { FEEDBACK_FOOTER_PLACEMENT_CAPABILITY, FEEDBACK_STORAGE_CAPABILITIES } from '../src/services/feedback-storage-types.js';
import { openSupabaseFeedbackStorage } from '../src/services/feedback-supabase-store.js';
import { gateFeedbackFooterPlacement } from '../src/services/feedback-footer-placement.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { containsFeedbackElement } from '../src/im/lark/skill-feedback-card.js';

const binaries = process.env.BOTMUX_TEST_POSTGRES_BIN ?? '/usr/lib/postgresql/15/bin';
const connectionString = process.env.BOTMUX_TEST_POSTGRES_URL;
const available = !!connectionString || (existsSync(join(binaries, 'initdb')) && existsSync(join(binaries, 'pg_ctl')));
let directory: string;
let pool: Pool;
let started = false;
const schemas: string[] = [];
const roles: string[] = [];

beforeAll(async () => {
  if (!available) return;
  if (connectionString) {
    const url = new URL(connectionString);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || url.port === '5432') {
      throw new Error('feedback_supabase_tests_require_disposable_loopback_postgres');
    }
    pool = new Pool({ connectionString });
    return;
  }
  directory = await mkdtemp(join(tmpdir(), 'botmux-supabase-pg-'));
  execFileSync(join(binaries, 'initdb'), ['-D', join(directory, 'data'), '-U', 'botmux_test', '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' });
  execFileSync(join(binaries, 'pg_ctl'), ['-D', join(directory, 'data'), '-l', join(directory, 'server.log'), '-o', `-k ${directory} -c listen_addresses='' -c fsync=off`, '-w', 'start'], { stdio: 'pipe' });
  started = true;
  pool = new Pool({ host: directory, user: 'botmux_test', database: 'postgres' });
});
afterAll(async () => {
  for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  for (const role of roles) await pool.query(`DROP ROLE "${role}"`);
  await pool?.end();
  if (started) execFileSync(join(binaries, 'pg_ctl'), ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' });
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function fixture(active = true) {
  const schema = `feedback_${randomUUID().replaceAll('-', '')}`;
  schemas.push(schema);
  const instanceId = randomUUID();
  await pool.query(feedbackSupabaseSchemaSql(schema, instanceId));
  const call = async (operation: string, args: unknown[] = [], instance = instanceId): Promise<any> => {
    const result = (await pool.query(`SELECT "${schema}".botmux_feedback($1,$2,$3::jsonb) envelope`, [instance, operation, JSON.stringify(args)])).rows[0].envelope;
    expect(result.version).toBe(1);
    return result.result;
  };
  if (active) {
    await call('migration_prepare', ['initial', 'sha256:empty']);
    await call('migration_activate', ['initial', 'sha256:empty']);
  }
  return { schema, instanceId, call };
}

async function serviceConnection(schema: string) {
  const role = `feedback_service_${randomUUID().replaceAll('-', '')}`;
  roles.push(role);
  await pool.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}";
    GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}";
    GRANT USAGE,SELECT,UPDATE ON ALL SEQUENCES IN SCHEMA "${schema}" TO "${role}";
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${schema}" TO "${role}"`);
  const client = await pool.connect();
  await client.query(`SET ROLE "${role}"`);
  expect((await client.query('SELECT rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0].rolsuper).toBe(false);
  const emit = async (instance: string, envelope: unknown, destinations: unknown[] = [destination]) => {
    return client.query(`SELECT "${schema}".feedback_emit_event($1,$2::jsonb,$3,$4::jsonb)`, [instance, JSON.stringify(envelope), 'external', JSON.stringify(destinations)]);
  };
  const reconcile = async (instance: string, deliveryId: string) => {
    return client.query(`SELECT "${schema}".feedback_reconcile($1,$2) payload`, [instance, deliveryId]);
  };
  const close = async () => {
    await client.query('ROLLBACK');
    await client.query('RESET ROLE');
    client.release();
  };
  return { client, emit, reconcile, close };
}

const destination = { id: 'test', enabled: true, url: 'https://example.test/webhook', secretRef: 'env:TEST', eventTypes: ['turn.completed', 'feedback.revised'] };
const turn = {
  botAppId: 'app', sessionId: 'session', turnId: 'turn', platform: 'lark', platformAppId: 'app',
  platformMessageId: 'message', content: 'answer', cardMode: 'card', status: 'delivered',
  createdAt: '2026-11-01T12:00:00.000Z', chatId: 'chat', topicRootId: 'topic', model: 'model',
  webhookDestinations: [destination], context: { teamId: 'team', feedbackSubjectBinding: null },
};
const vote = { platform: 'lark', platformAppId: 'app', platformMessageId: 'message', operatorSubjectId: 'first', callbackKey: 'first', result: 'helpful', semantic: 'positive' };

describe.skipIf(!available)('Supabase SQL RPC on disposable PostgreSQL', () => {
  it('rejects direct mutating helper calls outside active installation identity as a non-superuser', async () => {
    const { schema, instanceId, call } = await fixture(false);
    await call('migration_prepare', ['guard', 'sha256:guard']);
    const service = await serviceConnection(schema);
    const envelope = { eventId: 'helper-bypass', type: 'feedback.revised', version: 1, time: '2026-11-01', data: {} };
    try {
      for (const state of ['migrating', 'retired', 'empty']) {
        await pool.query(`UPDATE "${schema}".feedback_storage_meta SET state=$1`, [state]);
        await expect(service.emit(instanceId, envelope)).rejects.toThrow('feedback_storage_target_not_active');
        await expect(service.reconcile(instanceId, 'missing')).rejects.toThrow('feedback_storage_target_not_active');
      }
      await pool.query(`UPDATE "${schema}".feedback_storage_meta SET state='active'`);
      await expect(service.emit(randomUUID(), envelope)).rejects.toThrow('feedback_storage_target_identity_conflict');
      await expect(service.reconcile(randomUUID(), 'missing')).rejects.toThrow('feedback_storage_target_identity_conflict');
      await pool.query(`UPDATE "${schema}".feedback_storage_meta SET version=2`);
      await expect(service.emit(instanceId, envelope)).rejects.toThrow('feedback_storage_target_identity_conflict');
      await expect(service.reconcile(instanceId, 'missing')).rejects.toThrow('feedback_storage_target_identity_conflict');
      expect((await pool.query(`SELECT COUNT(*) count FROM "${schema}".feedback_events`)).rows[0].count).toBe('0');
      expect((await pool.query(`SELECT COUNT(*) count FROM "${schema}".feedback_outbox`)).rows[0].count).toBe('0');
      expect((await pool.query(`SELECT COUNT(*) count FROM "${schema}".feedback_event_stream`)).rows[0].count).toBe('0');
    } finally { await service.close(); }
  });

  it('removes callable legacy helper signatures when reinstalling the same schema', async () => {
    const { schema, instanceId, call } = await fixture();
    await pool.query(`CREATE OR REPLACE FUNCTION "${schema}".feedback_emit_event(envelope jsonb,aggregate text,destinations jsonb) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
      CREATE OR REPLACE FUNCTION "${schema}".feedback_reconcile(delivery_key text) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RETURN '{}'; END $$`);
    const service = await serviceConnection(schema);
    try {
      await pool.query(feedbackSupabaseSchemaSql(schema, instanceId));
      await expect(service.client.query(`SELECT "${schema}".feedback_emit_event('{}'::jsonb,'external','[]'::jsonb)`)).rejects.toMatchObject({ code: '42883' });
      await expect(service.client.query(`SELECT "${schema}".feedback_reconcile('missing'::text)`)).rejects.toMatchObject({ code: '42883' });
      expect(await call('migration_status')).toMatchObject({ state: 'active', instance_id: instanceId });
    } finally { await service.close(); }
  });

  it('serializes valid direct helpers with runtime writes and rolls back event/outbox failure as a non-superuser', async () => {
    const { schema, instanceId, call } = await fixture();
    const delivery = await call('recordTurnDelivery', [turn]);
    const service = await serviceConnection(schema);
    const envelope = (eventId: string) => ({ eventId, type: 'feedback.revised', version: 1, time: '2026-11-01', data: {} });
    try {
      await expect(service.emit(instanceId, envelope('invalid'), [{ ...destination, id: null }])).rejects.toThrow();
      expect(await call('listFeedbackEvents')).toEqual([]);
      expect(await call('listFeedbackOutbox')).toEqual([]);
      expect(await call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }])).toEqual([]);
      await service.client.query('BEGIN');
      await service.emit(instanceId, envelope('direct'));
      const lock = (await service.client.query(`SELECT COUNT(*) count FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted`)).rows[0].count;
      expect(lock).toBe('1');
      const sharedLock = (await pool.query(`SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired`, [`${schema}:feedback-write-order`])).rows[0].acquired;
      expect(sharedLock).toBe(false);
      const transition = await pool.connect();
      try {
        await transition.query('BEGIN');
        await expect(transition.query(`SELECT 1 FROM "${schema}".feedback_storage_meta WHERE singleton=1 FOR UPDATE NOWAIT`)).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await transition.query('ROLLBACK');
        transition.release();
      }
      const runtimeWrite = call('recordFeedback', [vote]);
      expect(await call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }])).toEqual([]);
      await service.client.query('COMMIT');
      const runtime = await runtimeWrite;
      expect((await call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }])).map((row: any) => [row.sequence, row.event.eventId])).toEqual([
        [1, 'direct'], [2, expect.any(String)],
      ]);
      expect(runtime.status).toBe('accepted');
      await pool.query(`INSERT INTO "${schema}".turn_terminals(bot_app_id,session_id,turn_id,status,completed_at) VALUES('app','session','turn','completed','2026-11-01')`);
      await pool.query(`UPDATE "${schema}".deliveries SET webhook_destinations_json=$1 WHERE delivery_id=$2`, [JSON.stringify([{ ...destination, id: null }]), delivery.deliveryId]);
      await expect(service.reconcile(instanceId, delivery.deliveryId)).rejects.toThrow();
      expect(await call('findDeliveryById', [delivery.deliveryId])).toMatchObject({ status: 'delivered' });
      expect(await call('listTurnCompletionEvents')).toEqual([]);
      expect(await call('readFeedbackEventsAfter', [{ after: 2, limit: 10 }])).toEqual([]);
      await pool.query(`UPDATE "${schema}".deliveries SET webhook_destinations_json=$1 WHERE delivery_id=$2`, [JSON.stringify([destination]), delivery.deliveryId]);
      expect((await service.reconcile(instanceId, delivery.deliveryId)).rows[0].payload).toMatchObject({ deliveryId: delivery.deliveryId, status: 'completed' });
      expect((await call('readFeedbackEventsAfter', [{ after: 2, limit: 10 }]))[0]).toMatchObject({ sequence: 3, event: { type: 'turn.completed' } });
      expect(await call('listFeedbackOutbox')).toHaveLength(3);
      await pool.query(`UPDATE "${schema}".feedback_storage_meta SET state='retired'`);
      await expect(service.reconcile(instanceId, delivery.deliveryId)).rejects.toThrow('feedback_storage_target_not_active');
    } finally { await service.close(); }
  });

  it('installs exact existing table columns and constraints, with a restricted invoker RPC', async () => {
    const { schema, call } = await fixture();
    const client = await pool.connect();
    const reference = `reference_${randomUUID().replaceAll('-', '')}`;
    schemas.push(reference);
    try {
      await client.query(`SET search_path TO "${reference}",pg_catalog`);
      await ensurePostgresFeedbackSchema(client, reference, randomUUID(), undefined, true);
      for (const table of FEEDBACK_TABLES) {
        const columns = await pool.query(`SELECT table_schema,column_name,data_type,is_nullable,column_default,is_identity FROM information_schema.columns WHERE table_schema=ANY($1) AND table_name=$2 ORDER BY ordinal_position`, [[schema, reference], table]);
        const project = (name: string) => columns.rows.filter(row => row.table_schema === name).map(({ table_schema, ...row }) => row);
        expect(project(schema)).toEqual(project(reference));
        const constraints = await pool.query(`SELECT n.nspname,pg_get_constraintdef(c.oid) definition FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname=ANY($1) AND r.relname=$2 ORDER BY definition`, [[schema, reference], table]);
        const definitions = (name: string) => constraints.rows.filter(row => row.nspname === name).map(row => row.definition.replaceAll(`${name}.`, ''));
        expect(definitions(schema)).toEqual(definitions(reference));
      }
      const metadata = (await pool.query(`SELECT p.prosecdef,p.proconfig,a.grantee FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE n.nspname=$1 AND p.proname='botmux_feedback'`, [schema])).rows;
      expect(metadata[0].prosecdef).toBe(false);
      expect(metadata[0].proconfig).toEqual([`search_path=${schema}, pg_catalog`]);
      expect(metadata.some(row => row.grantee === 0)).toBe(false);
      await expect(call('close')).rejects.toThrow('feedback_supabase_operation_invalid');
      await expect(call('getResponse', ['x'], randomUUID())).rejects.toThrow('feedback_storage_target_identity_conflict');
    } finally { client.release(); }
  });

  it('preserves stable identities, deduplication, card tails and multi-user revision ordering', async () => {
    const { call } = await fixture();
    const responses = await Promise.all([1, 2].map(() => call('createResponse', [{ interactionId: 'one,"\n☃', content: 'answer' }])));
    const contentHash = `sha256:${createHash('sha256').update('answer').digest('hex')}`;
    const responseId = `resp_${createHash('sha256').update(JSON.stringify(['one,"\n☃', contentHash])).digest('hex')}`;
    expect(responses[0]).toMatchObject({ responseId, contentHash, interactionId: 'one,"\n☃' });
    expect(responses[1]).toEqual(responses[0]);
    expect(await call('getResponse', [responseId])).toEqual(responses[0]);
    expect(await call('getResponse', ['missing'])).toBeNull();
    const policy = normalizeFeedbackPolicy({ enabled: true });
    const delivery = await call('createDelivery', [{ responseId, ...vote, policy, baseCard: { body: { elements: [{ element_id: 'answer' }, { element_id: 'botmux_feedback' }, { element_id: 'footer' }] } } }]);
    expect(delivery.baseCard.body.elements).toEqual([{ element_id: 'botmux_feedback' }, { element_id: 'footer' }]);
    expect(delivery.policy).toEqual(policy);
    expect(await call('findDeliveryByPlatformMessage', ['lark', 'app', 'message'])).toEqual(delivery);
    expect(await call('findDeliveryById', [delivery.deliveryId])).toEqual(delivery);
    const first = await call('recordFeedback', [{ ...vote, expectedFeedbackId: null }]);
    const second = await call('recordFeedback', [{ ...vote, operatorSubjectId: 'second', callbackKey: 'second', expectedFeedbackId: first.feedback.feedbackId }]);
    expect(await call('recordFeedback', [vote])).toMatchObject({ status: 'duplicate', feedback: { feedbackId: second.feedback.feedbackId }, feedbackId: second.feedback.feedbackId });
    expect(await call('recordFeedback', [{ ...vote, result: 'wrong', callbackKey: 'stale', expectedFeedbackId: first.feedback.feedbackId }])).toMatchObject({ status: 'stale', feedbackId: second.feedback.feedbackId });
    await expect(call('recordFeedback', [{ ...vote, operatorSubjectId: 'other' }])).rejects.toThrow('feedback_callback_key_conflict');
    const revised = await call('recordFeedback', [{ ...vote, callbackKey: 'revised', result: 'wrong', semantic: 'negative', reasonKey: 'incorrect', comment: 'detail' }]);
    expect(revised).toMatchObject({ status: 'revised', feedback: { revision: 2, supersedesFeedbackId: first.feedback.feedbackId, comment: 'detail' } });
    expect(await call('getLatestFeedback', [delivery.deliveryId, 'first'])).toEqual(revised.feedback);
    expect(await call('listFeedbackRevisions', [delivery.deliveryId, 'first'])).toEqual([first.feedback, revised.feedback]);
  });

  it('reconciles either arrival order and atomically records events and claim-token outbox transitions', async () => {
    const { call } = await fixture();
    expect(await call('recordTurnTerminal', [{ ...turn, status: 'completed', completedAt: '2026-11-01T12:01:00.000Z', durationMs: 0, usage: { tokens: 0 } }])).toBeNull();
    const delivery = await call('recordTurnDelivery', [turn]);
    expect(delivery).toMatchObject({ status: 'completed', durationMs: 0, usage: { tokens: 0 }, context: turn.context });
    const payload = await call('recordTurnTerminal', [{ ...turn, status: 'completed' }]);
    expect(payload).toMatchObject({ deliveryId: delivery.deliveryId, status: 'completed', durationMs: 0 });
    expect(await call('listSubjectDeliveries', ['app', 'chat', 'topic'])).toEqual([delivery]);
    await expect(call('recordTurnTerminal', [{ ...turn, status: 'failed' }])).rejects.toThrow('turn_terminal_status_conflict');
    await expect(call('recordTurnDelivery', [{ ...turn, platformMessageId: 'other' }])).rejects.toThrow('turn_delivery_correlation_rebind');
    await expect(call('recordTurnDelivery', [{ ...turn, turnId: 'other' }])).rejects.toThrow('turn_delivery_platform_message_rebind');
    await call('recordTurnDelivery', [{ ...turn, turnId: 'next', platformMessageId: 'next' }]);
    await call('recordTurnTerminal', [{ ...turn, turnId: 'next', status: 'failed', completedAt: '2026-11-01T12:00:00.000Z' }]);
    expect(await call('listTurnCompletionEvents')).toHaveLength(2);
    const stream = await call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }]);
    expect(stream.map((row: any) => row.sequence)).toEqual([1, 2]);
    expect(stream.map((row: any) => row.event.data.status)).toEqual(['completed', 'failed']);
    await expect(call('readFeedbackEventsAfter', [{ after: 9007199254740992, limit: 1 }])).rejects.toThrow('feedback_event_cursor_invalid');
    const claims = await Promise.all(['first', 'second'].map(claimToken => call('claimFeedbackOutbox', [{ now: Date.now(), limit: 1, claimToken }])));
    expect(new Set(claims.flat().map((row: any) => row.outboxId)).size).toBe(2);
    const row = claims[0][0];
    expect(await call('startFeedbackOutboxRequest', [row.outboxId, 'wrong'])).toBe(false);
    expect(await call('startFeedbackOutboxRequest', [row.outboxId, 'first'])).toBe(true);
    expect(await call('resetExpiredFeedbackOutboxClaims', [Date.now() + 1000, 0])).toBe(2);
    expect(await call('listFeedbackOutbox')).toEqual(expect.arrayContaining([expect.objectContaining({ outboxId: row.outboxId, lastError: 'webhook_outcome_unknown:first' })]));
    const reclaimed = await call('claimFeedbackOutbox', [{ now: Date.now() + 2000, limit: 10, claimToken: 'new' }]);
    expect(await call('settleFeedbackOutboxDelivered', [row.outboxId, 'first', 200, 'now'])).toBe(false);
    expect(await call('rescheduleFeedbackOutbox', [row.outboxId, 'new', { nextAttemptAt: Date.now() + 3000, error: 'retry', permanent: false }])).toBe(true);
    expect((await call('listFeedbackOutbox')).find((item: any) => item.outboxId === row.outboxId).lastError).toBe('webhook_outcome_unknown:first');
    const other = reclaimed.find((item: any) => item.outboxId !== row.outboxId);
    expect(await call('settleFeedbackOutboxDelivered', [other.outboxId, 'new', 204, '2026-11-01'])).toBe(true);
  });

  it('corrects late native IDs in existing events without requeuing delivered outbox', async () => {
    const { call } = await fixture();
    const delivered = await call('recordTurnDelivery', [{ ...turn, turnId: 'delivered-late-native', platformMessageId: 'delivered-late-native' }]);
    await call('recordTurnTerminal', [{ ...turn, turnId: 'delivered-late-native', status: 'completed' }]);
    const initialCursor = (await call('readFeedbackEventsAfter', [{ after: 0, limit: 1 }]))[0].sequence;
    const initialClaims = await call('claimFeedbackOutbox', [{ now: Date.now() + 1000, limit: 1, claimToken: 'before-late-native' }]);
    expect(initialClaims).toHaveLength(1);
    expect(initialClaims[0].event.data.nativeTurnId).toBeUndefined();
    expect(await call('settleFeedbackOutboxDelivered', [initialClaims[0].outboxId, 'before-late-native', 200, new Date().toISOString()])).toBe(true);
    const corrected = await call('recordTurnTerminal', [{ ...turn, turnId: 'delivered-late-native', status: 'completed', nativeTurnId: 'nt-delivered-late' }]);
    expect(corrected.nativeTurnId).toBe('nt-delivered-late');
    expect(await call('findDeliveryById', [delivered.deliveryId])).toMatchObject({ nativeTurnId: 'nt-delivered-late' });
    let outbox = await call('listFeedbackOutbox');
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ outboxId: initialClaims[0].outboxId, status: 'delivered', attempts: 1 });
    expect(outbox[0].event.data.nativeTurnId).toBe('nt-delivered-late');
    expect(await call('claimFeedbackOutbox', [{ now: Date.now() + 2000, limit: 10, claimToken: 'no-duplicate-delivery' }])).toEqual([]);
    const revision = await call('readFeedbackEventsAfter', [{ after: initialCursor, limit: 10 }]);
    expect(revision).toHaveLength(1);
    expect(revision[0].sequence).toBeGreaterThan(initialCursor);
    expect(revision[0]).toMatchObject({ event: { eventId: initialClaims[0].event.eventId, data: { nativeTurnId: 'nt-delivered-late' } } });
    const revisionCursor = revision[0].sequence;
    await call('recordTurnTerminal', [{ ...turn, turnId: 'delivered-late-native', status: 'completed', nativeTurnId: 'nt-must-not-overwrite' }]);
    expect((await call('listTurnCompletionEvents')).find((event: any) => event.deliveryId === delivered.deliveryId).payload.nativeTurnId).toBe('nt-delivered-late');
    expect(await call('readFeedbackEventsAfter', [{ after: revisionCursor, limit: 10 }])).toEqual([]);

    const pending = await call('recordTurnDelivery', [{ ...turn, turnId: 'pending-late-native', platformMessageId: 'pending-late-native' }]);
    await call('recordTurnTerminal', [{ ...turn, turnId: 'pending-late-native', status: 'completed' }]);
    const initialPending = (await call('listFeedbackOutbox')).find((row: any) => row.event.data.deliveryId === pending.deliveryId);
    expect(initialPending.event.data.nativeTurnId).toBeUndefined();
    await call('recordTurnTerminal', [{ ...turn, turnId: 'pending-late-native', status: 'completed', nativeTurnId: 'nt-pending-late' }]);
    const completion = (await call('listTurnCompletionEvents')).find((event: any) => event.deliveryId === pending.deliveryId);
    expect(completion.payload.nativeTurnId).toBe('nt-pending-late');
    const envelope = (await call('listFeedbackEvents')).find((event: any) => event.eventId === completion.eventId);
    expect(envelope.data.nativeTurnId).toBe('nt-pending-late');
    outbox = await call('listFeedbackOutbox');
    expect(outbox).toHaveLength(2);
    expect(outbox.find((row: any) => row.outboxId === initialPending.outboxId)).toMatchObject({ status: 'pending', attempts: 0 });
    const correctedClaims = await call('claimFeedbackOutbox', [{ now: Date.now() + 3000, limit: 10, claimToken: 'after-late-native' }]);
    expect(correctedClaims).toHaveLength(1);
    expect(correctedClaims[0].outboxId).toBe(initialPending.outboxId);
    expect(correctedClaims[0].event.data.nativeTurnId).toBe('nt-pending-late');
  });

  it('rolls back revisions, stream and outbox together on an invalid destination', async () => {
    const { call } = await fixture();
    const delivery = await call('recordTurnDelivery', [turn]);
    await expect(call('recordFeedback', [{ ...vote, webhookDestinations: [{ ...destination, id: null }] }])).rejects.toThrow();
    expect(await call('listFeedbackRevisions', [delivery.deliveryId, 'first'])).toEqual([]);
    expect(await call('listFeedbackEvents')).toEqual([]);
    expect(await call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }])).toEqual([]);
    expect(await call('listFeedbackOutbox')).toEqual([]);
  });

  it('uses the latest per-user cohort for summary, trend, reasons and cursor pages', async () => {
    const { call } = await fixture();
    await call('recordTurnDelivery', [turn]);
    await call('recordFeedback', [vote]);
    await call('recordFeedback', [{ ...vote, callbackKey: 'revision', result: 'wrong', semantic: 'negative', reasonKey: 'incorrect' }]);
    await call('recordFeedback', [{ ...vote, callbackKey: 'second', operatorSubjectId: 'second' }]);
    const filters = { from: '2026-11-01', to: '2026-11-03', teamId: 'team', botAppId: 'app', chatId: 'chat', topicRootId: 'topic', model: 'model' };
    expect(await call('analytics_summary', [filters])).toEqual({ delivered: 1, ratings: 2, ratedDeliveries: 1, positive: 1, negative: 1, progress: 0, ratingCoverage: 1, positiveRate: 0.5, deliveryFailures: 0, outboxFailures: 0 });
    expect(await call('analytics_trend', [filters])).toEqual([{ bucket: '2026-11-01', positive: 1, negative: 1, progress: 0, ratings: 2 }]);
    expect(await call('analytics_reasons', [filters])).toEqual([{ reasonKey: 'incorrect', count: 1 }]);
    expect((await call('analytics_deliveries', [{ ...filters, semantic: 'negative' }])).items).toMatchObject([{ semantic: 'negative', verdictKey: 'wrong', reasonKey: 'incorrect' }]);
    await call('recordTurnDelivery', [{ ...turn, turnId: 'second', platformMessageId: 'second', createdAt: '2026-11-02T00:00:00.000Z' }]);
    const page = await call('analytics_deliveries', [filters, { limit: 1 }]);
    expect(page.items[0].platformMessageId).toBe('second');
    const cursor = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString());
    expect(cursor).toMatchObject({ createdAt: '2026-11-02T00:00:00.000Z', deliveryId: page.items[0].deliveryId });
    const next = await call('analytics_deliveries', [filters, { limit: 10, cursor: page.nextCursor }]);
    expect(next.items).toHaveLength(2);
    await expect(call('analytics_summary', [{ from: 'invalid', to: '2026-11-03' }])).rejects.toThrow('feedback_analytics_invalid_range');
    await expect(call('analytics_deliveries', [filters, { cursor: 'invalid' }])).rejects.toThrow('feedback_analytics_invalid_cursor');
  });

  it('fences migration identities, imports chunks idempotently and snapshots deterministic rows', async () => {
    const { call } = await fixture(false);
    expect(await call('migration_status')).toMatchObject({ version: 1, state: 'empty', verified: 0 });
    await expect(call('getResponse', ['x'])).rejects.toThrow('feedback_storage_target_not_active');
    await call('migration_prepare', ['migration', 'sha256:test']);
    await call('migration_import', ['migration', 'feedback_event_stream_counter', [{ singleton: 1, value: 0 }]]);
    await expect(call('migration_import', ['migration', 'feedback_event_stream_counter', [{ singleton: 1, value: 1 }]])).rejects.toThrow('feedback_migration_row_conflict');
    const rows = [{ interaction_id: 'b', context_json: '{"b":2,"a":1}', created_at: '2026-11-01' }, { interaction_id: 'a', context_json: null, created_at: '2026-11-01' }];
    await call('migration_import', ['migration', 'interactions', rows]);
    await call('migration_import', ['migration', 'interactions', rows]);
    await expect(call('migration_import', ['migration', 'interactions', [{ ...rows[0], created_at: 'different' }]])).rejects.toThrow('feedback_migration_row_conflict');
    await expect(call('migration_import', ['other', 'interactions', []])).rejects.toThrow('feedback_migration_identity_conflict');
    await expect(call('migration_import', ['migration', 'pg_authid', []])).rejects.toThrow('feedback_migration_table_invalid');
    const snapshot = await call('migration_snapshot', ['migration', 'interactions', 0, 1]);
    expect(snapshot).toMatchObject({ rows: [rows[1]], meta: { state: 'migrating', migration_id: 'migration', source_fingerprint: 'sha256:test' } });
    await expect(call('migration_activate', ['migration', 'different'])).rejects.toThrow('feedback_migration_identity_conflict');
    await call('migration_activate', ['migration', 'sha256:test']);
    await call('migration_activate', ['migration', 'sha256:test']);
    expect(await call('migration_status')).toMatchObject({ state: 'active', verified: 1 });
    await expect(call('migration_import', ['migration', 'interactions', []])).rejects.toThrow('feedback_storage_target_not_migrating');
    await expect(call('migration_prepare', ['other', 'sha256:test'])).rejects.toThrow();
  });

  it('preserves imported stream positions and revision order across idempotent installation and activation', async () => {
    const source = await fixture();
    const delivery = await source.call('recordTurnDelivery', [turn]);
    await source.call('recordFeedback', [vote]);
    await source.call('recordFeedback', [{ ...vote, callbackKey: 'second', operatorSubjectId: 'second' }]);
    const target = await fixture(false);
    await target.call('migration_prepare', ['import', 'sha256:source']);
    for (const table of FEEDBACK_TABLES) {
      const rows = (await pool.query(`SELECT * FROM "${source.schema}"."${table}"`)).rows;
      await target.call('migration_import', ['import', table, rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, ['feedback_order', 'duration_ms', 'claimed_at', 'next_attempt_at'].includes(key) && value !== null ? Number(value) : value])))]);
    }
    const originalStream = await source.call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }]);
    const streamRows = originalStream.map((row: any, index: number) => ({ sequence: 7 + index, event_id: row.event.eventId }));
    await target.call('migration_import', ['import', 'feedback_event_stream', streamRows]);
    await target.call('migration_import', ['import', 'feedback_event_stream', streamRows]);
    await target.call('migration_import', ['import', 'feedback_event_stream_counter', [{ singleton: 1, value: 10 }]]);
    await target.call('migration_import', ['import', 'feedback_event_stream_counter', [{ singleton: 1, value: 10 }]]);
    await pool.query(feedbackSupabaseSchemaSql(target.schema, target.instanceId));
    expect(await target.call('migration_status')).toMatchObject({ state: 'migrating' });
    await target.call('migration_activate', ['import', 'sha256:source']);
    await target.call('migration_activate', ['import', 'sha256:source']);
    expect((await target.call('readFeedbackEventsAfter', [{ after: 0, limit: 10 }])).map((row: any) => row.sequence)).toEqual([7, 8]);
    const accepted = await target.call('recordFeedback', [{ ...vote, callbackKey: 'third', operatorSubjectId: 'third', expectedFeedbackId: originalStream[1].event.data.feedbackId }]);
    expect(accepted.status).toBe('accepted');
    expect((await target.call('readFeedbackEventsAfter', [{ after: 8, limit: 10 }]))[0]).toMatchObject({ sequence: 11, event: { data: { deliveryId: delivery.deliveryId } } });
    const snapshot = await target.call('migration_snapshot', ['import', 'feedback_event_stream', 0, 10]);
    expect(snapshot.rows.map((row: any) => row.sequence)).toEqual([7, 8, 11]);
  });

  it('skips uncommitted outbox claims and publishes stream positions in commit order', async () => {
    const { schema, call } = await fixture();
    await call('recordTurnDelivery', [turn]);
    await call('recordTurnTerminal', [{ ...turn, status: 'completed' }]);
    await call('recordFeedback', [vote]);
    const first = await pool.connect();
    const second = await pool.connect();
    const insert = (client: typeof first, eventId: string) => client.query(`INSERT INTO "${schema}".feedback_events VALUES($1,'feedback.revised',1,'external',$2,'2026-11-01')`, [eventId, JSON.stringify({ eventId, type: 'feedback.revised', version: 1, time: '2026-11-01', data: {} })]);
    try {
      await first.query('BEGIN');
      const claimed = (await first.query(`SELECT "${schema}".botmux_feedback($1,'claimFeedbackOutbox',$2::jsonb) envelope`, [(await call('migration_status')).instance_id, JSON.stringify([{ now: Date.now(), limit: 1, claimToken: 'uncommitted' }])])).rows[0].envelope.result;
      const concurrent = await call('claimFeedbackOutbox', [{ now: Date.now(), limit: 10, claimToken: 'other' }]);
      expect(concurrent).toHaveLength(1);
      expect(concurrent[0].outboxId).not.toBe(claimed[0].outboxId);
      await first.query('ROLLBACK');
      await first.query('BEGIN');
      await insert(first, 'earlier');
      await second.query('BEGIN');
      const later = insert(second, 'later');
      expect((await call('readFeedbackEventsAfter', [{ after: 2, limit: 10 }]))).toEqual([]);
      await first.query('COMMIT');
      expect((await call('readFeedbackEventsAfter', [{ after: 2, limit: 10 }])).map((row: any) => row.event.eventId)).toEqual(['earlier']);
      await later;
      await second.query('COMMIT');
      expect((await call('readFeedbackEventsAfter', [{ after: 2, limit: 10 }])).map((row: any) => row.event.eventId)).toEqual(['earlier', 'later']);
      await first.query('BEGIN');
      await insert(first, 'rolled-back');
      await first.query('ROLLBACK');
      expect((await call('readFeedbackEventsAfter', [{ after: 4, limit: 10 }]))).toEqual([]);
    } finally {
      await first.query('ROLLBACK'); await second.query('ROLLBACK');
      first.release(); second.release();
    }
  });

  it('upgrades a legacy-shaped RPC and restores inline footer delivery after reopening', async () => {
    const { schema, instanceId, call } = await fixture();
    // Freeze the pre-capability wire behavior without duplicating the whole old
    // SQL bootstrap. Storage internals remain real PostgreSQL; this wrapper only
    // removes the advertised capability, policy key and nested-card tail exactly
    // where the legacy RPC did not understand them.
    await pool.query(`
      ALTER FUNCTION "${schema}".botmux_feedback(text,text,jsonb) RENAME TO botmux_feedback_with_footer;
      CREATE FUNCTION "${schema}".botmux_feedback(p_instance_id text,p_operation text,p_args jsonb) RETURNS jsonb
      LANGUAGE plpgsql SECURITY INVOKER SET search_path TO "${schema}",pg_catalog AS $legacy$
      DECLARE args jsonb:=p_args; input jsonb; result jsonb;
      BEGIN
        IF p_operation='migration_status' THEN
          SELECT "${schema}".botmux_feedback_with_footer(p_instance_id,p_operation,p_args) INTO result;
          RETURN jsonb_set(result,'{result}',(result->'result') - 'capabilities',true);
        END IF;
        IF p_operation IN ('createDelivery','recordTurnDelivery') THEN
          input:=args->0;
          IF input ? 'policy' THEN input:=jsonb_set(input,'{policy}',(input->'policy') - 'buttonPlacement' - 'buttonVariant',true); END IF;
          IF jsonb_typeof(input#>'{baseCard,body,elements}')='array' AND NOT EXISTS(
            SELECT 1 FROM jsonb_array_elements(input#>'{baseCard,body,elements}') WHERE value->>'element_id'='botmux_feedback'
          ) THEN input:=jsonb_set(input,'{baseCard}','null'::jsonb,true); END IF;
          args:=jsonb_set(args,'{0}',input,true);
        END IF;
        RETURN "${schema}".botmux_feedback_with_footer(p_instance_id,p_operation,args);
      END
      $legacy$;
    `);

    const dataDir = await mkdtemp(join(tmpdir(), 'supabase-footer-upgrade-'));
    const previousKey = process.env.BOTMUX_TEST_SUPABASE_KEY;
    process.env.BOTMUX_TEST_SUPABASE_KEY = 'sb_secret_private_test_key';
    const target = { url: 'https://example.supabase.co', keyRef: 'env:BOTMUX_TEST_SUPABASE_KEY', schema, requestTimeoutMs: 5000 };
    const transport: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      try {
        const envelope = (await pool.query(`SELECT "${schema}".botmux_feedback($1,$2,$3::jsonb) envelope`, [
          body.p_instance_id, body.p_operation, JSON.stringify(body.p_args),
        ])).rows[0].envelope;
        return new Response(JSON.stringify(envelope), { headers: { 'content-type': 'application/json' } });
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        return new Response(JSON.stringify({ code: failure.code ?? 'P0001', message: failure.message ?? 'query_failed', details: null, hint: null }), {
          status: 400, headers: { 'content-type': 'application/json' },
        });
      }
    };
    const open = () => openSupabaseFeedbackStorage(dataDir, target, instanceId, transport);
    let legacy: Awaited<ReturnType<typeof open>> | undefined;
    let upgradedStore: Awaited<ReturnType<typeof open>> | undefined;
    try {
      legacy = await open();
      expect(legacy.capabilities).toEqual([]);
      const footer = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer', buttonVariant: 'plain', visibleSemantics: ['positive', 'negative'], buttons: [
        { key: 'good', label: '好', semantic: 'positive', icon: 'thumbsup_outlined', color: 'green' },
        { key: 'bad', label: '不好', semantic: 'negative' },
      ] });
      const cardFor = (policy: typeof footer) => JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy }, brand: 'botmux' }));

      const brokenResponse = await legacy.store.createResponse({ interactionId: 'legacy-nested', content: 'answer' });
      const broken = await legacy.store.createDelivery({
        responseId: brokenResponse.responseId, platform: 'lark', platformAppId: 'app', platformMessageId: 'om_legacy_nested', policy: footer, baseCard: cardFor(footer),
      });
      expect(broken.baseCard).toBeUndefined();
      expect(broken.policy?.buttonPlacement).toBeUndefined();

      const gated = await gateFeedbackFooterPlacement({
        dataDir: 'unused', policy: footer, hasFooterPlacement: async () => legacy!.capabilities.includes(FEEDBACK_FOOTER_PLACEMENT_CAPABILITY),
      });
      expect(gated).toMatchObject({ downgraded: true, reason: 'capability_missing' });
      const standaloneResponse = await legacy.store.createResponse({ interactionId: 'legacy-standalone', content: 'answer' });
      const standalone = await legacy.store.createDelivery({
        responseId: standaloneResponse.responseId, platform: 'lark', platformAppId: 'app', platformMessageId: 'om_legacy_standalone', policy: gated.policy, baseCard: cardFor(gated.policy!),
      });
      expect(standalone.policy?.buttonPlacement).toBeUndefined();
      expect(standalone.baseCard?.body.elements.some((element: any) => element.element_id === 'botmux_feedback')).toBe(true);

      await legacy.store.close();
      legacy = undefined;
      await pool.query(feedbackSupabaseSchemaSql(schema, instanceId));
      upgradedStore = await open();
      expect(upgradedStore.capabilities).toEqual(FEEDBACK_STORAGE_CAPABILITIES);
      expect((await call('migration_status')).capabilities).toContain(FEEDBACK_FOOTER_PLACEMENT_CAPABILITY);
      const currentGate = await gateFeedbackFooterPlacement({
        dataDir: 'unused', policy: footer, hasFooterPlacement: async () => upgradedStore!.capabilities.includes(FEEDBACK_FOOTER_PLACEMENT_CAPABILITY),
      });
      expect(currentGate).toEqual({ policy: footer, downgraded: false });
      const upgradedResponse = await upgradedStore.store.createResponse({ interactionId: 'upgraded-nested', content: 'answer' });
      const upgraded = await upgradedStore.store.createDelivery({
        responseId: upgradedResponse.responseId, platform: 'lark', platformAppId: 'app', platformMessageId: 'om_upgraded_nested', policy: currentGate.policy, baseCard: cardFor(currentGate.policy!),
      });
      expect(upgraded.policy).toEqual(footer);
      const chrome = upgraded.baseCard?.body.elements.find((element: any) => element.element_id === 'botmux_reply_actions');
      expect(containsFeedbackElement(chrome)).toBe(true);
      expect(JSON.stringify(upgraded.baseCard)).not.toContain('answer');
    } finally {
      await legacy?.store.close();
      await upgradedStore?.store.close();
      await rm(dataDir, { recursive: true, force: true });
      if (previousKey === undefined) delete process.env.BOTMUX_TEST_SUPABASE_KEY;
      else process.env.BOTMUX_TEST_SUPABASE_KEY = previousKey;
    }
  });

  it('checks button icon and color the same way as the local normalizer', async () => {
    const { call } = await fixture();
    const response = await call('createResponse', [{ interactionId: 'looks', content: 'answer' }]);
    const policyWith = (buttonVariant: string, look: Record<string, unknown>) => ({
      enabled: true, buttonVariant, visibleSemantics: ['positive', 'negative'], buttons: [
        { key: 'good', label: '好', semantic: 'positive', ...look }, { key: 'bad', label: '不好', semantic: 'negative' },
      ],
    });
    let n = 0;
    const store = (policy: unknown) => call('createDelivery', [{
      responseId: response.responseId, platform: 'lark', platformAppId: 'app', platformMessageId: `om_look_${n++}`, policy,
    }]);
    for (const color of ['lime', 'sunflower-350', 'grey-00', 'grey-650', 'grey-1000']) {
      const policy = policyWith('plain', { icon: 'thumbsup_outlined', color });
      expect((await store(policy)).policy).toEqual(normalizeFeedbackPolicy(policy));
    }
    for (const look of [{ color: '#00ff00' }, { color: 'green-5' }, { color: 'Green' }, { color: true }, { color: null }, { icon: 'thumbsup' }, { icon: 7 }]) {
      await expect(store(policyWith('plain', look))).rejects.toThrow('feedback_policy_invalid');
      expect(() => normalizeFeedbackPolicy(policyWith('plain', look))).toThrow();
      expect((await store(policyWith('button', look))).policy).toEqual(normalizeFeedbackPolicy(policyWith('button', look)));
    }
  });

  it('normalizes legacy policy snapshots without preserving unknown input fields', async () => {
    const { call } = await fixture();
    const response = await call('createResponse', [{ interactionId: 'policy', content: 'answer' }]);
    const policy = { enabled: true, audience: 'everyone', buttonAlign: 'left', allowReselect: false, extra: 'ignored', buttons: [
      { key: 'good', label: 'Good', sentiment: 'positive' },
      { key: 'working', label: 'Working', sentiment: 'progress' },
      { key: 'bad', label: 'Bad', sentiment: 'negative' },
    ], negativeFollowup: { comment: { required: true } } };
    const delivery = await call('createDelivery', [{ responseId: response.responseId, ...vote, policy }]);
    expect(delivery.policy).toEqual(normalizeFeedbackPolicy(policy));
  });
});
