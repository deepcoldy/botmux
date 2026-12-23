import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import {
  __setScheduleStoreBeforeRenameTestHook,
  createTask as createStoredTask,
  effectiveScheduleChatIds,
  setScheduleScope,
  getTask,
  listTasks,
  updateTask as updateStoredTask,
} from '../src/services/schedule-store.js';
import {
  activateSchedulePrecondition,
  rebindSchedulePreconditionForRuntimeRoot,
  resolveSchedulePrecondition,
  schedulePreconditionPath,
  schedulePreconditionRoot,
  schedulePreconditionTrustedFilesRoot,
  stageSchedulePrecondition,
} from '../src/services/schedule-precondition-store.js';
import {
  bindRuntimeTaskRootMessageId,
  completeRuntimeTaskRootSession,
  getRuntimeTask,
  getRuntimeTaskRootAwaitingSession,
  repairAuthoritativePreconditionBindings,
  setScheduleAuthorityStore,
  updateRuntimeTaskState,
} from '../src/core/scheduler.js';
import { ScheduleAuthorityStore, scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import {
  createTaskWithOptionalPrecondition,
  removeTaskWithPrecondition,
  toggleTaskDeliveryWithPrecondition,
  updateTaskWithOptionalPrecondition,
} from '../src/core/schedule-precondition-config.js';
import { executeScheduledTaskWithPrecondition } from '../src/services/schedule-precondition-gate.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';

const APP_ID = 'cli_precondition_config_test';
let tempDir: string;
let previousDataDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-schedule-precondition-config-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = join(tempDir, 'data');
  setScheduleScope(APP_ID);
});

afterEach(() => {
  __setScheduleStoreBeforeRenameTestHook(undefined);
  config.session.dataDir = previousDataDir;
  setScheduleScope('cli_ipc_test_bot001');
  rmSync(tempDir, { recursive: true, force: true });
});

function createParams(name = 'guarded') {
  return {
    name,
    schedule: 'every 1h',
    prompt: 'run the model',
    workingDir: tempDir,
    chatId: 'oc_precondition_test',
    larkAppId: APP_ID,
    owner: { kind: 'ownerless' as const },
  };
}

function createLegacySixChatTask() {
  const chatIds = ['oc_one', 'oc_two', 'oc_three', 'oc_four', 'oc_five', 'oc_six'];
  return createStoredTask({
    ...createParams('legacy six chats'),
    parsed: { kind: 'interval', minutes: 60, display: 'every hour' },
    executionPosition: 'top-level',
    chatId: chatIds[0],
    chatIds,
  });
}

function createLegacyFileTask(path: string, enabled = true, label = 'legacy_file') {
  const id = `${label}_${enabled ? 'enabled' : 'disabled'}`;
  const staged = stageSchedulePrecondition(APP_ID, id, {
    enabled,
    source: { kind: 'file', path },
  });
  const task = createStoredTask({
    ...createParams('legacy file'),
    id,
    parsed: { kind: 'interval', minutes: 60, display: 'every hour' },
    preconditionRef: staged.preconditionRef,
  });
  activateSchedulePrecondition(task, APP_ID);
  return task;
}

function createLegacyRelativeFileTask(enabled = true) {
  return createLegacyFileTask(
    'scripts/legacy-guard.sh',
    enabled,
    'legacy_relative',
  );
}

describe('trusted schedule precondition configuration', () => {
  it('keeps default personal authorization bound through protected precondition creation',()=>{
    const authority=ScheduleAuthorityStore.open(config.session.dataDir);
    authority.initializeApp(APP_ID,[]);setScheduleAuthorityStore(authority);
    const actor={larkAppId:APP_ID,openId:'ou_creator',unionId:'on_creator'};
    try {
      const created=createTaskWithOptionalPrecondition({...createParams(),owner:{kind:'human',openId:actor.openId,unionId:actor.unionId}},
        APP_ID,'printf 1',{personalRunAuthorizationActor:actor});
      expect(authority.getRecord(APP_ID,created.id)).toMatchObject({runScopes:['bytedcli'],credentialOpenId:actor.openId});
      expect(resolveSchedulePrecondition(created,APP_ID)).toMatchObject({kind:'configured'});
    } finally {setScheduleAuthorityStore(null);authority.close();}
  });
  it('removes an automatically authorized task when its protected activation fails after publication',()=>{
    const authority=ScheduleAuthorityStore.open(config.session.dataDir);
    authority.initializeApp(APP_ID,[]);setScheduleAuthorityStore(authority);
    const actor={larkAppId:APP_ID,openId:'ou_creator',unionId:'on_creator'};
    try {
      __setScheduleStoreBeforeRenameTestHook(()=>{
        const created=authority.listRecords(APP_ID)[0]?.task;
        if(created)rmSync(schedulePreconditionPath(APP_ID,created.id),{force:true});
      });
      expect(()=>createTaskWithOptionalPrecondition({...createParams(),owner:{kind:'human',openId:actor.openId,unionId:actor.unionId}},
        APP_ID,'printf 1',{personalRunAuthorizationActor:actor})).toThrow('sidecar_missing');
      expect(authority.listRecords(APP_ID)).toEqual([]);
      const db=openDatabaseSyncOrThrow(scheduleAuthorityDbPath(config.session.dataDir));
      try {expect(db.prepare('SELECT task_id FROM schedule_personal_run_authorizations').all()).toEqual([]);} finally {db.close();}
    } finally {__setScheduleStoreBeforeRenameTestHook(undefined);setScheduleAuthorityStore(null);authority.close();}
  });
  it('leaves the legacy create path untouched when no script is configured', () => {
    const task = createTaskWithOptionalPrecondition(createParams('legacy'), APP_ID);

    expect(task.preconditionRef).toBeUndefined();
    expect(resolveSchedulePrecondition(task, APP_ID)).toEqual({ kind: 'none' });
    expect(existsSync(schedulePreconditionRoot())).toBe(false);
  });

  it('normalizes multi-chat create and rejects retained-topic fan-out', () => {
    const task = createTaskWithOptionalPrecondition({
      ...createParams('fan out'),
      chatIds: ['oc_primary', 'oc_secondary', 'oc_primary'],
      executionPosition: 'top-level',
    }, APP_ID);
    expect(task).toMatchObject({
      chatId: 'oc_primary',
      chatIds: ['oc_primary', 'oc_secondary'],
    });

    expect(() => createTaskWithOptionalPrecondition({
      ...createParams('invalid topic fan out'),
      chatIds: ['oc_primary', 'oc_secondary'],
      executionPosition: 'topic',
      rootMessageId: 'om_topic',
    }, APP_ID)).toThrow('multiple_chats_topic_unsupported');
    expect(listTasks(APP_ID)).toHaveLength(1);
  });

  it.each([undefined, 'printf 1'])('limits new tasks to five unique chats with condition %j', (condition) => {
    const chatIds = ['oc_one', 'oc_two', 'oc_three', 'oc_four', 'oc_five'];
    expect(() => createTaskWithOptionalPrecondition({
      ...createParams(), chatIds: [...chatIds, 'oc_six'],
    }, APP_ID, condition)).toThrow('too_many_target_chats');
    expect(listTasks(APP_ID)).toEqual([]);
    expect(existsSync(schedulePreconditionRoot())).toBe(false);

    const created = createTaskWithOptionalPrecondition({
      ...createParams(), chatIds: [...chatIds, ' oc_one '],
    }, APP_ID, condition);
    expect(created.chatIds).toEqual(chatIds);
  });

  it('rejects oversized target changes before touching the task or protected source', () => {
    const created = createTaskWithOptionalPrecondition(createParams(), APP_ID, 'printf 1');
    const path = schedulePreconditionPath(APP_ID, created.id);
    const sourceBefore = readFileSync(path, 'utf8');
    const events: DashboardEvent[] = [];
    const unsubscribe = dashboardEventBus.subscribe(event => events.push(event));
    try {
      expect(updateTaskWithOptionalPrecondition(created.id, {
        name: 'must not change',
        chatIds: ['oc_one', 'oc_two', 'oc_three', 'oc_four', 'oc_five', 'oc_six'],
      }, APP_ID, 'printf 0')).toEqual({ ok: false, error: 'too_many_target_chats' });
    } finally {
      unsubscribe();
    }
    expect(getTask(created.id, APP_ID)).toEqual(created);
    expect(readFileSync(path, 'utf8')).toBe(sourceBefore);
    expect(events).toEqual([]);
  });

  it('preserves unchanged legacy six-chat bindings and permits reducing them to five', () => {
    const created = createLegacySixChatTask();
    const original = created.chatIds!;
    expect(updateTaskWithOptionalPrecondition(created.id, {
      name: 'renamed legacy', chatIds: [...original],
    }, APP_ID, 'printf 1')).toMatchObject({ ok: true });
    updateStoredTask(created.id, { lastStatus: 'skipped' }, APP_ID);
    expect(effectiveScheduleChatIds(getTask(created.id, APP_ID)!)).toEqual(original);
    expect(getTask(created.id, APP_ID)).toMatchObject({
      name: 'renamed legacy', enabled: true, lastStatus: 'skipped',
    });
    expect(updateTaskWithOptionalPrecondition(created.id, {
      chatIds: [...original].reverse(),
    }, APP_ID)).toEqual({ ok: false, error: 'too_many_target_chats' });
    expect(updateTaskWithOptionalPrecondition(created.id, {
      chatIds: [...original.slice(0, 5), 'oc_other'],
    }, APP_ID)).toEqual({ ok: false, error: 'too_many_target_chats' });

    expect(updateTaskWithOptionalPrecondition(created.id, {
      chatIds: original.slice(0, 5),
    }, APP_ID)).toMatchObject({ ok: true });
    expect(getTask(created.id, APP_ID)?.chatIds).toEqual(original.slice(0, 5));
    expect(resolveSchedulePrecondition(getTask(created.id, APP_ID)!, APP_ID)).toMatchObject({
      kind: 'configured', source: { kind: 'inline', script: 'printf 1' },
    });
  });

  it('restores a legacy six-chat binding if a five-chat compound update fails', () => {
    const legacy = createLegacySixChatTask();
    const created = updateTaskWithOptionalPrecondition(legacy.id, {}, APP_ID, 'printf 1').task!;
    const path = schedulePreconditionPath(APP_ID, created.id);
    const events: DashboardEvent[] = [];
    const unsubscribe = dashboardEventBus.subscribe(event => events.push(event));
    __setScheduleStoreBeforeRenameTestHook(() => {
      __setScheduleStoreBeforeRenameTestHook(undefined);
      rmSync(path, { force: true });
    });
    try {
      expect(() => updateTaskWithOptionalPrecondition(created.id, {
        chatIds: created.chatIds!.slice(0, 5),
      }, APP_ID, 'printf 0')).toThrow('staged protected record is missing');
    } finally {
      unsubscribe();
      __setScheduleStoreBeforeRenameTestHook(undefined);
    }
    expect(getTask(created.id, APP_ID)?.chatIds).toEqual(created.chatIds);
    expect(events.filter(event => event.type === 'schedule.updated')).toEqual([]);
  });

  it('restores the whole route-derived cluster when a private resultDelivery update fails rebind', () => {
    const created = createTaskWithOptionalPrecondition(createParams('route rollback'), APP_ID, 'printf 1');
    const before = getTask(created.id, APP_ID)!;
    const path = schedulePreconditionPath(APP_ID, created.id);
    __setScheduleStoreBeforeRenameTestHook(() => {
      __setScheduleStoreBeforeRenameTestHook(undefined);
      rmSync(path, { force: true });
    });
    try {
      expect(() => updateTaskWithOptionalPrecondition(created.id, {
        resultDelivery: { users: ['ou_new'], chats: [], position: 'task' },
      }, APP_ID, 'printf 0')).toThrow('staged protected record is missing');
    } finally {
      __setScheduleStoreBeforeRenameTestHook(undefined);
    }
    const after = getTask(created.id, APP_ID)!;
    expect(after.chatId).toBe(before.chatId);
    expect(after.chatIds).toEqual(before.chatIds);
    expect(after.executionPosition).toBe(before.executionPosition);
    expect(after.scope).toBe(before.scope);
    expect(after.topicTitle).toBe(before.topicTitle);
    expect(after.resultDelivery).toBeUndefined();
  });

  it('creates, rebinds, replaces, and explicitly clears a protected script', () => {
    const created = createTaskWithOptionalPrecondition(
      createParams(),
      APP_ID,
      'printf 1',
    );
    expect(created.preconditionRef).toMatch(/^spc_/);
    expect(resolveSchedulePrecondition(created, APP_ID)).toEqual({
      kind: 'configured',
      enabled: true,
      source: { kind: 'inline', script: 'printf 1' },
    });

    const ordinaryEdit = updateTaskWithOptionalPrecondition(
      created.id,
      { prompt: 'changed model prompt' },
      APP_ID,
      undefined,
    );
    expect(ordinaryEdit).toMatchObject({ ok: true, hasPrecondition: true });
    expect(resolveSchedulePrecondition(ordinaryEdit.task!, APP_ID)).toEqual({
      kind: 'configured',
      enabled: true,
      source: { kind: 'inline', script: 'printf 1' },
    });

    const replacement = updateTaskWithOptionalPrecondition(
      created.id,
      {},
      APP_ID,
      'printf 0',
    );
    expect(replacement).toMatchObject({ ok: true, hasPrecondition: true });
    expect(resolveSchedulePrecondition(replacement.task!, APP_ID)).toEqual({
      kind: 'configured',
      enabled: true,
      source: { kind: 'inline', script: 'printf 0' },
    });

    const cleared = updateTaskWithOptionalPrecondition(
      created.id,
      {},
      APP_ID,
      null,
    );
    expect(cleared).toMatchObject({ ok: true, hasPrecondition: false });
    expect(cleared.task?.preconditionRef).toBeUndefined();
    expect(resolveSchedulePrecondition(cleared.task!, APP_ID)).toEqual({ kind: 'none' });
  });

  it('keeps disabled live-file configuration across edits and legacy replacement', () => {
    const filePath = join(
      schedulePreconditionTrustedFilesRoot(),
      'nested',
      'does-not-need-to-exist-yet.sh',
    );
    const created = createTaskWithOptionalPrecondition(
      createParams('file guard'),
      APP_ID,
      {
        enabled: false,
        source: { kind: 'file', path: filePath },
      },
    );
    expect(resolveSchedulePrecondition(created, APP_ID)).toEqual({
      kind: 'configured',
      enabled: false,
      source: { kind: 'file', path: filePath },
    });

    const kept = updateTaskWithOptionalPrecondition(
      created.id,
      { prompt: 'changed while disabled' },
      APP_ID,
      { action: 'keep' },
    );
    expect(kept).toMatchObject({
      ok: true,
      hasPrecondition: true,
      preconditionEnabled: false,
      preconditionSourceKind: 'file',
    });

    const legacyReplacement = updateTaskWithOptionalPrecondition(
      created.id,
      {},
      APP_ID,
      'printf 1',
    );
    expect(resolveSchedulePrecondition(legacyReplacement.task!, APP_ID)).toEqual({
      kind: 'configured',
      enabled: false,
      source: { kind: 'inline', script: 'printf 1' },
    });
    expect(schedulePreconditionTrustedFilesRoot()).toBe(join(
      config.session.dataDir,
      'schedule-preconditions',
      'trusted-files',
    ));
    expect(existsSync(schedulePreconditionTrustedFilesRoot())).toBe(true);
  });

  it('rejects relative file paths on create and replace before changing durable state', () => {
    expect(() => createTaskWithOptionalPrecondition(
      createParams('relative create'),
      APP_ID,
      { enabled: false, source: { kind: 'file', path: 'scripts/guard.sh' } },
    )).toThrow('Scheduled task precondition file path must be absolute');
    expect(listTasks(APP_ID)).toEqual([]);
    expect(existsSync(schedulePreconditionRoot())).toBe(false);

    const created = createTaskWithOptionalPrecondition(createParams('inline before replace'), APP_ID, 'printf 1');
    const before = getTask(created.id, APP_ID);
    expect(() => updateTaskWithOptionalPrecondition(
      created.id,
      { prompt: 'must not change' },
      APP_ID,
      { action: 'replace', source: { kind: 'file', path: './guard.sh' } },
    )).toThrow('Scheduled task precondition file path must be absolute');
    expect(getTask(created.id, APP_ID)).toEqual(before);
    expect(resolveSchedulePrecondition(created, APP_ID)).toMatchObject({
      kind: 'configured',
      source: { kind: 'inline', script: 'printf 1' },
    });
  });

  it('fails legacy relative files closed at runtime while keeping them manageable', async () => {
    const legacy = createLegacyRelativeFileTask(true);
    expect(resolveSchedulePrecondition(legacy, APP_ID)).toEqual({
      kind: 'configured',
      enabled: true,
      source: { kind: 'file', path: 'scripts/legacy-guard.sh' },
    });
    const blockedContinuation = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      legacy,
      APP_ID,
      blockedContinuation,
    )).rejects.toMatchObject({ code: 'invalid_path' });
    expect(blockedContinuation).not.toHaveBeenCalled();

    const disabled = updateTaskWithOptionalPrecondition(
      legacy.id,
      { prompt: 'edited while keeping the legacy source' },
      APP_ID,
      { action: 'set-enabled', enabled: false },
    );
    expect(disabled).toMatchObject({ ok: true, preconditionEnabled: false });
    const disabledContinuation = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      disabled.task!,
      APP_ID,
      disabledContinuation,
    )).resolves.toBe('executed');
    expect(disabledContinuation).toHaveBeenCalledOnce();
    expect(updateTaskWithOptionalPrecondition(
      legacy.id,
      { name: 'ordinary keep remains allowed' },
      APP_ID,
      { action: 'keep' },
    )).toMatchObject({ ok: true });

    expect(() => updateTaskWithOptionalPrecondition(
      legacy.id,
      { prompt: 'must not be written by rejected re-enable' },
      APP_ID,
      { action: 'set-enabled', enabled: true },
    )).toThrow('Scheduled task precondition file path must be absolute');
    expect(getTask(legacy.id, APP_ID)).toMatchObject({
      name: 'ordinary keep remains allowed',
      prompt: 'edited while keeping the legacy source',
    });
    expect(resolveSchedulePrecondition(getTask(legacy.id, APP_ID)!, APP_ID)).toMatchObject({
      kind: 'configured', enabled: false,
    });

    const cleared = updateTaskWithOptionalPrecondition(
      legacy.id,
      {},
      APP_ID,
      { action: 'clear' },
    );
    expect(cleared).toMatchObject({ ok: true, hasPrecondition: false });
  });

  it('rejects absolute paths outside the trusted root on create, replace, re-enable, and runtime', async () => {
    const outsidePath = join(tempDir, 'outside-guard.sh');
    writeFileSync(outsidePath, 'printf 1');

    expect(() => createTaskWithOptionalPrecondition(
      createParams('outside create'),
      APP_ID,
      { enabled: false, source: { kind: 'file', path: outsidePath } },
    )).toThrow('must be inside the daemon trusted-files directory');
    expect(listTasks(APP_ID)).toEqual([]);
    expect(existsSync(schedulePreconditionRoot())).toBe(false);

    const inline = createTaskWithOptionalPrecondition(
      createParams('inline before outside replace'),
      APP_ID,
      'printf 1',
    );
    const inlineBefore = getTask(inline.id, APP_ID);
    expect(() => updateTaskWithOptionalPrecondition(
      inline.id,
      { prompt: 'must not change' },
      APP_ID,
      { action: 'replace', source: { kind: 'file', path: outsidePath } },
    )).toThrow('must be inside the daemon trusted-files directory');
    expect(getTask(inline.id, APP_ID)).toEqual(inlineBefore);

    const legacy = createLegacyFileTask(outsidePath, false, 'legacy_outside');
    expect(resolveSchedulePrecondition(legacy, APP_ID)).toMatchObject({
      kind: 'configured',
      enabled: false,
      source: { kind: 'file', path: outsidePath },
    });
    expect(() => updateTaskWithOptionalPrecondition(
      legacy.id,
      { prompt: 'must not change on rejected re-enable' },
      APP_ID,
      { action: 'set-enabled', enabled: true },
    )).toThrow('must be inside the daemon trusted-files directory');
    expect(getTask(legacy.id, APP_ID)?.prompt).toBe('run the model');

    // Directly persisted legacy records stay parseable, but an enabled one is
    // rejected before Bash or the model continuation can run.
    const enabledLegacy = createLegacyFileTask(outsidePath, true, 'legacy_outside_runtime');
    const continuation = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      enabledLegacy,
      APP_ID,
      continuation,
    )).rejects.toMatchObject({ code: 'outside_trusted_directory' });
    expect(continuation).not.toHaveBeenCalled();
  });

  it('supports explicit set-enabled, replace, and clear mutations', () => {
    const created = createTaskWithOptionalPrecondition(
      createParams('mutations'),
      APP_ID,
      'printf 1',
    );

    const disabled = updateTaskWithOptionalPrecondition(
      created.id,
      {},
      APP_ID,
      { action: 'set-enabled', enabled: false },
    );
    expect(disabled).toMatchObject({
      ok: true,
      hasPrecondition: true,
      preconditionEnabled: false,
      preconditionSourceKind: 'inline',
    });
    expect(disabled.task?.preconditionRef).toBe(created.preconditionRef);

    const trustedFilePath = join(schedulePreconditionTrustedFilesRoot(), 'check-ready.sh');
    const replacedAndEnabled = updateTaskWithOptionalPrecondition(
      created.id,
      {},
      APP_ID,
      {
        action: 'replace',
        enabled: true,
        source: { kind: 'file', path: trustedFilePath },
      },
    );
    expect(replacedAndEnabled).toMatchObject({
      ok: true,
      hasPrecondition: true,
      preconditionEnabled: true,
      preconditionSourceKind: 'file',
    });
    expect(resolveSchedulePrecondition(replacedAndEnabled.task!, APP_ID)).toEqual({
      kind: 'configured',
      enabled: true,
      source: { kind: 'file', path: trustedFilePath },
    });

    const cleared = updateTaskWithOptionalPrecondition(
      created.id,
      {},
      APP_ID,
      { action: 'clear' },
    );
    expect(cleared).toMatchObject({ ok: true, hasPrecondition: false });
    expect(cleared.task?.preconditionRef).toBeUndefined();
  });

  it('rolls back chatId/chatIds and suppresses the deferred event when a compound update fails', () => {
    const created = createTaskWithOptionalPrecondition(
      {
        ...createParams('rollback targets'),
        chatIds: ['oc_before_primary', 'oc_before_secondary'],
      },
      APP_ID,
      'printf 1',
    );
    const events: DashboardEvent[] = [];
    const unsubscribe = dashboardEventBus.subscribe(event => events.push(event));

    __setScheduleStoreBeforeRenameTestHook(() => {
      __setScheduleStoreBeforeRenameTestHook(undefined);
      rmSync(schedulePreconditionPath(APP_ID, created.id), { force: true });
    });
    try {
      expect(() => updateTaskWithOptionalPrecondition(
        created.id,
        { chatIds: ['oc_after_primary', 'oc_after_secondary'] },
        APP_ID,
        { action: 'replace', source: { kind: 'inline', script: 'printf 0' } },
      )).toThrow('staged protected record is missing');
    } finally {
      unsubscribe();
      __setScheduleStoreBeforeRenameTestHook(undefined);
    }

    expect(getTask(created.id, APP_ID)).toMatchObject({
      chatId: 'oc_before_primary',
      chatIds: ['oc_before_primary', 'oc_before_secondary'],
    });
    expect(events.filter(event => event.type === 'schedule.updated')).toEqual([]);
  });

  it('rejects set-enabled without a condition before changing ordinary fields', () => {
    const task = createTaskWithOptionalPrecondition(createParams('plain'), APP_ID);

    expect(() => updateTaskWithOptionalPrecondition(
      task.id,
      { prompt: 'must not be written' },
      APP_ID,
      { action: 'set-enabled', enabled: false },
    )).toThrow('schedule_precondition_not_configured');
    expect(getTask(task.id, APP_ID)?.prompt).toBe('run the model');
  });

  it('runs the continuation only for stdout 1 and skips it for stdout 0', async () => {
    const passTask = createTaskWithOptionalPrecondition(
      createParams('pass'),
      APP_ID,
      'printf "1\\n"',
    );
    const passContinuation = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      passTask,
      APP_ID,
      passContinuation,
    )).resolves.toBe('executed');
    expect(passContinuation).toHaveBeenCalledOnce();

    const skipTask = createTaskWithOptionalPrecondition(
      createParams('skip'),
      APP_ID,
      'printf 0',
    );
    const skipContinuation = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      skipTask,
      APP_ID,
      skipContinuation,
    )).resolves.toBe('skipped');
    expect(skipContinuation).not.toHaveBeenCalled();

    const errorTask = createTaskWithOptionalPrecondition(
      createParams('error'),
      APP_ID,
      'exit 7',
    );
    const errorContinuation = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      errorTask,
      APP_ID,
      errorContinuation,
    )).rejects.toMatchObject({ code: 'non_zero_exit' });
    expect(errorContinuation).not.toHaveBeenCalled();
  });

  it('rebinds a configured condition after the legacy delivery toggle', () => {
    const created = createTaskWithOptionalPrecondition(
      createParams(),
      APP_ID,
      'printf 1',
    );

    expect(toggleTaskDeliveryWithPrecondition(created.id, APP_ID)).toMatchObject({
      ok: true,
      executionPosition: 'new-topic',
    });
    const updated = getTask(created.id, APP_ID)!;
    expect(resolveSchedulePrecondition(updated, APP_ID)).toEqual({
      kind: 'configured',
      enabled: true,
      source: { kind: 'inline', script: 'printf 1' },
    });
  });

  it('removes the schedule first and then its protected sidecar', () => {
    const task = createTaskWithOptionalPrecondition(
      createParams(),
      APP_ID,
      'printf 1',
    );

    expect(removeTaskWithPrecondition(task.id, APP_ID)).toEqual({ ok: true });
    expect(getTask(task.id, APP_ID)).toBeUndefined();
    expect(listTasks(APP_ID)).toHaveLength(0);
  });
});

it('rebinds the protected Bash input after a Dashboard calendar edit', () => {
  const task = createTaskWithOptionalPrecondition(createParams(), APP_ID, {
    enabled: true, source: { kind: 'inline', script: 'printf 1' },
  });
  expect(updateTaskWithOptionalPrecondition(task.id, { calendar: 'demo' }, APP_ID)).toMatchObject({ ok: true });
  const after = getTask(task.id)!;
  expect(after.calendar).toBe('demo');
  expect(resolveSchedulePrecondition(after, APP_ID)).toMatchObject({ kind: 'configured', enabled: true });
  expect(updateTaskWithOptionalPrecondition(task.id, { calendarDayType: 'restday' }, APP_ID)).toMatchObject({ ok: true });
  expect(getTask(task.id)?.calendarDayType).toBe('restday');
  expect(resolveSchedulePrecondition(getTask(task.id)!, APP_ID)).toMatchObject({ kind: 'configured', enabled: true });
  expect(updateTaskWithOptionalPrecondition(task.id, { calendar: null }, APP_ID)).toMatchObject({ ok: true });
  expect(resolveSchedulePrecondition(getTask(task.id)!, APP_ID)).toMatchObject({ kind: 'configured' });
});

describe('runtime rootMessageId binding with Bash preconditions and authority store', () => {
  let authority: ScheduleAuthorityStore;

  beforeEach(() => {
    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    authority.initializeApp(APP_ID, []);
    setScheduleAuthorityStore(authority);
  });

  afterEach(() => {
    setScheduleAuthorityStore(null);
    authority.close();
  });

  it('keeps dedicated task-position preconditions valid across Run 1 materialization, Run 2, and later edits', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('task topic guarded'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');
    expect(created.rootMessageId).toBeUndefined();

    // Run 1: precondition passes and host materializes the dedicated topic root.
    const run1Execute = vi.fn(async () => {
      expect(bindRuntimeTaskRootMessageId(created.id, 'om_task_topic_1', APP_ID, 'task-materialize')).toBe(true);
    });
    await expect(executeScheduledTaskWithPrecondition(created, APP_ID, run1Execute)).resolves.toBe('executed');
    expect(run1Execute).toHaveBeenCalledOnce();

    const afterRun1 = getRuntimeTask(created.id, APP_ID)!;
    expect(afterRun1.rootMessageId).toBe('om_task_topic_1');

    // Run 2: precondition resolves against the materialized root without canonical_input_mismatch.
    const run2Execute = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(afterRun1, APP_ID, run2Execute)).resolves.toBe('executed');
    expect(run2Execute).toHaveBeenCalledOnce();

    // Dashboard edit after materialization keeps the dedicated root and succeeds cleanly.
    const edited = updateTaskWithOptionalPrecondition(created.id, { prompt: 'updated prompt' }, APP_ID);
    expect(edited).toMatchObject({ ok: true, hasPrecondition: true });
    expect(edited.task?.rootMessageId).toBe('om_task_topic_1');
    const run3Execute = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(edited.task!, APP_ID, run3Execute)).resolves.toBe('executed');
    expect(run3Execute).toHaveBeenCalledOnce();

    // Tampering with rootMessageId or prompt outside the trusted path still fails closed.
    const tamperedRootRun = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      { ...edited.task!, rootMessageId: 'om_hijacked_topic' },
      APP_ID,
      tamperedRootRun,
    )).rejects.toMatchObject({ code: 'canonical_input_mismatch' });
    expect(tamperedRootRun).not.toHaveBeenCalled();

    const tamperedPromptRun = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      { ...edited.task!, prompt: 'malicious prompt' },
      APP_ID,
      tamperedPromptRun,
    )).rejects.toMatchObject({ code: 'canonical_input_mismatch' });
    expect(tamperedPromptRun).not.toHaveBeenCalled();
  });

  it('keeps followActive topic preconditions valid across landing-point moves', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('follow active guarded'),
      executionPosition: 'topic',
      scope: 'thread',
      rootMessageId: 'om_initial_topic',
      followActive: true,
    }, APP_ID, 'printf 1');

    await expect(executeScheduledTaskWithPrecondition(created, APP_ID, async () => {
      expect(bindRuntimeTaskRootMessageId(created.id, 'om_moved_human_topic', APP_ID, 'follow-active')).toBe(true);
    })).resolves.toBe('executed');

    const moved = getRuntimeTask(created.id, APP_ID)!;
    expect(moved.rootMessageId).toBe('om_moved_human_topic');
    const run2Execute = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(moved, APP_ID, run2Execute)).resolves.toBe('executed');
    expect(run2Execute).toHaveBeenCalledOnce();
  });

  it('keeps new-topic preconditions valid across Run 1 and Run 2 without mutating task root', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('new topic guarded'),
      executionPosition: 'new-topic',
      scope: 'chat',
    }, APP_ID, 'printf 1');

    const execute = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(created, APP_ID, execute)).resolves.toBe('executed');
    await expect(executeScheduledTaskWithPrecondition(getRuntimeTask(created.id, APP_ID)!, APP_ID, execute))
      .resolves.toBe('executed');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(getRuntimeTask(created.id, APP_ID)?.rootMessageId).toBeUndefined();
  });

  it('keeps a published root pending on bind failure and replays it before the next fire', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('pending published root'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');

    const sidecar = schedulePreconditionPath(APP_ID, created.id);
    const originalSidecar = readFileSync(sidecar, 'utf8');
    writeFileSync(sidecar, '{corrupt', { mode: 0o600 });

    expect(() => bindRuntimeTaskRootMessageId(created.id, 'om_published_seed', APP_ID, 'task-materialize'))
      .toThrow(/corrupt_record/);
    // The externally published root is NOT rolled back. Its exact pending
    // intent keeps the next fire fail-closed until the sidecar can be replayed.
    expect(getRuntimeTask(created.id, APP_ID)?.rootMessageId).toBe('om_published_seed');
    expect(getTask(created.id, APP_ID)?.rootMessageId).toBe('om_published_seed');
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)?.transition)
      .toMatchObject({ reason: 'task-materialize', state: 'pending', afterRootMessageId: 'om_published_seed' });

    writeFileSync(sidecar, originalSidecar, { mode: 0o600 });
    const nextFire = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      getRuntimeTask(created.id, APP_ID)!,
      APP_ID,
      nextFire,
    )).resolves.toBe('executed');
    expect(nextFire).toHaveBeenCalledOnce();
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)).toBeUndefined();
    expect(resolveSchedulePrecondition(getRuntimeTask(created.id, APP_ID)!, APP_ID))
      .toMatchObject({ kind: 'configured', enabled: true });
  });

  it('keeps a followActive fresh root pinned until its session half completes', () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('awaiting fresh session'),
      executionPosition: 'topic', scope: 'thread', followActive: true,
      rootMessageId: 'om_creator', creatorRootMessageId: 'om_creator',
    }, APP_ID, 'printf 1');

    expect(bindRuntimeTaskRootMessageId(
      created.id, 'om_fresh_waiting', APP_ID, 'follow-active', { awaitSession: true },
    )).toBe(true);
    expect(resolveSchedulePrecondition(getRuntimeTask(created.id, APP_ID)!, APP_ID))
      .toMatchObject({ kind: 'configured' });
    expect(getRuntimeTaskRootAwaitingSession(created.id, APP_ID)).toBe('om_fresh_waiting');
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)?.transition)
      .toMatchObject({ state: 'awaiting-session', awaitSession: true });

    // Startup/managed recovery must not clear the session half prematurely.
    expect(repairAuthoritativePreconditionBindings(APP_ID, [getRuntimeTask(created.id, APP_ID)!])).toBe(0);
    expect(getRuntimeTaskRootAwaitingSession(created.id, APP_ID)).toBe('om_fresh_waiting');
    expect(updateTaskWithOptionalPrecondition(created.id, { name: 'too early' }, APP_ID))
      .toMatchObject({ ok: false, error: 'schedule_runtime_root_session_pending' });
    expect(toggleTaskDeliveryWithPrecondition(created.id, APP_ID))
      .toMatchObject({ ok: false, error: 'schedule_runtime_root_session_pending' });
    expect(updateTaskWithOptionalPrecondition(created.id, {}, APP_ID, null))
      .toMatchObject({ ok: false, error: 'schedule_runtime_root_session_pending' });
    expect(updateTaskWithOptionalPrecondition(created.id, {}, APP_ID, 'printf 0'))
      .toMatchObject({ ok: false, error: 'schedule_runtime_root_session_pending' });
    expect(() => updateRuntimeTaskState(created.id, { preconditionRef: undefined }, APP_ID))
      .toThrow('schedule_runtime_root_session_pending');
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)?.transition)
      .toMatchObject({ state: 'awaiting-session', afterRootMessageId: 'om_fresh_waiting' });
    expect(() => completeRuntimeTaskRootSession(created.id, 'om_other', APP_ID))
      .toThrow('schedule_runtime_root_session_root_mismatch');
    expect(completeRuntimeTaskRootSession(created.id, 'om_fresh_waiting', APP_ID)).toBe(true);
    expect(getRuntimeTaskRootAwaitingSession(created.id, APP_ID)).toBeUndefined();
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)).toBeUndefined();
  });

  it('ignores stale task-materialize writeback if a human moved the task away from task position mid-run', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('midway edit'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');

    expect(updateTaskWithOptionalPrecondition(
      created.id,
      { executionPosition: 'top-level' },
      APP_ID,
    )).toMatchObject({ ok: true });

    // Late materialization from an in-flight Run 1 must not pollute the top-level task.
    expect(bindRuntimeTaskRootMessageId(created.id, 'om_stale_seed', APP_ID, 'task-materialize')).toBe(true);
    const current = getRuntimeTask(created.id, APP_ID)!;
    expect(current.executionPosition).toBe('top-level');
    expect(current.rootMessageId).toBeUndefined();
    expect(resolveSchedulePrecondition(current, APP_ID)).toMatchObject({ kind: 'configured', enabled: true });
  });

  it('repairs pre-fix authoritative task-position rows at startup and on edit while keeping tampered tasks fail-closed', async () => {
    const startupBroken = createTaskWithOptionalPrecondition({
      ...createParams('pre-fix startup broken'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');
    const editBroken = createTaskWithOptionalPrecondition({
      ...createParams('pre-fix edit broken'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');
    const tamperedTask = createTaskWithOptionalPrecondition({
      ...createParams('tampered prompt'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');

    // Simulate the pre-fix bug: host authority wrote rootMessageId without rebinding sidecar.
    updateRuntimeTaskState(startupBroken.id, { rootMessageId: 'om_legacy_1' }, APP_ID);
    updateRuntimeTaskState(editBroken.id, { rootMessageId: 'om_legacy_2' }, APP_ID);
    // Simulate a task where prompt was also tampered alongside rootMessageId.
    updateRuntimeTaskState(tamperedTask.id, { rootMessageId: 'om_legacy_3', prompt: 'hijacked prompt' }, APP_ID);

    // Before repair, all three fail closed with canonical_input_mismatch.
    expect(() => resolveSchedulePrecondition(getRuntimeTask(startupBroken.id, APP_ID)!, APP_ID))
      .toThrow(/canonical_input_mismatch/);

    // Startup repair heals only legitimate pre-fix rows; tamperedTask stays untouched and fail-closed.
    const repairedCount = repairAuthoritativePreconditionBindings(APP_ID, [
      getRuntimeTask(startupBroken.id, APP_ID)!,
      getRuntimeTask(tamperedTask.id, APP_ID)!,
    ]);
    expect(repairedCount).toBe(1);

    const runAfterStartupRepair = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      getRuntimeTask(startupBroken.id, APP_ID)!,
      APP_ID,
      runAfterStartupRepair,
    )).resolves.toBe('executed');
    expect(runAfterStartupRepair).toHaveBeenCalledOnce();

    // Tampered task remains strictly fail-closed on execution and edit.
    await expect(executeScheduledTaskWithPrecondition(
      getRuntimeTask(tamperedTask.id, APP_ID)!,
      APP_ID,
      vi.fn(async () => undefined),
    )).rejects.toMatchObject({ code: 'canonical_input_mismatch' });
    expect(() => updateTaskWithOptionalPrecondition(tamperedTask.id, { name: 'try save' }, APP_ID))
      .toThrow(/canonical_input_mismatch/);

    // Re-saving an unrepaired authoritative pre-fix task heals and succeeds cleanly.
    const saved = updateTaskWithOptionalPrecondition(editBroken.id, { name: 'resaved after upgrade' }, APP_ID);
    expect(saved).toMatchObject({ ok: true, hasPrecondition: true });
    expect(saved.task?.rootMessageId).toBe('om_legacy_2');
    const runAfterEditRepair = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(saved.task!, APP_ID, runAfterEditRepair))
      .resolves.toBe('executed');
    expect(runAfterEditRepair).toHaveBeenCalledOnce();

    // Toggling delivery on an unrepaired authoritative pre-fix task also heals and rebinds cleanly.
    const toggleBroken = createTaskWithOptionalPrecondition({
      ...createParams('pre-fix toggle broken'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');
    updateRuntimeTaskState(toggleBroken.id, { rootMessageId: 'om_legacy_toggle' }, APP_ID);
    expect(toggleTaskDeliveryWithPrecondition(toggleBroken.id, APP_ID)).toMatchObject({
      ok: true,
      executionPosition: 'top-level',
    });
    expect(resolveSchedulePrecondition(getRuntimeTask(toggleBroken.id, APP_ID)!, APP_ID))
      .toMatchObject({ kind: 'configured', enabled: true });
  });

  it('replays an exact later followActive transition on both sides of the sidecar-completion crash window', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('journal later follow active move'),
      executionPosition: 'topic',
      scope: 'thread',
      rootMessageId: 'om_creator',
      creatorRootMessageId: 'om_creator',
      followActive: true,
    }, APP_ID, 'printf 1');
    expect(bindRuntimeTaskRootMessageId(created.id, 'om_second', APP_ID, 'follow-active')).toBe(true);

    // Exact crash window after the second move's authority+intent COMMIT and
    // before its sidecar rebind. The sidecar is now past creatorRootMessageId.
    authority.updateTask(APP_ID, created.id, current => ({ ...current, rootMessageId: 'om_third' }), {
      reason: 'follow-active', afterRoot: 'om_third',
    });
    expect(() => resolveSchedulePrecondition(getRuntimeTask(created.id, APP_ID)!, APP_ID))
      .toThrow(/canonical_input_mismatch/);
    expect(repairAuthoritativePreconditionBindings(APP_ID, [getRuntimeTask(created.id, APP_ID)!])).toBe(1);
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)).toBeUndefined();
    expect(resolveSchedulePrecondition(getRuntimeTask(created.id, APP_ID)!, APP_ID))
      .toMatchObject({ kind: 'configured', enabled: true });

    // The other half of the window: sidecar reached AFTER, but the process died
    // before the intent row was cleared. Recovery must only clear the intent.
    authority.updateTask(APP_ID, created.id, current => ({ ...current, rootMessageId: 'om_fourth' }), {
      reason: 'follow-active', afterRoot: 'om_fourth',
    });
    const pending = authority.getPendingRuntimeRootTransition(APP_ID, created.id)!;
    rebindSchedulePreconditionForRuntimeRoot(pending.beforeTask, pending.afterTask, APP_ID);
    expect(repairAuthoritativePreconditionBindings(APP_ID, [pending.afterTask])).toBe(1);
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)).toBeUndefined();

    const nextFire = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      getRuntimeTask(created.id, APP_ID)!, APP_ID, nextFire,
    )).resolves.toBe('executed');
    expect(nextFire).toHaveBeenCalledOnce();
  });

  it('upgrades a pending-only transitions table and replays its preserved row', async () => {
    const created = createTaskWithOptionalPrecondition({
      ...createParams('transition schema upgrade'),
      executionPosition: 'topic', scope: 'thread', followActive: true,
      rootMessageId: 'om_creator', creatorRootMessageId: 'om_creator',
    }, APP_ID, 'printf 1');
    authority.updateTask(APP_ID, created.id, current => ({ ...current, rootMessageId: 'om_pending_v1' }), {
      reason: 'follow-active', afterRoot: 'om_pending_v1',
    });
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)).toBeDefined();
    setScheduleAuthorityStore(null);
    authority.close();

    const legacyDb = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(config.session.dataDir));
    legacyDb.exec('BEGIN IMMEDIATE;');
    legacyDb.exec(`CREATE TABLE schedule_runtime_root_transitions_v1 (
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('task-materialize','follow-active')),
      state TEXT NOT NULL CHECK(state = 'pending'),
      before_root TEXT,
      after_root TEXT NOT NULL,
      before_canonical_hash TEXT NOT NULL,
      after_canonical_hash TEXT NOT NULL,
      task_created_at TEXT NOT NULL,
      precondition_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id)
    );`);
    legacyDb.exec(`INSERT INTO schedule_runtime_root_transitions_v1
      (app_id, task_id, reason, state, before_root, after_root,
       before_canonical_hash, after_canonical_hash, task_created_at,
       precondition_ref, created_at, updated_at)
      SELECT app_id, task_id, reason, state, before_root, after_root,
             before_canonical_hash, after_canonical_hash, task_created_at,
             precondition_ref, created_at, updated_at
      FROM schedule_runtime_root_transitions;`);
    legacyDb.exec('DROP TABLE schedule_runtime_root_transitions;');
    legacyDb.exec('ALTER TABLE schedule_runtime_root_transitions_v1 RENAME TO schedule_runtime_root_transitions;');
    legacyDb.exec('COMMIT;');
    legacyDb.close();

    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    setScheduleAuthorityStore(authority);
    expect(repairAuthoritativePreconditionBindings(APP_ID, [getRuntimeTask(created.id, APP_ID)!])).toBe(1);
    expect(authority.getPendingRuntimeRootTransition(APP_ID, created.id)).toBeUndefined();
    const nextFire = vi.fn(async () => undefined);
    await expect(executeScheduledTaskWithPrecondition(
      getRuntimeTask(created.id, APP_ID)!, APP_ID, nextFire,
    )).resolves.toBe('executed');
    expect(nextFire).toHaveBeenCalledOnce();
  });

  it('never launders a first JSON enrollment across restart and recovers only by rolling back to the sidecar-proven root', () => {
    // Reopen this test's storage as a genuinely pre-authority installation.
    setScheduleAuthorityStore(null);
    authority.close();
    config.session.dataDir = join(tempDir, 'fresh-json-enrollment');

    const edited = createTaskWithOptionalPrecondition({
      ...createParams('fresh import edit'), executionPosition: 'task', scope: 'thread',
    }, APP_ID, 'printf 1');
    const toggled = createTaskWithOptionalPrecondition({
      ...createParams('fresh import toggle'), executionPosition: 'task', scope: 'thread',
    }, APP_ID, 'printf 1');
    const tampered = createTaskWithOptionalPrecondition({
      ...createParams('fresh import tampered'), executionPosition: 'task', scope: 'thread',
    }, APP_ID, 'printf 1');
    updateStoredTask(edited.id, { rootMessageId: 'om_sandbox_edit' }, APP_ID);
    updateStoredTask(toggled.id, { rootMessageId: 'om_sandbox_toggle' }, APP_ID);
    updateStoredTask(tampered.id, { rootMessageId: 'om_sandbox_tampered', prompt: 'tampered prompt' }, APP_ID);

    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    expect(authority.isInitialized(APP_ID)).toBe(false);
    authority.initializeApp(APP_ID, listTasks(APP_ID));
    setScheduleAuthorityStore(authority);
    for (const task of [edited, toggled, tampered]) {
      expect(authority.getRecord(APP_ID, task.id)?.runtimeRootRepairProvenance).toBe('json-import');
    }

    // Simulate a later daemon restart through the REAL legacy-schema
    // migration: dropping the new column reproduces the pre-provenance DB.
    // Merely preserving the in-memory value would not test the upgrade path.
    setScheduleAuthorityStore(null);
    authority.close();
    const legacyDb = openDatabaseSyncOrThrow(scheduleAuthorityDbPath(config.session.dataDir));
    legacyDb.exec('ALTER TABLE schedule_authority_tasks DROP COLUMN root_repair_provenance;');
    legacyDb.close();
    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    setScheduleAuthorityStore(authority);
    expect(repairAuthoritativePreconditionBindings(APP_ID, authority.listTasks(APP_ID))).toBe(0);
    expect(() => resolveSchedulePrecondition(getRuntimeTask(edited.id, APP_ID)!, APP_ID))
      .toThrow(/canonical_input_mismatch/);

    // Managed recovery never accepts either injected root. It restores the
    // rootless state proved by the original sidecar, then performs the edit.
    const saved = updateTaskWithOptionalPrecondition(edited.id, { name: 'trusted rollback' }, APP_ID);
    expect(saved).toMatchObject({ ok: true, hasPrecondition: true });
    expect(saved.task?.name).toBe('trusted rollback');
    expect(saved.task?.rootMessageId).toBeUndefined();
    expect(saved.task?.rootMessageId).not.toBe('om_sandbox_edit');
    expect(resolveSchedulePrecondition(saved.task!, APP_ID)).toMatchObject({ kind: 'configured' });

    expect(toggleTaskDeliveryWithPrecondition(toggled.id, APP_ID))
      .toMatchObject({ ok: true, executionPosition: 'top-level' });
    expect(getRuntimeTask(toggled.id, APP_ID)?.rootMessageId).toBeUndefined();
    expect(getRuntimeTask(toggled.id, APP_ID)?.rootMessageId).not.toBe('om_sandbox_toggle');

    // Root plus any other canonical drift has no rollback proof and stays closed.
    expect(() => updateTaskWithOptionalPrecondition(tampered.id, { name: 'must refuse' }, APP_ID))
      .toThrow(/canonical_input_mismatch/);
    expect(getRuntimeTask(tampered.id, APP_ID)?.rootMessageId).toBe('om_sandbox_tampered');
  });

  it('rolls a JSON-imported followActive root back to creatorRoot rather than blessing the imported landing point', () => {
    setScheduleAuthorityStore(null);
    authority.close();
    config.session.dataDir = join(tempDir, 'fresh-follow-active-enrollment');
    const created = createTaskWithOptionalPrecondition({
      ...createParams('fresh follow active'),
      executionPosition: 'topic', scope: 'thread', followActive: true,
      rootMessageId: 'om_creator', creatorRootMessageId: 'om_creator',
    }, APP_ID, 'printf 1');
    updateStoredTask(created.id, { rootMessageId: 'om_sandbox_landing' }, APP_ID);
    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    authority.initializeApp(APP_ID, listTasks(APP_ID));
    setScheduleAuthorityStore(authority);

    const saved = updateTaskWithOptionalPrecondition(created.id, { name: 'rollback follow active' }, APP_ID);
    expect(saved).toMatchObject({ ok: true, task: { rootMessageId: 'om_creator' } });
    expect(saved.task?.rootMessageId).not.toBe('om_sandbox_landing');
    expect(resolveSchedulePrecondition(saved.task!, APP_ID)).toMatchObject({ kind: 'configured' });
  });

  it('refuses to auto-repair a non-authoritative schedules.json rootMessageId tamper on edit', () => {
    setScheduleAuthorityStore(null);
    const created = createTaskWithOptionalPrecondition({
      ...createParams('non-authority tamper'),
      executionPosition: 'task',
      scope: 'thread',
    }, APP_ID, 'printf 1');

    // Without host authority, an external edit to schedules.json injecting rootMessageId must fail closed.
    updateStoredTask(created.id, { rootMessageId: 'om_sandbox_injected' }, APP_ID);
    expect(() => updateTaskWithOptionalPrecondition(created.id, { name: 'attempt save' }, APP_ID))
      .toThrow(/canonical_input_mismatch/);
  });
});
