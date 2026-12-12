import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { ScheduleAuthorityStore, scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { readProcessStartIdentity, readLinuxBootIdentity } from '../src/utils/process-identity.js';
import { backgroundAuthorityKey } from '../src/core/background-execution-policy.js';
import { updateSchedulePersonalRunAuthorization } from '../src/core/schedule-personal-run-authorization.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import type { ScheduledTask } from '../src/types.js';
import { updateTaskWithOptionalPrecondition } from '../src/core/schedule-precondition-config.js';
import { activateSchedulePrecondition, resolveSchedulePrecondition, stageSchedulePrecondition } from '../src/services/schedule-precondition-store.js';

const APP = 'cli_independent_personal_review';
const ACTOR = { larkAppId: APP, openId: 'ou_creator', unionId: 'on_creator' };
const START = Date.parse('2026-12-12T00:00:00Z');
const policy = { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'],
  bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' } as const;
const operation = parseBytedcliOperation(['codebase', 'mr', 'create', '--repo', 'ns/repo', '--head', 'feature', '--base', 'master', '--title', 'test']);
let root: string, store: ScheduleAuthorityStore;
function task(): ScheduledTask { return { id: 'review01', name: 'query', schedule: 'every 1m',
  parsed: { kind: 'interval', minutes: 1, display: 'every 1m' }, prompt: 'query', workingDir: '/repo',
  chatId: 'oc_review', scope: 'chat', executionPosition: 'top-level', larkAppId: APP, enabled: true,
  createdAt: new Date(START).toISOString(), nextRunAt: new Date(START).toISOString(),
  ownerOpenId: ACTOR.openId, ownerUnionId: ACTOR.unionId }; }
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(START);
  root = mkdtempSync(join(tmpdir(), 'independent-personal-review-'));
  config.session.dataDir = root; scheduleStore.setScheduleScope(APP);
  store = ScheduleAuthorityStore.open(root); store.initializeApp(APP, []); store.createDirect(task());
  scheduler.setScheduleAuthorityStore(store); scheduler.setOwnerFilter(APP, true);
});
afterEach(() => {
  scheduler.stopScheduler(); scheduler.setScheduleAuthorityStore(null); scheduler.setExecuteCallback(undefined as any);
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  store.close(); rmSync(root, { recursive: true, force: true });
});
const snapshot = () => store.personalRunAuthorization(APP, 'review01')!;
function change(enabled: boolean) { const saved = snapshot(); return store.setPersonalRunAuthorization(APP, 'review01',
  { enabled, actor: ACTOR, taskKey: saved.taskKey, expectedRevision: saved.revision }); }
function reopen() { store.close(); store = ScheduleAuthorityStore.open(root); scheduler.setScheduleAuthorityStore(store); }
function gate() { let release!: () => void; const wait = new Promise<void>(r => release = r); return { release, wait }; }
function api(resolveActor: () => Promise<any>) { return { appId: APP, record: (id: string) => store.getRecord(APP, id),
  snapshot: (id: string) => store.personalRunAuthorization(APP, id), update: (id: string, input: any) => store.setPersonalRunAuthorization(APP, id, input),
  policy: () => policy as any, resolveActor }; }
function broker(wait = Promise.resolve()) {
  const procStart = readProcessStartIdentity(process.pid)!;
  const turn = 'schedule:review01:12345678-1234-1234-1234-123456789abc';
  const ds: any = { session: { sessionId: 's-review', status: 'active', backendType: 'pty' }, larkAppId: APP,
    chatId: 'oc_review', workerGeneration: 7, worker: { pid: process.pid, killed: false },
    localProcessAttestation: { backendType: 'pty', workerGeneration: 7, cliPid: process.pid, cliProcStart: procStart },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: turn, identityTurnId: turn,
      preexistingProcessIdentities: [`${process.pid}:${procStart}`] } };
  let lookups = 0;
  const deps: BytedcliAuthorityDependencies = { daemonBootId: 'boot', dataDir: root, findSession: id => id === 's-review' ? ds : undefined,
    policy: () => policy as any, contains: () => true, canTalk: () => true,
    identity: async (_app, id) => { lookups++; await wait; return { openId: id, type: 'user', email: 'a@example.com' }; },
    unionIdentity: async () => undefined, schedule: (app, id) => store.getRecord(app, id), authEpoch: () => 0, bindingKey: () => 'binding' };
  return { ds, lookups: () => lookups, resolve: (op = operation) => resolveBytedcliAuthority(deps, 's-review', { pid: process.pid, procStart }, op) };
}

describe('independent persistence and timing attacks', () => {
  it('uses default creator authorization for actor commands while machine reads still omit the actor',async()=>{
    store.rollbackUnpublishedDirectCreate(APP,'review01');
    store.createDirect(task(),undefined,ACTOR);
    const b=broker();
    const machine=await b.resolve(parseBytedcliOperation(['codebase','repo','list']));
    expect(machine).toMatchObject({ok:true});
    if(machine.ok)expect(machine.authority.actor).toBeUndefined();
    expect(b.lookups()).toBe(0);
    expect(await b.resolve()).toMatchObject({ok:true,authority:{actor:{credentialOpenId:ACTOR.openId}}});
    expect(b.lookups()).toBe(1);
  });
  it('only explicit grant enables real broker actor; machine read does not lookup the actor', async () => {
    const b = broker();
    expect(await b.resolve()).toMatchObject({ ok: false, errorCode: 'actor_required' });
    expect(b.lookups()).toBe(0);
    const machine = await b.resolve(parseBytedcliOperation(['codebase', 'repo', 'list']));
    expect(machine.ok).toBe(true); if (machine.ok) expect(machine.authority.actor).toBeUndefined();
    expect(b.lookups()).toBe(0);
    change(true);
    const actor = await b.resolve();
    expect(actor).toMatchObject({ ok: true, authority: { actor: { credentialOpenId: ACTOR.openId } } });
    expect(b.lookups()).toBe(1);
    change(false); change(true);
    if (actor.ok) expect(await actor.authority.recheck()).toBe('delegation_revoked');
    expect((await b.resolve()).ok).toBe(true);
  });
  it('does not restore consent after editing work and then restoring the old work', () => {
    change(true); const before = snapshot();
    store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'changed' }));
    store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'query' })); reopen();
    expect(snapshot().enabled).toBe(false); expect(snapshot().revision).not.toBe(before.revision);
  });
  it('rejects a broker actor lookup when the task is edited before it resolves', async () => {
    change(true); const hold = gate(), b = broker(hold.wait), pending = b.resolve();
    await vi.advanceTimersByTimeAsync(0); expect(b.lookups()).toBe(1);
    store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'changed' })); hold.release();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'delegation_revoked' });
  });
  it('rejects a stale grant while actor lookup overlaps manual revoke and re-grant', async () => {
    change(true); const saved = snapshot(), hold = gate();
    const pending = updateSchedulePersonalRunAuthorization('review01', saved, api(async () => { await hold.wait; return { ok: true, actor: ACTOR }; }));
    await vi.advanceTimersByTimeAsync(0); change(false); change(true); hold.release();
    expect(await pending).toMatchObject({ status: 409 }); expect(snapshot().enabled).toBe(true);
  });
  it('rejects a grant after an edit and after task deletion during actor lookup', async () => {
    for (const intervention of ['edit', 'delete']) {
      const saved = { ...snapshot(), enabled: true }, hold = gate();
      const pending = updateSchedulePersonalRunAuthorization('review01', saved, api(async () => { await hold.wait; return { ok: true, actor: ACTOR }; }));
      await vi.advanceTimersByTimeAsync(0);
      if (intervention === 'edit') store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'changed work' })); else store.revoke(APP, 'review01');
      hold.release(); expect(await pending).toMatchObject({ status: intervention === 'edit' ? 409 : 404 });
      expect(store.getRecord(APP, 'review01')!.runScopes).toEqual([]);
    }
  });
  it('keeps a paused task paused while a pending explicit grant finishes and after restart', async () => {
    const saved = { ...snapshot(), enabled: true }, hold = gate();
    const pending = updateSchedulePersonalRunAuthorization('review01', saved, api(async () => { await hold.wait; return { ok: true, actor: ACTOR }; }));
    store.updateTask(APP, 'review01', t => ({ ...t, enabled: false, disabledReason: 'manual' })); hold.release();
    expect(await pending).toMatchObject({ status: 200 }); reopen();
    expect(store.getRecord(APP, 'review01')).toMatchObject({ state: 'paused', task: { enabled: false } });
    expect(snapshot().enabled).toBe(true);
  });
  it.each(['grant', 'invalidate', 'revoke'] as const)('rolls all writes back on audit failure and recovers after restart: %s', action => {
    if (action !== 'grant') change(true); const before = snapshot(), previous = store.getRecord(APP, 'review01')!;
    const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    db.exec("CREATE TRIGGER audit_fault BEFORE INSERT ON schedule_personal_run_authorization_audit BEGIN SELECT RAISE(ABORT, 'injected_audit_failure'); END;");
    expect(() => action === 'grant' ? change(true) : action === 'invalidate' ? store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'changed' })) : store.revoke(APP, 'review01'))
      .toThrow('injected_audit_failure');
    reopen(); expect(snapshot()).toEqual(before); expect(store.getRecord(APP, 'review01')).toEqual(previous);
    db.exec('DROP TRIGGER audit_fault;'); db.close();
    if (action === 'grant') { change(true); expect(snapshot().enabled).toBe(true); }
    else if (action === 'invalidate') { store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'changed' })); expect(snapshot().enabled).toBe(false); }
    else { expect(store.revoke(APP, 'review01')).toBe(true); expect(snapshot()).toBeUndefined(); }
  });
  it('rolls back invalidation if the following canonical task write fails', () => {
    change(true); const before = snapshot();
    const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    db.exec("CREATE TRIGGER task_fault BEFORE UPDATE ON schedule_authority_tasks BEGIN SELECT RAISE(ABORT, 'injected_task_failure'); END;");
    expect(() => store.updateTask(APP, 'review01', t => ({ ...t, prompt: 'changed' }))).toThrow('injected_task_failure');
    reopen(); expect(snapshot()).toEqual(before); expect(store.getRecord(APP, 'review01')!.task.prompt).toBe('query');
    db.exec('DROP TRIGGER task_fault;'); db.close();
  });
  it('does not resurrect a live background root on revoke/re-grant or pause/resume after restart', () => {
    change(true);
    const t = store.getRecord(APP, 'review01')!.task;
    store.registerBackgroundExecution({ id: '12345678-1234-1234-1234-123456789abc', appId: APP, sessionId: 's-bg', taskId: t.id,
      turnId: 'schedule:review01:12345678-1234-1234-1234-123456789abc', root: { pid: process.pid, procStart: readProcessStartIdentity(process.pid)! },
      bootId: readLinuxBootIdentity()!, uid: process.getuid!(), openId: ACTOR.openId, unionId: ACTOR.unionId, authEpoch: 0,
      authorityKey: backgroundAuthorityKey(t), credentialPolicyKey: 'policy', expiresAt: Date.now() + 3600_000 });
    expect(store.backgroundExecutions(APP, 's-bg')).toHaveLength(1); change(false); change(true); reopen();
    expect(store.backgroundExecutions(APP, 's-bg')).toEqual([]);
    store.updateTask(APP, 'review01', t => ({ ...t, enabled: false, disabledReason: 'manual' }));
    store.updateTask(APP, 'review01', t => ({ ...t, enabled: true, disabledReason: undefined })); reopen();
    expect(store.backgroundExecutions(APP, 's-bg')).toEqual([]); expect(snapshot().enabled).toBe(true);
  });
  it('rejects awaited broker lookup after revoke/re-grant even with multiple regular ticks in its wait', async () => {
    change(true); const hold = gate(), b = broker(hold.wait); let calls = 0, outcome: any;
    const finished = gate();
    scheduler.setExecuteCallback(async () => { calls++; outcome = await b.resolve(); finished.release(); }); scheduler.startScheduler();
    await scheduler.runSchedulerTickNow(); await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toBe(1); expect(b.lookups()).toBe(1);
    change(false); change(true); hold.release(); await finished.wait;
    expect(outcome).toMatchObject({ ok: false, errorCode: 'delegation_revoked' }); expect(snapshot().enabled).toBe(true);
    await vi.waitFor(() => expect(store.getRecord(APP, 'review01')!.task.runStats?.dispatched).toBe(1), { interval: 10 });
  });
  it('refuses a broker lookup while the human pause is still in force', async () => {
    change(true); const hold = gate(), b = broker(hold.wait), pending = b.resolve();
    await vi.advanceTimersByTimeAsync(0); expect(b.lookups()).toBe(1);
    store.updateTask(APP, 'review01', t => ({ ...t, enabled: false, disabledReason: 'manual' })); hold.release();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'delegation_revoked' });
  });
  it.each([false, true])('invalidates consent and background roots when a precondition toggles from %s', initial => {
    const staged = stageSchedulePrecondition(APP, 'review01', { enabled: initial,
      source: { kind: 'inline', script: "printf '1'; printf 'dynamic instructions' >&3" } });
    store.updateTask(APP, 'review01', t => ({ ...t, workingDir: root, preconditionRef: staged.preconditionRef }));
    activateSchedulePrecondition(store.getRecord(APP, 'review01')!.task, APP);
    change(true);
    const before = snapshot();
    const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    try {
      db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json, revoked) VALUES (?, ?, ?, ?, '{}', 0)`)
        .run('11111111-1111-4111-8111-111111111111', APP, 's-toggle', 'review01');
      const result = updateTaskWithOptionalPrecondition('review01', {}, APP,
        { action: 'set-enabled', enabled: !initial });
      expect(result).toMatchObject({ ok: true, preconditionEnabled: !initial });
      expect(resolveSchedulePrecondition(store.getRecord(APP, 'review01')!.task, APP))
        .toMatchObject({ kind: 'configured', enabled: !initial });
      expect(snapshot()).toMatchObject({ enabled: false });
      expect(snapshot().revision).not.toBe(before.revision);
      expect(db.prepare('SELECT revoked FROM schedule_background_executions WHERE id=?')
        .get('11111111-1111-4111-8111-111111111111')).toEqual({ revoked: 1 });
    } finally { db.close(); }
  });
  it('restores the sidecar and preserves consent when toggle invalidation fails', () => {
    const staged = stageSchedulePrecondition(APP, 'review01', { enabled: false,
      source: { kind: 'inline', script: "printf '1'" } });
    store.updateTask(APP, 'review01', t => ({ ...t, workingDir: root, preconditionRef: staged.preconditionRef }));
    activateSchedulePrecondition(store.getRecord(APP, 'review01')!.task, APP);
    change(true);
    const before = snapshot();
    const db = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    try {
      db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json, revoked) VALUES (?, ?, ?, ?, '{}', 0)`)
        .run('11111111-1111-4111-8111-111111111111', APP, 's-toggle-fault', 'review01');
      db.exec("CREATE TRIGGER audit_fault BEFORE INSERT ON schedule_personal_run_authorization_audit BEGIN SELECT RAISE(ABORT, 'injected_audit_failure'); END;");
      expect(() => updateTaskWithOptionalPrecondition('review01', {}, APP,
        { action: 'set-enabled', enabled: true })).toThrow('injected_audit_failure');
      expect(resolveSchedulePrecondition(store.getRecord(APP, 'review01')!.task, APP))
        .toMatchObject({ kind: 'configured', enabled: false });
      expect(snapshot()).toEqual(before);
      expect(db.prepare('SELECT revoked FROM schedule_background_executions WHERE id=?')
        .get('11111111-1111-4111-8111-111111111111')).toEqual({ revoked: 0 });
    } finally { db.close(); }
  });
  it('preserves delegated precondition toggles without invoking personal-grant invalidation', () => {
    const staged = stageSchedulePrecondition(APP, 'delegated01', { enabled: false,
      source: { kind: 'inline', script: "printf '1'" } });
    const delegated = { ...task(), id: 'delegated01', workingDir: root,
      ownerOpenId: undefined, ownerUnionId: undefined, preconditionRef: staged.preconditionRef };
    const committed = store.commitDelegated({ appId: APP, grantId: 'grant-toggle', requestHash: 'request-toggle',
      task: delegated, control: { openId: ACTOR.openId, unionId: ACTOR.unionId },
      sourceMessageId: 'om_toggle', sourceSessionId: 's-toggle', targetTurnId: 'turn-toggle', targetGeneration: 1, maxTasksPerTurn: 1 });
    expect(committed).toMatchObject({ ok: true });
    activateSchedulePrecondition(delegated, APP);
    for (const enabled of [true, false]) {
      expect(updateTaskWithOptionalPrecondition('delegated01', {}, APP,
        { action: 'set-enabled', enabled })).toMatchObject({ ok: true, preconditionEnabled: enabled });
      expect(resolveSchedulePrecondition(store.getRecord(APP, 'delegated01')!.task, APP))
        .toMatchObject({ kind: 'configured', enabled });
    }
    expect(store.getRecord(APP, 'delegated01')).toMatchObject({ kind: 'delegated', runScopes: [] });
  });
});
