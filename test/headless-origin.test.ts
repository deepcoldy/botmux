import { describe, expect, it } from 'vitest';

import {
  resolveHeadlessTurnOrigin,
  writeHeadlessOrigin,
  type ResolveHeadlessTurnOriginDeps,
} from '../src/core/headless-origin.js';
import {
  createHeadlessRecord,
  readHeadlessSession,
  saveHeadlessSession,
} from '../src/services/headless-session-store.js';

const APP = 'cli_origin_test';
const CHILD = 'child-session-1';
const PARENT = 'parent-session-1';

type OriginContext = ReturnType<NonNullable<ResolveHeadlessTurnOriginDeps['findAncestor']>>;
type OriginRow = NonNullable<ReturnType<NonNullable<ResolveHeadlessTurnOriginDeps['readSession']>>>;

function humanEntry(senderOpenId: string) {
  return { senderOpenId, participants: [{ openId: senderOpenId, isBot: false }] };
}

function deps(overrides: {
  context?: OriginContext;
  row?: OriginRow & { lastCallerOpenId?: string };
} = {}): ResolveHeadlessTurnOriginDeps {
  return {
    findAncestor: () => overrides.context ?? null,
    readSession: () => overrides.row,
  };
}

describe('resolveHeadlessTurnOrigin', () => {
  it('resolves session, turn and person from exact-turn human evidence', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: { sessionId: PARENT, turnId: 'om_turn_1' },
        row: {
          larkAppId: APP,
          replyTargets: { om_turn_1: humanEntry('ou_alice') },
          lastCallerOpenId: 'ou_stale',
        },
      }),
    );
    expect(origin).toEqual({ sessionId: PARENT, turnId: 'om_turn_1', openId: 'ou_alice' });
  });

  it('keeps a scheduled turn but omits the person instead of borrowing the last caller', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: { sessionId: PARENT, turnId: 'schedule:task-1:run-1' },
        row: { larkAppId: APP, lastCallerOpenId: 'ou_previous_human' },
      }),
    );
    expect(origin).toEqual({ sessionId: PARENT, turnId: 'schedule:task-1:run-1' });
  });

  it('rejects synthetic-turn sender evidence even when a participant looks human', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: { sessionId: PARENT, turnId: 'schedule:task-1:run-1' },
        row: {
          larkAppId: APP,
          replyTargets: { 'schedule:task-1:run-1': humanEntry('ou_not_an_inbound_caller') },
        },
      }),
    );
    expect(origin).toEqual({ sessionId: PARENT, turnId: 'schedule:task-1:run-1' });
  });

  it('omits a bot sender even when the exact turn has a registry entry', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: { sessionId: PARENT, turnId: 'om_bot_turn' },
        row: {
          larkAppId: APP,
          replyTargets: {
            om_bot_turn: {
              senderOpenId: 'ou_bot',
              participants: [{ openId: 'ou_bot', isBot: true }],
            },
          },
          lastCallerOpenId: 'ou_unrelated',
        },
      }),
    );
    expect(origin).toEqual({ sessionId: PARENT, turnId: 'om_bot_turn' });
  });

  it('uses the preserved execution identity instead of an overtaking envelope', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: {
          sessionId: PARENT,
          turnId: 'om_new_envelope',
          identityTurnId: 'om_execution_principal',
        },
        row: {
          larkAppId: APP,
          replyTargets: {
            om_execution_principal: humanEntry('ou_original'),
            om_new_envelope: humanEntry('ou_overtaking'),
          },
        },
      }),
    );
    expect(origin).toEqual({
      sessionId: PARENT,
      turnId: 'om_execution_principal',
      openId: 'ou_original',
    });
  });

  it('records only the session when no turn or person can be resolved', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({ context: { sessionId: PARENT }, row: { larkAppId: APP, lastCallerOpenId: 'ou_stale' } }),
    );
    expect(origin).toEqual({ sessionId: PARENT });
  });

  it('returns undefined when the caller pid is missing or not a process', () => {
    for (const callerPid of [undefined, 0, 1, 1.5, Number.NaN]) {
      expect(resolveHeadlessTurnOrigin(
        { callerPid, larkAppId: APP, childSessionId: CHILD },
        deps({ context: { sessionId: PARENT }, row: { larkAppId: APP } }),
      )).toBeUndefined();
    }
  });

  it('returns undefined when the caller ancestry has no session marker', () => {
    expect(resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({ context: null, row: { larkAppId: APP } }),
    )).toBeUndefined();
  });

  it('returns undefined when the marker points at the child itself', () => {
    expect(resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({ context: { sessionId: CHILD, turnId: 'om_turn_1' }, row: { larkAppId: APP } }),
    )).toBeUndefined();
  });

  it('returns undefined for a session belonging to another bot', () => {
    expect(resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({ context: { sessionId: PARENT, turnId: 'om_turn_1' }, row: { larkAppId: 'cli_other' } }),
    )).toBeUndefined();
  });

  it('returns undefined when the origin session row is unknown', () => {
    expect(resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({ context: { sessionId: PARENT, turnId: 'om_turn_1' }, row: undefined }),
    )).toBeUndefined();
  });
});

describe('writeHeadlessOrigin', () => {
  it('writes a resolved origin and clears stale fields on an unattributed dispatch', () => {
    const target: { originSessionId?: string; originTurnId?: string; originOpenId?: string } = {
      originSessionId: 'old-parent',
      originTurnId: 'om_old',
      originOpenId: 'ou_old',
    };
    writeHeadlessOrigin(target, { sessionId: PARENT, turnId: 'om_turn_1', openId: 'ou_alice' });
    expect(target).toEqual({ originSessionId: PARENT, originTurnId: 'om_turn_1', originOpenId: 'ou_alice' });

    writeHeadlessOrigin(target, undefined);
    expect(target).toEqual({});
  });

  it('drops turn and person fields when only the session resolves', () => {
    const target: { originSessionId?: string; originTurnId?: string; originOpenId?: string } = {
      originSessionId: 'old-parent',
      originTurnId: 'om_old',
      originOpenId: 'ou_old',
    };
    writeHeadlessOrigin(target, { sessionId: PARENT });
    expect(target).toEqual({ originSessionId: PARENT });
  });
});

describe('headless record origin round-trip', () => {
  it('persists origin fields through save and read', () => {
    const record = createHeadlessRecord({
      id: 'hl_origin_roundtrip',
      sessionId: CHILD,
      larkAppId: APP,
      title: 'origin round-trip',
    });
    record.originSessionId = PARENT;
    record.originTurnId = 'om_turn_1';
    record.originOpenId = 'ou_alice';
    saveHeadlessSession(record);

    expect(readHeadlessSession('hl_origin_roundtrip')).toMatchObject({
      originSessionId: PARENT,
      originTurnId: 'om_turn_1',
      originOpenId: 'ou_alice',
    });
  });
});
