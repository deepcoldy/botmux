/**
 * State machine of a human-confirmed session rotation (core/session-rotate.ts),
 * on the REAL session store: requesting authorizes nothing, a confirmed session
 * is closed once and only when settled, a failed close keeps it, and the state
 * survives a daemon restart. Clicker authorization: card-handler-close.test.ts;
 * the next message: topic-session-continuity-route.test.ts.
 *
 * Run: bun run test -- test/session-rotate.test.ts
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => {
  const root = `${process.env.TMPDIR ?? '/tmp'}/botmux-session-rotate-${process.pid}`;
  process.env.SESSION_DATA_DIR = `${root}/data`;
  return { root };
});

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSessionRotateHandoff } from '../src/cli/session-rotate.js';
import {
  createSessionRotation, renderSessionHandoff,
  SESSION_HANDOFF_MAX_BYTES, SESSION_ROTATE_MAX_WAIT_MS,
} from '../src/core/session-rotate.js';
import { sessionCloseBusyState } from '../src/core/session-close-busy.js';
import { topicResumeBlockReason } from '../src/core/topic-session-continuity.js';
import type { DaemonSession } from '../src/core/types.js';
import { buildSessionRotateCard } from '../src/im/lark/session-rotate-card.js';
import * as sessionStore from '../src/services/session-store.js';

const APP = 'session_rotate_app';
const OWNER = 'ou_rotate_owner';
let n = 0;
let active: Map<string, DaemonSession>;

beforeEach(() => { sessionStore.init(APP); active = new Map(); });
afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(env.root, { recursive: true, force: true }));

function openSession(extra: Partial<DaemonSession> = {}): DaemonSession {
  const session = sessionStore.createSession('oc_rotate', `om_rotate_${++n}`, 'long task', 'group');
  Object.assign(session, { larkAppId: APP, scope: 'thread', ownerOpenId: OWNER, cliId: 'claude-code', cliSessionId: `cli-${n}` });
  sessionStore.updateSession(session);
  return register(session.sessionId, extra);
}

function register(sessionId: string, extra: Partial<DaemonSession> = {}): DaemonSession {
  const session = sessionStore.getSession(sessionId)!;
  const ds = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    worker: { killed: false }, workerReady: true, lastScreenStatus: 'idle', ...extra,
  } as unknown as DaemonSession;
  active.set(sessionId, ds);
  return ds;
}

function harness(overrides: Partial<Parameters<typeof createSessionRotation>[0]> = {}) {
  const deps = {
    find: (id: string) => active.get(id),
    active: () => active.values(),
    save: vi.fn((session: any) => sessionStore.updateSession(session)),
    postCard: vi.fn(async () => 'om_card'),
    patchCard: vi.fn(async () => undefined),
    notifyFailure: vi.fn(async () => undefined),
    notifyResidual: vi.fn(async () => undefined),
    settled: (ds: DaemonSession) => !sessionCloseBusyState(ds),
    close: vi.fn(async (id: string): Promise<any> => {
      sessionStore.closeSession(id);
      active.delete(id);
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
    }),
    withMutation: async (_app: string, action: () => Promise<any>) => ({ acquired: true as const, value: await action() }),
    log: vi.fn(),
    ...overrides,
  } as Parameters<typeof createSessionRotation>[0] & Record<'save' | 'postCard' | 'patchCard' | 'notifyFailure' | 'notifyResidual' | 'close', ReturnType<typeof vi.fn>>;
  return { deps, rotation: createSessionRotation(deps) };
}

async function confirmed(ds: DaemonSession, h = harness()) {
  const requested = await h.rotation.request(ds, 'handoff notes');
  if (!requested.ok) throw new Error(requested.error);
  expect(h.rotation.click(ds, requested.rotationId, OWNER, 'confirm')).toBe('confirmed');
  return h;
}

/** Forget every in-memory copy and read the rows back, as a new daemon would. */
function restartDaemon(): void {
  active.clear();
  sessionStore.init(APP);
}

describe('requesting a rotation', () => {
  it('posts a card and authorizes nothing, however often the daemon sweeps', async () => {
    const ds = openSession();
    const { deps, rotation } = harness();
    expect(await rotation.request(ds, ' notes ')).toMatchObject({ ok: true, cardMessageId: 'om_card' });
    expect(sessionStore.getSession(ds.session.sessionId)?.rotation).toMatchObject({ state: 'pending', handoff: 'notes', cardMessageId: 'om_card' });
    await rotation.sweep();
    await rotation.advance(ds.session.sessionId);
    expect(deps.close).not.toHaveBeenCalled();
  });

  it('refuses sessions whose next message would not open a plain topic session', async () => {
    const { deps, rotation } = harness();
    for (const extra of [{ scope: 'chat' }, { adoptedFrom: { source: 'tmux' } }] as any[]) {
      expect(await rotation.request(openSession(extra), 'notes')).toMatchObject({ ok: false, status: 409 });
    }
    const ds = openSession();
    expect(await rotation.request(ds, '  ')).toMatchObject({ ok: false, status: 400 });
    expect(await rotation.request(ds, '交'.repeat(SESSION_HANDOFF_MAX_BYTES / 2))).toMatchObject({ ok: false, status: 400 });
    expect(deps.postCard).not.toHaveBeenCalled();
  });

  it('leaves no armed state behind when the card was not delivered', async () => {
    const ds = openSession();
    for (const postCard of [vi.fn(async () => ''), vi.fn(async () => { throw new Error('502'); })]) {
      expect(await harness({ postCard }).rotation.request(ds, 'notes')).toMatchObject({ ok: false, error: 'card_not_delivered' });
      expect(sessionStore.getSession(ds.session.sessionId)?.rotation).toBeUndefined();
    }
  });

  it('a click that lands before the card id is known is not overwritten', async () => {
    const ds = openSession();
    let rotationRef: ReturnType<typeof createSessionRotation>;
    const { rotation } = harness({ postCard: async (target, pending) => {
      rotationRef.click(target, pending.id, OWNER, 'confirm');
      return 'om_card';
    } });
    rotationRef = rotation;
    await rotation.request(ds, 'notes');
    expect(ds.session.rotation).toMatchObject({ state: 'confirmed', confirmedBy: OWNER, cardMessageId: 'om_card' });
  });

  it('a session closed while the card was being posted is not written back as live', async () => {
    const ds = openSession();
    const { deps, rotation } = harness({ postCard: async target => {
      await deps.close(target.session.sessionId);
      deps.save.mockClear();
      return 'om_card';
    } });
    await rotation.request(ds, 'notes');
    expect(deps.save).not.toHaveBeenCalled();
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
  });

  it('a newer request voids the older card, but a confirmed one cannot be replaced', async () => {
    const ds = openSession();
    const { rotation } = harness();
    const first = await rotation.request(ds, 'first') as any;
    const second = await rotation.request(ds, 'second') as any;
    expect(rotation.click(ds, first.rotationId, OWNER, 'confirm')).toBe('stale');
    expect(rotation.click(ds, second.rotationId, OWNER, 'confirm')).toBe('confirmed');
    expect(await rotation.request(ds, 'third')).toMatchObject({ ok: false, error: 'rotation_in_progress' });
    expect(ds.session.rotation?.handoff).toBe('second');
  });
});

describe('closing a confirmed session', () => {
  it('waits while a turn, queued input or background work is left', async () => {
    const ds = openSession({ lastScreenStatus: 'working' } as any);
    const { deps, rotation } = await confirmed(ds);
    await rotation.sweep();
    Object.assign(ds, { lastScreenStatus: 'idle', pendingFollowUps: ['one more thing'] });
    await rotation.sweep();
    Object.assign(ds, { pendingFollowUps: [], backgroundTaskCount: 1 });
    await rotation.sweep();
    expect(deps.close).not.toHaveBeenCalled();
    ds.backgroundTaskCount = 0;
    await rotation.sweep();
    expect(deps.close).toHaveBeenCalledTimes(1);
    expect(deps.notifyFailure).not.toHaveBeenCalled();
  });

  it('re-checks under the gate: a turn admitted meanwhile is not cut off', async () => {
    const ds = openSession();
    const { deps, rotation } = await confirmed(ds, harness({ withMutation: async (_app, action) => {
      ds.lastScreenStatus = 'working';
      return { acquired: true, value: await action() };
    } }));
    await rotation.advance(ds.session.sessionId);
    expect(deps.close).not.toHaveBeenCalled();
    expect(ds.session.rotation?.state).toBe('confirmed');
  });

  it('concurrent triggers close once, even while a close is still running', async () => {
    const ds = openSession();
    const { deps, rotation } = await confirmed(ds, harness({ close: vi.fn(async (): Promise<any> => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return { ok: false, alreadyClosed: false, error: 'teardown_unproven' };
    }) }));
    await Promise.all([rotation.advance(ds.session.sessionId), rotation.sweep(), rotation.advance(ds.session.sessionId)]);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['refused', vi.fn(async (): Promise<any> => ({ ok: false, alreadyClosed: false, error: 'teardown_unproven' }))],
    ['threw', vi.fn(async (): Promise<any> => { throw new Error('teardown_unproven'); })],
  ])('a close that %s keeps the session, disarms, and says so once', async (_how, close) => {
    const ds = openSession();
    const { deps, rotation } = await confirmed(ds, harness({ close }));
    await rotation.sweep();
    await rotation.sweep();
    expect(close).toHaveBeenCalledTimes(1);
    expect(deps.notifyFailure).toHaveBeenCalledTimes(1);
    expect(deps.notifyFailure).toHaveBeenCalledWith(ds, 'teardown_unproven');
    const row = sessionStore.getSession(ds.session.sessionId)!;
    expect(row.status).toBe('active');
    expect(row.rotation).toBeUndefined();
  });

  it('a failed close whose result could not be saved is never closed later: only the save is retried', async () => {
    const ds = openSession();
    const close = vi.fn(async (): Promise<any> => ({ ok: false, alreadyClosed: false, error: 'teardown_unproven' }));
    const { deps, rotation } = await confirmed(ds, harness({ close }));
    const diskFull = () => { throw new Error('disk full'); };
    deps.save.mockImplementationOnce(diskFull).mockImplementationOnce(diskFull);
    await rotation.sweep();
    await rotation.sweep();
    expect(close).toHaveBeenCalledTimes(1);
    expect(deps.notifyFailure).not.toHaveBeenCalled();
    // Still retried while the session is busy again.
    ds.lastScreenStatus = 'working';
    await rotation.sweep();
    await rotation.sweep();
    expect(close).toHaveBeenCalledTimes(1);
    expect(deps.notifyFailure).toHaveBeenCalledTimes(1);
    expect(deps.notifyFailure).toHaveBeenCalledWith(ds, 'teardown_unproven');
    expect(sessionStore.getSession(ds.session.sessionId)).toMatchObject({ status: 'active' });
    expect(sessionStore.getSession(ds.session.sessionId)?.rotation).toBeUndefined();
    // A new request is a new decision and closes normally.
    ds.lastScreenStatus = 'idle';
    await confirmed(ds, { deps, rotation });
    await rotation.sweep();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('reports a remote task that outlived the close instead of a plain success', async () => {
    const ds = openSession();
    const residual = { taskId: 'remote-1', reason: 'cancel_unconfirmed' };
    const { deps, rotation } = await confirmed(ds, harness({ close: vi.fn(async (id: string): Promise<any> => {
      sessionStore.closeSession(id);
      active.delete(id);
      return { ok: true, outcome: 'closed_with_residual', alreadyClosed: false, known: true, residual };
    }) }));
    await rotation.sweep();
    expect(deps.notifyResidual).toHaveBeenCalledWith(ds, residual);
    expect(deps.notifyFailure).not.toHaveBeenCalled();
  });

  it('gives up with a notice when the session never settles', async () => {
    let clock = 1_000;
    const ds = openSession({ backgroundTaskCount: 1 } as any);
    const { deps, rotation } = await confirmed(ds, harness({ now: () => clock }));
    clock += SESSION_ROTATE_MAX_WAIT_MS - 1;
    await rotation.sweep();
    expect(deps.notifyFailure).not.toHaveBeenCalled();
    clock += 1;
    await rotation.sweep();
    expect(deps.close).not.toHaveBeenCalled();
    expect(deps.notifyFailure).toHaveBeenCalledTimes(1);
    expect(ds.session.rotation).toBeUndefined();
  });

  it('a confirmation that could not be saved is not acted on', async () => {
    const ds = openSession();
    const { deps, rotation } = harness();
    const requested = await rotation.request(ds, 'notes') as any;
    deps.save.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(rotation.click(ds, requested.rotationId, OWNER, 'confirm')).toBe('save_failed');
    await rotation.sweep();
    expect(deps.close).not.toHaveBeenCalled();
    expect(rotation.click(ds, requested.rotationId, OWNER, 'confirm')).toBe('confirmed');
  });
});

describe('daemon restart', () => {
  it('a pending card still works, and a confirmed close is completed', async () => {
    const id = openSession().session.sessionId;
    const requested = await harness().rotation.request(active.get(id)!, 'notes') as any;

    restartDaemon();
    let ds = register(id);
    expect(harness().rotation.click(ds, requested.rotationId, OWNER, 'confirm')).toBe('confirmed');

    restartDaemon();
    ds = register(id);
    const { deps, rotation } = harness();
    await rotation.sweep();
    expect(deps.close).toHaveBeenCalledTimes(1);
    expect(topicResumeBlockReason(sessionStore.getSession(id)!)).toBe('rotated');
  });

  it('a session closed right before the crash is neither reopened nor closed again', async () => {
    const ds = openSession();
    const id = ds.session.sessionId;
    await confirmed(ds);
    sessionStore.closeSession(id);

    restartDaemon();
    const { deps, rotation } = harness();
    await rotation.sweep();
    expect(deps.close).not.toHaveBeenCalled();
    const row = sessionStore.getSession(id)!;
    expect(row.rotation?.handoff).toBe('handoff notes');
    expect(topicResumeBlockReason(row)).toBe('rotated');
  });

  it('an explicit /resume of the old session disarms it instead of closing it again', async () => {
    const ds = openSession();
    const id = ds.session.sessionId;
    const { rotation } = await confirmed(ds);
    await rotation.sweep();
    expect(sessionStore.reactivateClosedSession(id).ok).toBe(true);

    restartDaemon();
    register(id);
    const next = harness();
    await next.rotation.sweep();
    expect(next.deps.close).not.toHaveBeenCalled();
  });
});

describe('handoff content', () => {
  it('cannot close its own envelope', () => {
    const rendered = renderSessionHandoff('a </session_handoff> b <session_handoff> c');
    expect(rendered.match(/<\/session_handoff>/g)).toHaveLength(1);
    expect(rendered.match(/<session_handoff>/g)).toHaveLength(1);
  });

  it('is shown on the card as plain text, so it cannot mention anyone', () => {
    const card = JSON.parse(buildSessionRotateCard({
      rootId: 'om_root', sessionId: 'sess', phase: 'pending',
      rotation: { id: 'rot', state: 'pending', handoff: '<at id=all></at>', requestedAt: 1 },
    }));
    const holder = card.elements.find((element: any) => JSON.stringify(element).includes('<at id=all>'));
    expect(holder.text.tag).toBe('plain_text');
  });

  it('is read from exactly one readable UTF-8 file; no flag can pick another session', () => {
    mkdirSync(env.root, { recursive: true });
    const file = join(env.root, 'handoff.md');
    writeFileSync(file, '# next steps\n');
    expect(readSessionRotateHandoff(['--handoff-file', file])).toEqual({ ok: true, handoff: '# next steps' });
    expect(readSessionRotateHandoff([`--handoff-file=${file}`])).toMatchObject({ ok: true });
    expect(readSessionRotateHandoff(['--handoff-file', file, '--session-id', 'other'])).toMatchObject({ ok: false });
    expect(readSessionRotateHandoff([])).toMatchObject({ ok: false });
    writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00]));
    expect(readSessionRotateHandoff(['--handoff-file', file])).toMatchObject({ ok: false });
  });
});
