/**
 * scheduled-turn-provenance.test.ts
 *
 * Unit tests for the scheduled-turn authentication helper shared by the CLI
 * provenance resolver and the daemon relay authorizer. Focus: turnId parsing,
 * task lookup, binding checks, and the injected owner gate.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  authorizeScheduledTurn,
  mintScheduledContinuationTurnId,
  parseScheduledTurnId,
  readScheduledTaskForProvenance,
  readScheduledTaskFromAuthority,
  trustedCallerForScheduledTask,
} from '../src/core/scheduled-turn-provenance.js';
import { botHomePath } from '../src/adapters/cli/read-isolation.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import type { ScheduledTask } from '../src/types.js';

const TASK_ID = 'abcdef12';
const TURN_UUID = '12345678-1234-1234-1234-123456789abc';
const TURN_ID = `schedule:${TASK_ID}:${TURN_UUID}`;

describe('parseScheduledTurnId', () => {
  it('extracts the task id from a scheduled turn id', () => {
    expect(parseScheduledTurnId(TURN_ID)).toBe(TASK_ID);
  });

  it('accepts workflow-derived long task ids (wf3_/wf_ idempotency keys)', () => {
    const wf3 = `wf3_${'a'.repeat(46)}`;
    expect(wf3).toHaveLength(50);
    expect(parseScheduledTurnId(`schedule:${wf3}:${TURN_UUID}`)).toBe(wf3);
    const wf = `wf_${'b'.repeat(47)}`;
    expect(wf).toHaveLength(50);
    expect(parseScheduledTurnId(`schedule:${wf}:${TURN_UUID}`)).toBe(wf);
  });

  it('rejects human and malformed turn ids', () => {
    expect(parseScheduledTurnId('turn-1')).toBeNull();
    expect(parseScheduledTurnId('schedule:abc:def')).toBeNull();
    // task id alphabet is [0-9a-z_], width 1..50 (8-hex legacy ids and
    // wf_/wf3_ idempotency keys); hyphens/uppercase/over-long stay rejected
    expect(parseScheduledTurnId('schedule:abc-def1:12345678-1234-1234-1234-123456789abc')).toBeNull();
    expect(parseScheduledTurnId('schedule:ABCDEF12:12345678-1234-1234-1234-123456789abc')).toBeNull();
    expect(parseScheduledTurnId(`schedule:${'a'.repeat(51)}:12345678-1234-1234-1234-123456789abc`)).toBeNull();
    // no prefix smuggling
    expect(parseScheduledTurnId(`x${TURN_ID}`)).toBeNull();
    // uuid must be its canonical 8-4-4-4-12 hex shape
    expect(parseScheduledTurnId(`schedule:${TASK_ID}:12345678-1234-1234-1234-123456789ab`)).toBeNull();
  });
});

describe('authorizeScheduledTurn', () => {
  let root: string;
  let dataDir: string;
  const appId = 'cli_test';
  const chatId = 'oc_test';
  const owner = 'ou_owner';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-sched-auth-'));
    // Mirror the real layout: sessions live under `<root>/sessions`, so the
    // per-bot schedules.json resolves to `<root>/bots/<appId>/schedules.json`.
    dataDir = join(root, 'sessions');
    mkdirSync(dataDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function schedulesPath(): string {
    return join(botHomePath(dirname(dataDir), appId), 'schedules.json');
  }

  it.each(['top-level', 'task', 'new-topic'] as const)('authenticates only the matching personal execution conversation (%s)', position => {
    writeTask({ chatId: 'schedule-private', executionPosition: position,
      resultDelivery: { users: ['ou_recipient'], chats: [] } });
    const anchor = position === 'new-topic' ? `schedule-private:${TASK_ID}:${TURN_UUID}` : `schedule-private:${TASK_ID}`;
    const input = { dataDir, turnId: TURN_ID, sessionLarkAppId: appId,
      sessionChatId: anchor, isOwnerAllowed: () => true };
    expect(authorizeScheduledTurn(input)).toMatchObject({ ownerOpenId: owner });
    expect(authorizeScheduledTurn({ ...input, sessionChatId: 'schedule-private:other001' }))
      .toEqual({ error: 'binding_mismatch' });
    expect(authorizeScheduledTurn({ ...input, sessionChatId: 'schedule-private' }))
      .toEqual({ error: 'binding_mismatch' });
    if (position === 'new-topic') {
      expect(authorizeScheduledTurn({ ...input, sessionChatId: `schedule-private:${TASK_ID}:aaaaaaaa-1234-1234-1234-123456789abc` }))
        .toEqual({ error: 'binding_mismatch' });
    }
    expect(authorizeScheduledTurn({ ...input, isOwnerAllowed: () => false })).toEqual({ error: 'owner_revoked' });
  });

  it('admits only the exact live manually authorized turn of a paused task', () => {
    writeTask({ enabled: false, disabledReason: 'manual', lastRunId: 'manual-run',
      manualRunAuthorization: { runId: 'manual-run', turnIds: [TURN_ID] } });
    const input = { dataDir, turnId: TURN_ID, sessionLarkAppId: appId,
      sessionChatId: chatId, isOwnerAllowed: () => true };
    expect(authorizeScheduledTurn({ ...input, isScheduledTurnLive: () => true }))
      .toMatchObject({ ownerOpenId: owner });
    expect(authorizeScheduledTurn(input)).toEqual({ error: 'task_disabled' });
    expect(authorizeScheduledTurn({ ...input,
      turnId: `schedule:${TASK_ID}:aaaaaaaa-1234-1234-1234-123456789abc`,
      isScheduledTurnLive: () => true })).toEqual({ error: 'task_disabled' });
    expect(authorizeScheduledTurn({ ...input, sessionChatId: 'oc_other',
      isScheduledTurnLive: () => true })).toEqual({ error: 'binding_mismatch' });
    expect(authorizeScheduledTurn({ ...input, isOwnerAllowed: () => false,
      isScheduledTurnLive: () => true })).toEqual({ error: 'owner_revoked' });
  });

  it('refuses a talk-only owner even when the host owner gate is a pass-through', () => {
    writeTask({ ownerAccess: 'talk' });
    expect(call()).toEqual({ error: 'owner_revoked' });
  });

  function writeTask(over: Record<string, unknown> = {}, id: string = TASK_ID): void {
    const dir = dirname(schedulesPath());
    mkdirSync(dir, { recursive: true });
    writeFileSync(schedulesPath(), JSON.stringify({
      [id]: {
        id,
        name: 't',
        chatId,
        larkAppId: appId,
        ownerOpenId: owner,
        enabled: true,
        ...over,
      },
    }));
  }

  const allow = () => true;
  const deny = () => false;
  const call = (isOwnerAllowed: (app: string, openId: string) => boolean = allow) =>
    authorizeScheduledTurn({
      turnId: TURN_ID,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed,
    });

  it('authorizes a matching task when the owner gate passes', () => {
    writeTask();
    expect(call()).toMatchObject({ ownerOpenId: owner, taskLarkAppId: appId });
  });

  it('reads the task back through the sandbox-safe file helper', () => {
    writeTask();
    const task = readScheduledTaskForProvenance(dataDir, appId, TASK_ID);
    expect(task?.ownerOpenId).toBe(owner);
  });

  it('rejects when the task does not exist', () => {
    expect(call()).toEqual({ error: 'task_not_found' });
  });

  it('rejects a disabled task', () => {
    writeTask({ enabled: false });
    expect(call()).toEqual({ error: 'task_disabled' });
  });

  it('allows only the exact live turn of an auto-completed one-shot', () => {
    writeTask({
      enabled: false,
      disabledReason: 'once_completed',
      parsed: { kind: 'once', runAt: '2026-09-20T03:00:00.000Z', display: 'once' },
    });
    expect(authorizeScheduledTurn({
      turnId: TURN_ID,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed: allow,
      isScheduledTurnLive: turnId => turnId === TURN_ID,
    })).toMatchObject({ ownerOpenId: owner, taskLarkAppId: appId });
  });

  it('rejects an auto-completed one-shot after its exact turn is no longer live', () => {
    writeTask({
      enabled: false,
      disabledReason: 'once_completed',
      parsed: { kind: 'once', runAt: '2026-09-20T03:00:00.000Z', display: 'once' },
    });
    expect(authorizeScheduledTurn({
      turnId: TURN_ID,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed: allow,
      isScheduledTurnLive: () => false,
    })).toEqual({ error: 'task_disabled' });
  });

  it('rejects manual and legacy disabled tasks even when a turn is reported live', () => {
    for (const disabledReason of ['manual', undefined] as const) {
      writeTask({
        enabled: false,
        disabledReason,
        parsed: { kind: 'once', runAt: '2026-09-20T03:00:00.000Z', display: 'once' },
      });
      expect(authorizeScheduledTurn({
        turnId: TURN_ID,
        dataDir,
        sessionLarkAppId: appId,
        sessionChatId: chatId,
        isOwnerAllowed: allow,
        isScheduledTurnLive: () => true,
      })).toEqual({ error: 'task_disabled' });
    }
  });

  it('rejects a different historical turn of the same one-shot task', () => {
    writeTask({
      enabled: false,
      disabledReason: 'once_completed',
      parsed: { kind: 'once', runAt: '2026-09-20T03:00:00.000Z', display: 'once' },
    });
    const historicalTurn = `schedule:${TASK_ID}:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
    expect(authorizeScheduledTurn({
      turnId: historicalTurn,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed: allow,
      isScheduledTurnLive: turnId => turnId === TURN_ID,
    })).toEqual({ error: 'task_disabled' });
  });

  it('rejects a task without ownerOpenId (legacy task cannot run workflows)', () => {
    writeTask({ ownerOpenId: undefined });
    expect(call()).toEqual({ error: 'task_owner_missing' });
  });

  it('rejects when the owner gate fails (creator revoked)', () => {
    writeTask();
    expect(call(deny)).toEqual({ error: 'owner_revoked' });
  });

  it('rejects a chat binding mismatch', () => {
    writeTask();
    expect(authorizeScheduledTurn({
      turnId: TURN_ID, dataDir, sessionLarkAppId: appId,
      sessionChatId: 'oc_other', isOwnerAllowed: allow,
    })).toEqual({ error: 'binding_mismatch' });
  });

  it('rejects an app binding mismatch', () => {
    // The task row lives in cli_test's store but claims a different app —
    // store isolation already binds the file, so this exercises the
    // defense-in-depth row check.
    writeTask({ larkAppId: 'cli_other' });
    expect(call()).toEqual({ error: 'binding_mismatch' });
  });

  it('accepts a legacy task without larkAppId (bound by its own store path)', () => {
    writeTask({ larkAppId: undefined });
    expect(call()).toMatchObject({ ownerOpenId: owner, taskLarkAppId: appId });
  });

  it('authorizes a scheduled turn carrying a wf3_<46hex> workflow task id', () => {
    const longId = `wf3_${'1'.repeat(46)}`;
    writeTask({}, longId);
    expect(authorizeScheduledTurn({
      turnId: `schedule:${longId}:${TURN_UUID}`,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed: allow,
    })).toMatchObject({ ownerOpenId: owner, taskLarkAppId: appId });
  });

  it('authorizes a scheduled turn carrying a wf_<47hex> workflow task id', () => {
    const longId = `wf_${'2'.repeat(47)}`;
    writeTask({}, longId);
    expect(authorizeScheduledTurn({
      turnId: `schedule:${longId}:${TURN_UUID}`,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed: allow,
    })).toMatchObject({ ownerOpenId: owner });
  });

  it('authorizes a multi-chat task from both the primary and a secondary chat', () => {
    writeTask({ chatIds: [chatId, 'oc_second'] });
    for (const presentingChatId of [chatId, 'oc_second']) {
      expect(authorizeScheduledTurn({
        turnId: TURN_ID, dataDir, sessionLarkAppId: appId,
        sessionChatId: presentingChatId, isOwnerAllowed: allow,
      })).toMatchObject({ ownerOpenId: owner });
    }
  });

  it('rejects a multi-chat task presented from a chat outside its chatIds', () => {
    writeTask({ chatIds: [chatId, 'oc_second'] });
    expect(authorizeScheduledTurn({
      turnId: TURN_ID, dataDir, sessionLarkAppId: appId,
      sessionChatId: 'oc_third', isOwnerAllowed: allow,
    })).toEqual({ error: 'binding_mismatch' });
  });

  it('rejects a forged-but-wellformed task id with task_not_found (parse is not authorization)', () => {
    // A real task exists under TASK_ID; the widened turn-id parser accepts the
    // forged id, but the per-bot store lookup finds no row, so no authority is
    // granted.
    writeTask();
    expect(authorizeScheduledTurn({
      turnId: `schedule:forged:${TURN_UUID}`,
      dataDir,
      sessionLarkAppId: appId,
      sessionChatId: chatId,
      isOwnerAllowed: allow,
    })).toEqual({ error: 'task_not_found' });
  });

  it('fails closed on a corrupt schedules.json', () => {
    mkdirSync(dirname(schedulesPath()), { recursive: true });
    writeFileSync(schedulesPath(), '{not json');
    expect(call()).toEqual({ error: 'task_not_found' });
  });

  it('authorizes a claimed task as its claimant, also when it has no creator', () => {
    const claim = { openId: 'ou_claimant', unionId: 'on_claimant', larkAppId: appId, claimedAt: '2026-10-26T02:00:00.000Z' };
    const seen: string[] = [];
    const gate = (_app: string, openId: string) => { seen.push(openId); return openId === 'ou_claimant'; };
    writeTask({ runAsClaim: claim });
    expect(call(gate)).toMatchObject({ ownerOpenId: 'ou_claimant' });
    writeTask({ ownerOpenId: undefined, runAsClaim: claim });
    expect(call(gate)).toMatchObject({ ownerOpenId: 'ou_claimant' });
    expect(seen).toEqual(['ou_claimant', 'ou_claimant']);
    // The open_id only means something to the app that received the click.
    writeTask({ runAsClaim: { ...claim, larkAppId: 'cli_other' } });
    expect(call()).toEqual({ error: 'binding_mismatch' });
  });

  it('passes the resolved app id and owner into the gate', () => {
    writeTask({ larkAppId: undefined });
    const seen: Array<[string, string]> = [];
    authorizeScheduledTurn({
      turnId: TURN_ID, dataDir, sessionLarkAppId: appId, sessionChatId: chatId,
      isOwnerAllowed: (app, openId) => { seen.push([app, openId]); return true; },
    });
    expect(seen).toEqual([[appId, owner]]);
  });
});

describe('mintScheduledContinuationTurnId', () => {
  it('keeps the task prefix so the continuation authenticates like the fire', () => {
    const minted = mintScheduledContinuationTurnId(TURN_ID, () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(minted).toBe(`schedule:${TASK_ID}:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`);
    expect(parseScheduledTurnId(minted!)).toBe(TASK_ID);
    expect(minted).not.toBe(TURN_ID);
  });

  it('mints a fresh uuid per continuation by default', () => {
    const first = mintScheduledContinuationTurnId(TURN_ID)!;
    const second = mintScheduledContinuationTurnId(TURN_ID)!;
    expect(parseScheduledTurnId(first)).toBe(TASK_ID);
    expect(parseScheduledTurnId(second)).toBe(TASK_ID);
    expect(first).not.toBe(second);
  });

  it('declines for ordinary IM turns and malformed ids', () => {
    expect(mintScheduledContinuationTurnId('om_x100')).toBeUndefined();
    expect(mintScheduledContinuationTurnId('bmx-recovery-abc')).toBeUndefined();
    expect(mintScheduledContinuationTurnId('schedule:abc:def')).toBeUndefined();
  });
});

describe('trustedCallerForScheduledTask', () => {
  const base = {
    id: TASK_ID,
    name: 'hourly',
    prompt: 'do it',
    chatId: 'oc_chat',
    enabled: true,
  } as any;

  it('runs the turn as the task creator, binding the task id', () => {
    expect(trustedCallerForScheduledTask({
      ...base,
      ownerOpenId: 'ou_owner',
      ownerUnionId: 'on_owner',
      creatorLarkAppId: 'cli_creator',
      larkAppId: 'cli_target',
    }, 'cli_session')).toEqual({
      requestUserOpenId: 'ou_owner',
      requestUserUnionId: 'on_owner',
      requestLarkAppId: 'cli_creator',
      senderType: 'user',
      source: 'schedule_creator',
      taskId: TASK_ID,
    });
  });

  it('falls back to the task app, then the session app, for the requesting app id', () => {
    expect(trustedCallerForScheduledTask({ ...base, ownerUnionId: 'on_owner', larkAppId: 'cli_target' }, 'cli_session'))
      .toEqual(expect.objectContaining({ requestLarkAppId: 'cli_target' }));
    const sessionFallback = trustedCallerForScheduledTask({ ...base, ownerUnionId: 'on_owner' }, 'cli_session');
    expect(sessionFallback).toEqual(expect.objectContaining({ requestLarkAppId: 'cli_session' }));
    expect(sessionFallback).not.toHaveProperty('requestUserOpenId');
  });

  it('fails closed without a creator union id (legacy / bot-created task)', () => {
    expect(trustedCallerForScheduledTask({ ...base, ownerOpenId: 'ou_owner' }, 'cli_session')).toBeUndefined();
  });
});

describe('readScheduledTaskFromAuthority', () => {
  let root: string;
  let store: ScheduleAuthorityStore;
  const appId = 'cli_test';
  const task = {
    id: TASK_ID, name: 't', chatId: 'oc_test', larkAppId: appId,
    ownerOpenId: 'ou_owner', enabled: true,
  } as unknown as ScheduledTask;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-sched-authority-'));
    store = ScheduleAuthorityStore.open(root);
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns the authority row, paused rows included', () => {
    store.initializeApp(appId, [task, { ...task, id: 'deadbeef', enabled: false } as ScheduledTask]);
    expect(readScheduledTaskFromAuthority(store, appId, TASK_ID)?.ownerOpenId).toBe('ou_owner');
    expect(readScheduledTaskFromAuthority(store, appId, 'deadbeef')?.enabled).toBe(false);
  });

  it('treats a revoked row like a deleted task', () => {
    store.initializeApp(appId, [task]);
    store.revoke(appId, TASK_ID);
    expect(readScheduledTaskFromAuthority(store, appId, TASK_ID)).toBeUndefined();
  });

  it('fails closed without a store or when the store throws', () => {
    expect(readScheduledTaskFromAuthority(null, appId, TASK_ID)).toBeUndefined();
    expect(readScheduledTaskFromAuthority({
      getRecord: () => { throw new Error('schedule_authority_schema_mismatch'); },
    }, appId, TASK_ID)).toBeUndefined();
  });

  it('drives authorizeScheduledTurn instead of the projection when injected', () => {
    store.initializeApp(appId, [task]);
    const auth = authorizeScheduledTurn({
      turnId: TURN_ID,
      loadTask: (app, id) => readScheduledTaskFromAuthority(store, app, id),
      sessionLarkAppId: appId,
      sessionChatId: 'oc_test',
      isOwnerAllowed: () => true,
    });
    expect(auth).toMatchObject({ ownerOpenId: 'ou_owner' });
  });
});
