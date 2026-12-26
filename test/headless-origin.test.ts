import { describe, expect, it } from 'vitest';

import {
  resolveHeadlessTurnOrigin,
  writeHeadlessOrigin,
} from '../src/core/headless-origin.js';
import {
  createHeadlessRecord,
  readHeadlessSession,
  saveHeadlessSession,
} from '../src/services/headless-session-store.js';

const APP = 'cli_origin_test';
const CHILD = 'child-session-1';
const PARENT = 'parent-session-1';

function deps(overrides: {
  context?: { sessionId?: string; turnId?: string } | null;
  row?: { larkAppId: string; replyTargets?: Record<string, { senderOpenId?: string }>; lastCallerOpenId?: string };
} = {}) {
  return {
    findAncestor: () => overrides.context ?? null,
    readSession: () => overrides.row as never,
  };
}

describe('resolveHeadlessTurnOrigin', () => {
  it('resolves session, turn and person from the caller process ancestry', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: { sessionId: PARENT, turnId: 'om_turn_1' },
        row: {
          larkAppId: APP,
          replyTargets: { om_turn_1: { senderOpenId: 'ou_alice' } },
          lastCallerOpenId: 'ou_stale',
        },
      }),
    );
    expect(origin).toEqual({ sessionId: PARENT, turnId: 'om_turn_1', openId: 'ou_alice' });
  });

  it('falls back to the session last caller when the turn has no reply target', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({
        context: { sessionId: PARENT, turnId: 'om_turn_2' },
        row: { larkAppId: APP, lastCallerOpenId: 'ou_bob' },
      }),
    );
    expect(origin).toEqual({ sessionId: PARENT, turnId: 'om_turn_2', openId: 'ou_bob' });
  });

  it('records only the session when no turn or person can be resolved', () => {
    const origin = resolveHeadlessTurnOrigin(
      { callerPid: 4242, larkAppId: APP, childSessionId: CHILD },
      deps({ context: { sessionId: PARENT }, row: { larkAppId: APP } }),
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
