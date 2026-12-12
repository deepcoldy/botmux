import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import * as personal from '../src/core/schedule-personal-run-authorization.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_personal_api';
const ACTOR = { larkAppId: APP, openId: 'ou_owner', unionId: 'on_owner' };
const TASK: ScheduledTask = { id: 'task001', name: 'query', schedule: 'every 1h',
  parsed: { kind: 'interval', minutes: 60, display: 'every 1h' }, prompt: 'query', workingDir: '/repo',
  chatId: 'oc_task', larkAppId: APP, enabled: true, createdAt: '2026-12-12T00:00:00Z',
  ownerOpenId: ACTOR.openId, ownerUnionId: ACTOR.unionId };
let root: string;
let store: ScheduleAuthorityStore;
let actor: any;
let policy: any;
let onResolve: (() => void) | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'personal-api-'));
  store = ScheduleAuthorityStore.open(root); store.initializeApp(APP, []); store.createDirect(TASK);
  actor = { ok: true, actor: ACTOR };
  policy = { enabled: true, capabilities: ['bytecloud'], tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor' };
  onResolve = undefined;
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
const deps = () => ({
  appId: APP,
  record: (id: string) => store.getRecord(APP, id),
  snapshot: (id: string) => store.personalRunAuthorization(APP, id),
  update: (id: string, input: any) => store.setPersonalRunAuthorization(APP, id, input),
  policy: () => policy,
  resolveActor: async () => { onResolve?.(); return actor; },
});
const view = () => (personal as any).readSchedulePersonalRunAuthorization('task001', deps());
const write = (input: unknown) => (personal as any).updateSchedulePersonalRunAuthorization('task001', input, deps());
const input = (enabled: boolean) => ({ ...store.personalRunAuthorization(APP, 'task001')!, enabled });

describe('authenticated scheduled personal authorization service', () => {
  it('projects usable mixed authorization, retained revocation, and no delegated entry',()=>{
    const record=store.getRecord(APP,'task001')!;
    expect((personal as any).schedulePersonalRunAuthorizationMode(record,policy)).toBe('mixed');
    expect((personal as any).schedulePersonalRunAuthorizationMode(record,{...policy,enabled:false})).toBeUndefined();
    const saved=store.personalRunAuthorization(APP,'task001')!;
    store.setPersonalRunAuthorization(APP,'task001',{enabled:true,actor:ACTOR,taskKey:saved.taskKey,expectedRevision:saved.revision});
    const granted=store.getRecord(APP,'task001')!;
    expect((personal as any).schedulePersonalRunAuthorizationMode(granted,{...policy,enabled:false})).toBe('revoke-only');
    expect((personal as any).schedulePersonalRunAuthorizationMode({...granted,kind:'delegated'},policy)).toBeUndefined();
    expect((personal as any).schedulePersonalRunAuthorizationMode(undefined,policy)).toBeUndefined();
  });
  it('projects safe status without exposing actor identifiers or credentials', async () => {
    const result = await view();
    expect(result).toMatchObject({ status: 200, body: { ok: true, authorization: { enabled: false, canEnable: true } } });
    expect(JSON.stringify(result)).not.toMatch(/ou_owner|on_owner|jwt|token|credentialOpenId/);
  });
  it('only enables the authenticated person who already runs the task', async () => {
    expect(await write(input(true))).toMatchObject({ status: 200, body: { ok: true, authorization: { enabled: true } } });
    expect(store.getRecord(APP, 'task001')!.credentialOpenId).toBe(ACTOR.openId);
  });
  it('requires a verified Dashboard person even for a holder of the management token', async () => {
    actor = { ok: false, reason: 'dashboard_person_required' };
    expect(await view()).toMatchObject({ body: { authorization: { canEnable: false, reason: 'dashboard_person_required' } } });
    expect(await write(input(true))).toMatchObject({ status: 403 });
    expect(store.getRecord(APP, 'task001')!.runScopes).toEqual([]);
  });
  it('rejects an operator who cannot manage this bot/chat', async () => {
    actor = { ok: false, reason: 'cannot_operate' };
    expect(await write(input(true))).toMatchObject({ status: 403 });
  });
  it('does not let another administrator choose the creator credential', async () => {
    actor = { ok: true, actor: { ...ACTOR, openId: 'ou_other', unionId: 'on_other' } };
    expect(await view()).toMatchObject({ body: { authorization: { canEnable: false, reason: 'different_execution_person' } } });
    expect(await write(input(true))).toMatchObject({ status: 403 });
  });
  it.each([
    { enabled: 'true' }, { enabled: true, credentialOpenId: 'ou_other' },
    { enabled: true, runScopes: ['bytedcli'] }, { enabled: true, actor: ACTOR },
    { enabled: true, revision: '-'.repeat(36) },
  ])('rejects malformed or caller-selected identity fields: %j', async patch => {
    expect(await write({ ...input(true), ...patch })).toMatchObject({ status: 400 });
    expect(store.personalRunAuthorization(APP, 'task001')!.enabled).toBe(false);
  });
  it('rejects a task edit during the awaited person lookup', async () => {
    const saved = input(true);
    onResolve = () => store.updateTask(APP, 'task001', t => ({ ...t, prompt: 'different work' }));
    expect(await write(saved)).toMatchObject({ status: 409 });
    expect(store.personalRunAuthorization(APP, 'task001')!.enabled).toBe(false);
  });
  it('rechecks execution mode after the awaited person lookup', async () => {
    onResolve = () => { policy = { ...policy, enabled: false }; };
    expect(await write(input(true))).toMatchObject({ status: 403 });
    expect(store.personalRunAuthorization(APP, 'task001')!.enabled).toBe(false);
  });
  it('allows an authenticated host manager to revoke without impersonating a person', async () => {
    await write(input(true));
    actor = { ok: false, reason: 'dashboard_person_required' };
    policy = { ...policy, enabled: false };
    expect(await write(input(false))).toMatchObject({ status: 200, body: { authorization: { enabled: false } } });
  });
  it('never creates an authorization for an unknown task', async () => {
    expect(await (personal as any).updateSchedulePersonalRunAuthorization('missing', input(true), deps()))
      .toMatchObject({ status: 404 });
  });
  it('does not extend delegated-task scopes through the ordinary task endpoint', async () => {
    const dependencies = deps();
    const delegated = { ...store.getRecord(APP, 'task001')!, kind: 'delegated' as const };
    dependencies.record = () => delegated;
    expect(await personal.readSchedulePersonalRunAuthorization('task001', dependencies))
      .toMatchObject({ body: { authorization: { canEnable: false, canDisable: false, reason: 'delegated_task' } } });
    expect(await personal.updateSchedulePersonalRunAuthorization('task001', input(true), dependencies)).toMatchObject({ status: 403 });
    expect(store.getRecord(APP, 'task001')!.runScopes).toEqual([]);
  });
  it('fails closed for a union-only execution person with a specific reason', async () => {
    store.updateTask(APP, 'task001', t => ({ ...t, ownerOpenId: undefined }));
    expect(await view()).toMatchObject({ body: { authorization: {
      enabled: false, canEnable: false, canDisable: false, reason: 'execution_open_id_unresolved',
    } } });
    expect(await write(input(true))).toMatchObject({ status: 403, body: { error: 'execution_open_id_unresolved' } });
    expect(store.personalRunAuthorization(APP, 'task001')).toMatchObject({ enabled: false, revision: null });
  });
  it('hides new grants for talk-only tasks but keeps legacy rows revocable', async () => {
    store.updateTask(APP, 'task001', t => ({ ...t, ownerAccess: 'talk' }));
    expect(personal.schedulePersonalRunAuthorizationMode(store.getRecord(APP, 'task001'), policy)).toBeUndefined();
    expect(await view()).toMatchObject({ body: { authorization: { canEnable: false, reason: 'talker_task' } } });
    expect(await write(input(true))).toMatchObject({ status: 403, body: { error: 'talker_task' } });

    // Reproduce a row written before the talker guard existed. It is not a
    // runnable grant anymore, but the manager can still retire its revision.
    store.updateTask(APP, 'task001', t => ({ ...t, ownerAccess: undefined }));
    await write(input(true));
    store.updateTask(APP, 'task001', t => ({ ...t, ownerAccess: 'talk' }));
    expect(store.personalRunAuthorization(APP, 'task001')).toMatchObject({ enabled: false });
    expect(personal.schedulePersonalRunAuthorizationMode(store.getRecord(APP, 'task001'), policy)).toBe('revoke-only');
    expect(await view()).toMatchObject({ body: { authorization: { canEnable: false, canDisable: true, reason: 'talker_task' } } });
    expect(await write(input(false))).toMatchObject({ status: 200, body: { authorization: { enabled: false, canDisable: false } } });
  });
});
