import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { assertScheduledAuthorityCurrent } from '../src/core/scheduled-turn-provenance.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_personal_schedule';
const ACTOR = { larkAppId: APP, openId: 'ou_creator', unionId: 'on_creator' };
function task(patch: Partial<ScheduledTask> = {}): ScheduledTask {
  return { id: 'personal01', name: 'query', schedule: 'every 1h',
    parsed: { kind: 'interval', minutes: 60, display: 'every 1h' }, prompt: 'query service',
    workingDir: '/repo', chatId: 'oc_task', scope: 'chat', executionPosition: 'top-level',
    larkAppId: APP, enabled: true, createdAt: '2026-12-12T00:00:00.000Z',
    ownerOpenId: ACTOR.openId, ownerUnionId: ACTOR.unionId, ...patch };
}
let root: string;
let store: ScheduleAuthorityStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'schedule-personal-auth-'));
  store = ScheduleAuthorityStore.open(root);
  store.initializeApp(APP, []);
  store.createDirect(task());
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

// These are the host-store interfaces used by the new authenticated endpoint.
const snapshot = () => (store as any).personalRunAuthorization(APP, 'personal01');
function change(enabled: boolean, actor = ACTOR, saved = snapshot()) {
  return (store as any).setPersonalRunAuthorization(APP, 'personal01', {
    enabled, actor, taskKey: saved.taskKey, expectedRevision: saved.revision,
  });
}

describe('personal bytedcli authorization for ordinary scheduled tasks', () => {
  it('creates a trusted creator grant atomically with a new task and persists it', () => {
    const created = task({ id:'auto0001' });
    (store.createDirect as any)(created, undefined, ACTOR);
    expect(store.getRecord(APP, created.id)).toMatchObject({ runScopes:['bytedcli'],credentialOpenId:ACTOR.openId });
    const saved=store.personalRunAuthorization(APP,created.id);
    store.close(); store=ScheduleAuthorityStore.open(root);
    expect(store.personalRunAuthorization(APP,created.id)).toEqual(saved);
    const db=openDatabaseSyncOrThrow(join(root,'schedule-authority.sqlite'));
    try { expect(db.prepare('SELECT action FROM schedule_personal_run_authorization_audit WHERE task_id=?').all(created.id))
      .toEqual([{action:'grant'}]); } finally { db.close(); }
  });
  it('does not automatically restore a revoked grant when the create request is replayed', () => {
    const created=task({id:'auto0001'});
    (store.createDirect as any)(created,undefined,ACTOR);
    let saved=store.personalRunAuthorization(APP,created.id)!;
    expect(saved.enabled).toBe(true);
    store.setPersonalRunAuthorization(APP,created.id,{enabled:false,taskKey:saved.taskKey,expectedRevision:saved.revision});
    saved=store.personalRunAuthorization(APP,created.id)!;
    (store.createDirect as any)(created,undefined,ACTOR);
    expect(store.personalRunAuthorization(APP,created.id)).toEqual(saved);
    expect(saved.enabled).toBe(false);
  });
  it('rolls back both task and default grant when its audit write fails', () => {
    const created=task({id:'auto0001'}),db=openDatabaseSyncOrThrow(join(root,'schedule-authority.sqlite'));
    try {
      db.exec(`CREATE TRIGGER fail_default_grant BEFORE INSERT ON schedule_personal_run_authorization_audit
        BEGIN SELECT RAISE(ABORT,'default_grant_audit_failed'); END;`);
      expect(()=>(store.createDirect as any)(created,undefined,ACTOR)).toThrow('default_grant_audit_failed');
      store.close(); store=ScheduleAuthorityStore.open(root);
      expect(store.getRecord(APP,created.id)).toBeUndefined();
      expect(db.prepare('SELECT task_id FROM schedule_personal_run_authorizations WHERE task_id=?').all(created.id)).toEqual([]);
      db.exec('DROP TRIGGER fail_default_grant;');
      (store.createDirect as any)(created,undefined,ACTOR);
      expect(store.personalRunAuthorization(APP,created.id)?.enabled).toBe(true);
    } finally {db.close();}
  });
  it.each([{...ACTOR,larkAppId:'cli_other'},{...ACTOR,openId:'ou_other',unionId:'on_other'}])
    ('rejects an invalid default creator grant without publishing the task: %j',actor=>{
      const created=task({id:'auto0001'});
      expect(()=>(store.createDirect as any)(created,undefined,actor)).toThrow();
      expect(store.getRecord(APP,created.id)).toBeUndefined();
    });
  it('starts disabled without borrowing the creator credential', () => {
    expect(snapshot()).toMatchObject({ enabled: false, revision: null });
    expect(store.getRecord(APP, 'personal01')).toMatchObject({ runScopes: [] });
    expect(store.getRecord(APP, 'personal01')!.credentialOpenId).toBeUndefined();
  });

  it('binds an explicit grant to the creator and persists it across restart', () => {
    change(true);
    expect(store.getRecord(APP, 'personal01')).toMatchObject({
      runScopes: ['bytedcli'], credentialOpenId: ACTOR.openId,
    });
    const saved = snapshot();
    expect(saved.enabled).toBe(true);
    expect(typeof saved.revision).toBe('string');
    store.close(); store = ScheduleAuthorityStore.open(root);
    expect(snapshot()).toEqual(saved);
    expect(store.getRecord(APP, 'personal01')!.runScopes).toEqual(['bytedcli']);
  });

  it('does not let JSON projection fields manufacture a personal grant', () => {
    const projection = { ...task(), id: 'forged01', runScopes: ['bytedcli'], credentialOpenId: 'ou_other' };
    store.initializeApp('cli_projection', [{ ...projection, larkAppId: 'cli_projection' }]);
    expect(store.getRecord('cli_projection', 'forged01')!.runScopes).toEqual([]);
    expect((store as any).personalRunAuthorization('cli_projection', 'forged01').enabled).toBe(false);
  });

  it.each([
    { ...ACTOR, openId: 'ou_other', unionId: 'on_other' },
    { ...ACTOR, larkAppId: 'cli_other' },
  ])('rejects a different or cross-app person: %j', actor => {
    expect(() => change(true, actor)).toThrow();
    expect(snapshot().enabled).toBe(false);
  });

  it('requires a verified creator or claimant instead of a bot owner fallback', () => {
    store.updateTask(APP, 'personal01', t => ({ ...t, ownerOpenId: undefined, ownerUnionId: undefined }));
    expect(() => change(true)).toThrow();
    expect(snapshot().enabled).toBe(false);
  });

  it('requires the claimant after a task has been claimed', () => {
    store.updateTask(APP, 'personal01', t => ({ ...t, runAsClaim: {
      openId: 'ou_claimant', unionId: 'on_claimant', larkAppId: APP, claimedAt: '2026-12-12T00:01:00Z',
    } }));
    expect(() => change(true)).toThrow();
    change(true, { larkAppId: APP, openId: 'ou_claimant', unionId: 'on_claimant' });
    expect(store.getRecord(APP, 'personal01')!.credentialOpenId).toBe('ou_claimant');
  });

  it.each([
    { prompt: 'deploy changes' }, { workingDir: '/other' }, { chatId: 'oc_other' },
    { ownerOpenId: 'ou_next', ownerUnionId: 'on_next' },
    { schedule: 'every 2h', parsed: { kind: 'interval', minutes: 120, display: 'every 2h' } },
    { preconditionRef: 'spc_changed' }, { model: 'other-model' }, { reasoningEffort: 'high' },
    { repeat: { times: 10, completed: 0 } }, { untilDone: { status: 'open', attempts: 0, deadline: '2026-12-20T00:00:00Z' } },
    { deliver: 'local' }, { silent: true }, { topicTitle: 'changed title' },
  ] as Partial<ScheduledTask>[])('invalidates a grant when execution authority changes: %j', patch => {
    change(true);
    const before = snapshot();
    store.updateTask(APP, 'personal01', t => ({ ...t, ...patch }));
    expect(snapshot().enabled).toBe(false);
    expect(store.getRecord(APP, 'personal01')!.runScopes).toEqual([]);
    expect(() => change(true, ACTOR, before)).toThrow();
  });

  it('retains authorization across runtime accounting, pause/resume, and renaming', () => {
    store.updateTask(APP, 'personal01', t => ({ ...t, repeat: { times: 10, completed: 0 },
      untilDone: { status: 'open', attempts: 0, deadline: '2026-12-20T00:00:00Z' } }));
    change(true);
    const saved = snapshot();
    store.updateTask(APP, 'personal01', t => ({ ...t, lastStatus: 'ok', name: 'renamed', nextRunAt: '2026-12-12T03:00:00Z',
      repeat: { ...t.repeat!, completed: 1 }, untilDone: { ...t.untilDone!, attempts: 1 } }));
    expect(snapshot()).toEqual(saved);
    store.updateTask(APP, 'personal01', t => ({ ...t, enabled: false, disabledReason: 'manual' }));
    expect(snapshot().enabled).toBe(true);
    store.updateTask(APP, 'personal01', t => ({ ...t, enabled: true, disabledReason: undefined }));
    expect(snapshot().enabled).toBe(true);
  });

  it('keeps identical saves idempotent and rejects a stale competing change', () => {
    const initial = snapshot();
    change(true);
    const enabled = snapshot();
    change(true);
    expect(snapshot()).toEqual(enabled);
    expect(() => change(false, ACTOR, initial)).toThrow();
    expect(snapshot().enabled).toBe(true);
  });

  it('does not revive frozen authority after revoke and reauthorize', () => {
    change(true);
    const frozen = store.getRecord(APP, 'personal01')!;
    change(false);
    expect(store.getRecord(APP, 'personal01')!.runScopes).toEqual([]);
    change(true);
    const current = store.getRecord(APP, 'personal01')!;
    expect(current.runScopes).toEqual(['bytedcli']);
    expect(() => assertScheduledAuthorityCurrent(frozen, current, {})).toThrow();
  });

  it('rolls back a grant when retiring existing background executions fails', () => {
    const db = openDatabaseSyncOrThrow(join(root, 'schedule-authority.sqlite'));
    try {
      db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json, revoked) VALUES (?, ?, ?, ?, '{}', 0)`)
        .run('11111111-1111-4111-8111-111111111111', APP, 'old-session', 'personal01');
      db.exec(`CREATE TRIGGER fail_background_revoke BEFORE UPDATE ON schedule_background_executions
        BEGIN SELECT RAISE(ABORT, 'test_revoke_failure'); END;`);
      expect(() => change(true)).toThrow('test_revoke_failure');
      expect(snapshot().enabled).toBe(false);
      expect(db.prepare('SELECT revoked FROM schedule_background_executions WHERE id=?').get('11111111-1111-4111-8111-111111111111'))
        .toEqual({ revoked: 0 });
    } finally { db.close(); }
  });

  it('clears a stored grant even when its task key no longer matches', () => {
    change(true);
    const db = openDatabaseSyncOrThrow(join(root, 'schedule-authority.sqlite'));
    try {
      db.prepare('UPDATE schedule_personal_run_authorizations SET task_key=?').run('sha256:' + 'f'.repeat(64));
      const previous = snapshot();
      expect(previous.enabled).toBe(false);
      change(false);
      expect(snapshot().revision).not.toBe(previous.revision);
      expect(db.prepare('SELECT enabled FROM schedule_personal_run_authorizations').get()).toEqual({ enabled: 0 });
    } finally { db.close(); }
  });

  it('retires background jobs on changes to the personally authorized work', () => {
    change(true);
    const db = openDatabaseSyncOrThrow(join(root, 'schedule-authority.sqlite'));
    try {
      db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json, revoked) VALUES (?, ?, ?, ?, '{}', 0)`)
        .run('11111111-1111-4111-8111-111111111111', APP, 'old-session', 'personal01');
      store.updateTask(APP, 'personal01', t => ({ ...t, model: 'new-model' }));
      expect(db.prepare('SELECT revoked FROM schedule_background_executions WHERE id=?').get('11111111-1111-4111-8111-111111111111')).toEqual({ revoked: 1 });
    } finally { db.close(); }
  });

  it('does not leave a reusable personal grant after rolling back an unpublished create', () => {
    change(true);
    expect(store.rollbackUnpublishedDirectCreate(APP, 'personal01')).toBe(true);
    store.createDirect(task());
    expect(snapshot().enabled).toBe(false);
    expect(store.getRecord(APP, 'personal01')!.runScopes).toEqual([]);
  });

  it('invalidates a grant when a fixed legacy thread is retargeted', () => {
    store.updateTask(APP, 'personal01', t => ({ ...t, executionPosition: undefined, scope: 'thread', rootMessageId: 'om_old' }));
    change(true);
    store.updateTask(APP, 'personal01', t => ({ ...t, rootMessageId: 'om_other' }));
    expect(snapshot().enabled).toBe(false);
  });

  it.each(['task', 'follow-active'])('retains consent when runtime updates a %s root', mode => {
    store.updateTask(APP, 'personal01', t => ({ ...t, executionPosition: mode === 'task' ? 'task' : 'topic',
      scope: 'thread', followActive: mode === 'follow-active', rootMessageId: 'om_old' }));
    change(true); const saved = snapshot();
    store.updateTask(APP, 'personal01', t => ({ ...t, rootMessageId: 'om_next' }));
    expect(snapshot()).toEqual(saved);
  });

  it.each([
    { patch: { ownerOpenId: undefined }, error: 'execution_open_id_unresolved' },
    { patch: { ownerAccess: 'talk' as const }, error: 'schedule_personal_auth_talker' },
  ])('rejects ineligible grants at the host-store boundary: $error', ({ patch, error }) => {
    store.updateTask(APP, 'personal01', t => ({ ...t, ...patch }));
    expect(() => change(true)).toThrow(error);
    expect(snapshot()).toMatchObject({ enabled: false, revision: null });
    expect(store.getRecord(APP, 'personal01')!.runScopes).toEqual([]);
  });
});
