import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import * as grantStore from '../src/services/grant-store.js';
import * as quotaDedup from '../src/services/quota-dedup.js';
import { resolveCurrentTurnProvenance } from '../src/core/current-turn-provenance.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { registryTurnMayAuthenticateHuman } from '../src/core/reply-target.js';
import {
  CARD_CLICK_TURN_ACTION,
  CardClickNonceStore,
  admitCardClickSender,
  buildCardClickTurnCard,
  issueCardClickTurn,
  parseCardClickTurnPost,
  readCardClickTurnClaims,
  signCardClickTurnPayload,
} from '../src/services/card-click-turn.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import {
  acceptCardClickTurn,
  resolveCardClickTurnQuota,
  type CardClickBoundSession,
  type CardClickTurnRuntimeDeps,
} from '../src/services/card-click-turn-runtime.js';

const SECRET = 'test-secret';
const APP = 'cli_app';
const NOW = 1_700_000_000_000;
const QUOTA_ALLOWED = { outcome: 'allowed' } as const;
const QUOTA_DENIED = { outcome: 'denied' } as const;
const QUOTA_HANDLED = { outcome: 'handled' } as const;

function issue(overrides: Partial<Parameters<typeof issueCardClickTurn>[0]> = {}) {
  const issued = issueCardClickTurn({
    secret: SECRET,
    larkAppId: APP,
    prompt: 'do the thing',
    chatId: 'oc_chat',
    workingDir: '/tmp',
    now: NOW,
    nonce: 'nonce-nonce-nonce',
    ...overrides,
  });
  if (!issued.ok) throw new Error(issued.error);
  return issued;
}

/** A signed「下一步」continuation token bound to a chat and an existing session. */
function issueNextStep(overrides: Partial<Parameters<typeof issueCardClickTurn>[0]> = {}) {
  const issued = issueCardClickTurn({
    secret: SECRET,
    larkAppId: APP,
    prompt: 'next prompt',
    chatId: 'oc_chat',
    sessionId: 'sess-id-1',
    chatType: 'p2p',
    purpose: 'next_step',
    now: NOW,
    nonce: 'next-step-nonce-01',
    ...overrides,
  });
  if (!issued.ok) throw new Error(issued.error);
  return issued;
}

describe('card click turn token', () => {
  it('round-trips a signed payload and rejects tampering', () => {
    const issued = issue();
    expect(readCardClickTurnClaims(issued.payload, issued.sig, SECRET, NOW).ok).toBe(true);
    const tampered = issued.payload.replace('do the thing', 'do something else');
    expect(readCardClickTurnClaims(tampered, issued.sig, SECRET, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(readCardClickTurnClaims(issued.payload, issued.sig, 'other-secret', NOW)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a payload that is not the canonical encoding even when its own signature matches', () => {
    const issued = issue();
    const spaced = issued.payload.replace(',', ', ');
    const sig = signCardClickTurnPayload(spaced, SECRET);
    expect(spaced).not.toBe(issued.payload);
    expect(readCardClickTurnClaims(spaced, sig, SECRET, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects an expired token before a caller could treat it as a replay', () => {
    const issued = issue({ ttlMs: 60_000 });
    expect(readCardClickTurnClaims(issued.payload, issued.sig, SECRET, issued.claims.exp)).toEqual({ ok: false, reason: 'expired' });
    const store = CardClickNonceStore.open();
    expect(store.consume(issued.claims.nonce, issued.claims.exp, NOW)).toBe('ok');
  });

  it('persists a consumed nonce across a new store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'card-click-nonce-'));
    const now = Date.now();
    try {
      const file = join(dir, 'nonces.json');
      const first = CardClickNonceStore.open(file);
      expect(first.consume('nonce-nonce-nonce', now + 60_000, now)).toBe('ok');
      const second = CardClickNonceStore.open(file);
      expect(second.consume('nonce-nonce-nonce', now + 60_000, now)).toBe('replayed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not drop a nonce consumed by another store on the same file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'card-click-nonce-'));
    const now = Date.now();
    const exp = now + 60_000;
    try {
      const file = join(dir, 'nonces.json');
      const first = CardClickNonceStore.open(file);
      const second = CardClickNonceStore.open(file);
      expect(first.consume('nonce-aaaaaaaaaaaa', exp, now)).toBe('ok');
      expect(second.consume('nonce-bbbbbbbbbbbb', exp, now)).toBe('ok');
      const reloaded = CardClickNonceStore.open(file);
      expect(reloaded.consume('nonce-aaaaaaaaaaaa', exp, now)).toBe('replayed');
      expect(reloaded.consume('nonce-bbbbbbbbbbbb', exp, now)).toBe('replayed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases one nonce for every store on the file, leaving the others used', () => {
    const dir = mkdtempSync(join(tmpdir(), 'card-click-nonce-'));
    const now = Date.now();
    const exp = now + 60_000;
    try {
      const file = join(dir, 'nonces.json');
      const first = CardClickNonceStore.open(file);
      expect(first.consume('nonce-aaaaaaaaaaaa', exp, now)).toBe('ok');
      expect(first.consume('nonce-bbbbbbbbbbbb', exp, now)).toBe('ok');
      CardClickNonceStore.open(file).release('nonce-aaaaaaaaaaaa');
      const reloaded = CardClickNonceStore.open(file);
      expect(reloaded.consume('nonce-aaaaaaaaaaaa', exp, now)).toBe('ok');
      expect(reloaded.consume('nonce-bbbbbbbbbbbb', exp, now)).toBe('replayed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires exactly one target and an absolute working directory', () => {
    expect(issueCardClickTurn({ secret: SECRET, larkAppId: APP, prompt: 'x', now: NOW }).ok).toBe(false);
    expect(issueCardClickTurn({
      secret: SECRET, larkAppId: APP, prompt: 'x', chatId: 'oc_a', sessionId: '12345678-1234-1234-1234-123456789012', now: NOW,
    }).ok).toBe(false);
    expect(issueCardClickTurn({
      secret: SECRET, larkAppId: APP, prompt: 'x', chatId: 'oc_a', workingDir: 'relative', now: NOW,
    }).ok).toBe(false);
    expect(issueCardClickTurn({
      secret: SECRET, larkAppId: APP, prompt: 'x', chatId: 'oc_a', workingDir: '/tmp/../etc', now: NOW,
    }).ok).toBe(false);
  });

  it.each([
    'schedule:task_1:123e4567-e89b-42d3-a456-426614174000',
    'om_root#model-123e4567-e89b-42d3-a456-426614174000',
    'workflow-event:run.part_1:7',
  ])('round-trips an editable response turn id: %s', turnId => {
    const issued = issue({
      chatId: undefined, sessionId: 'sess-id-1', workingDir: undefined, responseToTurnId: turnId,
    });
    expect(issued.claims.responseToTurnId).toBe(turnId);
    expect(readCardClickTurnClaims(issued.payload, issued.sig, SECRET, NOW)).toMatchObject({ ok: true });
  });

  it('signs a purpose-bound next-step token with both chat and session', () => {
    const issued = issueNextStep();
    expect(issued.claims).toMatchObject({
      purpose: 'next_step', chatId: 'oc_chat', sessionId: 'sess-id-1', chatType: 'p2p',
    });
    expect(issued.payload).toBe(JSON.stringify([
      1, APP, 'next prompt', 'oc_chat', 'sess-id-1', '', 'p2p', 'next-step-nonce-01', NOW + 3_600_000, '', 'next_step',
    ]));
    const read = readCardClickTurnClaims(issued.payload, issued.sig, SECRET, NOW);
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.claims.purpose).toBe('next_step');
  });

  it('rejects a next-step token that tampers with the purpose marker or chat', () => {
    const issued = issueNextStep();
    const tamperedPurpose = issued.payload.replace('"next_step"', '"generic"');
    expect(readCardClickTurnClaims(tamperedPurpose, issued.sig, SECRET, NOW))
      .toEqual({ ok: false, reason: 'bad_signature' });
    const otherChat = issueNextStep({ chatId: 'oc_other' });
    expect(readCardClickTurnClaims(otherChat.payload, issued.sig, SECRET, NOW))
      .toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects next-step issuance without chat/session/chatType or with a working dir', () => {
    expect(issueCardClickTurn({ secret: SECRET, larkAppId: APP, prompt: 'x', sessionId: 'sess-id-1', chatType: 'p2p', purpose: 'next_step', now: NOW }).ok).toBe(false);
    expect(issueCardClickTurn({ secret: SECRET, larkAppId: APP, prompt: 'x', chatId: 'oc_chat', chatType: 'p2p', purpose: 'next_step', now: NOW }).ok).toBe(false);
    expect(issueCardClickTurn({ secret: SECRET, larkAppId: APP, prompt: 'x', chatId: 'oc_chat', sessionId: 'sess-id-1', purpose: 'next_step', now: NOW }).ok).toBe(false);
    expect(issueCardClickTurn({
      secret: SECRET, larkAppId: APP, prompt: 'x', chatId: 'oc_chat', sessionId: 'sess-id-1',
      chatType: 'p2p', purpose: 'next_step', workingDir: '/tmp', now: NOW,
    }).ok).toBe(false);
  });

  it('keeps legacy tokens readable: editable response slot without purpose, generic payload', () => {
    const editable = issue({
      chatId: undefined, workingDir: undefined, sessionId: 'sess-id-1', responseToTurnId: 'om_turn_1',
    });
    expect(editable.payload.split(',')).toHaveLength(10);
    const readEditable = readCardClickTurnClaims(editable.payload, editable.sig, SECRET, NOW);
    expect(readEditable.ok).toBe(true);
    if (readEditable.ok) expect(readEditable.claims.purpose).toBeUndefined();

    const generic = issue();
    expect(generic.payload.split(',')).toHaveLength(9);
    const readGeneric = readCardClickTurnClaims(generic.payload, generic.sig, SECRET, NOW);
    expect(readGeneric.ok).toBe(true);
    if (readGeneric.ok) expect(readGeneric.claims.purpose).toBeUndefined();
  });

  it('builds a callback button that carries the signed payload', () => {
    const issued = issue();
    const card = buildCardClickTurnCard({
      title: '发起一轮对话', prompt: issued.claims.prompt, buttonLabel: '开始', payload: issued.payload, sig: issued.sig,
    });
    const elements = card.elements as Array<{ tag: string; actions?: Array<{ value: Record<string, string> }> }>;
    const button = elements.find(el => el.tag === 'action')?.actions?.[0];
    expect(button?.value).toEqual({ action: CARD_CLICK_TURN_ACTION, payload: issued.payload, sig: issued.sig });
  });

  it('parses a post body without inventing a second target', () => {
    expect(parseCardClickTurnPost({ prompt: ' hi ', sessionId: '12345678-abcd-abcd-abcd-1234567890ab', postChatId: 'oc_post' })).toMatchObject({
      ok: true, prompt: ' hi ', sessionId: '12345678-abcd-abcd-abcd-1234567890ab', postChatId: 'oc_post',
    });
    expect(parseCardClickTurnPost({ prompt: 'hi', sessionId: '12345678-abcd-abcd-abcd-1234567890ab' })).toEqual({ ok: false, error: 'invalid_post_chat' });
    expect(parseCardClickTurnPost({ prompt: 'hi', chatId: 'oc_a', sessionId: '12345678-abcd-abcd-abcd-1234567890ab' })).toEqual({ ok: false, error: 'target_required' });
  });
});

describe('admitCardClickSender', () => {
  const base = { openId: 'ou_clicker', isBotOrApp: false, talk: { allowed: true, reason: 'allowedUser' }, canOperate: true, grantBlocked: false };

  it('never accepts a missing or bot identity', () => {
    expect(admitCardClickSender({ ...base, openId: undefined }).reason).toBe('no_identity');
    expect(admitCardClickSender({ ...base, isBotOrApp: true }).reason).toBe('bot_or_app');
  });

  it('requires talk, operate, and the grant-command gate', () => {
    expect(admitCardClickSender({ ...base, talk: { allowed: false, reason: 'blocked' } }).reason).toBe('blocked');
    expect(admitCardClickSender({ ...base, talk: { allowed: false, reason: 'none' } }).reason).toBe('not_allowed');
    expect(admitCardClickSender({ ...base, grantBlocked: true }).reason).toBe('grant_blocked');
    expect(admitCardClickSender({ ...base, canOperate: false }).reason).toBe('cannot_operate');
    expect(admitCardClickSender(base)).toEqual({ ok: true, senderOpenId: 'ou_clicker' });
  });

  it('skips only operate for an explicitly bound talk-only continuation, still enforcing talk and grant', () => {
    expect(admitCardClickSender({ ...base, canOperate: false, requireOperate: false }))
      .toEqual({ ok: true, senderOpenId: 'ou_clicker' });
    expect(admitCardClickSender({ ...base, canOperate: false, requireOperate: false, talk: { allowed: false, reason: 'none' } })
      .reason).toBe('not_allowed');
    expect(admitCardClickSender({ ...base, canOperate: false, requireOperate: false, grantBlocked: true })
      .reason).toBe('grant_blocked');
    // Default stays strict: a caller that forgets the flag still needs operate.
    expect(admitCardClickSender({ ...base, canOperate: false }).reason).toBe('cannot_operate');
  });
});

describe('acceptCardClickTurn', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function harness(overrides: Partial<CardClickTurnRuntimeDeps> = {}) {
    const started: Array<{ senderOpenId: string; prompt: string; session: CardClickBoundSession }> = [];
    const created: Array<{ senderOpenId: string; chatType: string }> = [];
    const sessions = new Map<string, CardClickBoundSession>();
    const deps: CardClickTurnRuntimeDeps = {
      now: () => NOW,
      secret: () => SECRET,
      nonces: CardClickNonceStore.open(),
      isBotOrApp: () => false,
      evaluateTalk: () => ({ allowed: true, reason: 'allowedUser' }),
      canOperate: () => true,
      grantCommandRestriction: () => ({ blocked: false }),
      findSession: (_app, claims) => sessions.get(claims.sessionId ?? claims.chatId ?? ''),
      createSession: async (_app, _claims, senderOpenId, chatType) => {
        created.push({ senderOpenId, chatType });
        const session: CardClickBoundSession = {
          sessionId: 'created-session-id-0001',
          chatId: 'oc_chat',
          chatType,
          workingDir: '/tmp',
          live: { ownerOpenId: 'ou_owner', creatorOpenId: 'ou_creator' },
        };
        return { ok: true, session, created: true };
      },
      discardCreatedSession: async () => {},
      workingDirReady: dir => dir === '/tmp',
      setWorkingDir: (session, dir) => { session.workingDir = dir; },
      sessionBlockedShape: () => 'ok',
      enforceTalkQuota: vi.fn(async () => QUOTA_ALLOWED),
      startTurn: async (session, args) => {
        started.push({ senderOpenId: args.senderOpenId, prompt: args.prompt, session });
        return { ok: true, turnId: 'cct_test' };
      },
      ...overrides,
    };
    return { deps, started, created, sessions };
  }

  it('starts the turn as the clicker and does not read the session owner', async () => {
    const { deps, started, sessions } = harness();
    sessions.set('sess-id-1', {
      sessionId: 'sess-id-1',
      chatId: 'oc_chat',
      chatType: 'group',
      workingDir: '/tmp',
      live: { ownerOpenId: 'ou_owner', creatorOpenId: 'ou_creator' },
    });
    const issued = issue({ chatId: undefined, sessionId: 'sess-id-1', workingDir: undefined });
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    await accepted.run();
    expect(started.map(call => ({ senderOpenId: call.senderOpenId, prompt: call.prompt }))).toEqual([{
      senderOpenId: 'ou_clicker',
      prompt: 'do the thing',
    }]);
    expect(started[0]?.session.live).toEqual({ ownerOpenId: 'ou_owner', creatorOpenId: 'ou_creator' });
  });

  it('does not start a turn or create a session for a bot or app clicker', async () => {
    const { deps, started, created } = harness({ isBotOrApp: () => true });
    const issued = issue();
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_bot', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'bot_or_app' });
    expect(started).toEqual([]);
    expect(created).toEqual([]);
  });

  it('rejects a card that expires while assistant-group admission is awaiting Lark', async () => {
    let now = NOW;
    const issued = issue({ ttlMs: 60_000 });
    let finishAdmission!: () => void;
    const assistantGroupAdmitted = vi.fn(() => new Promise<boolean>(resolve => {
      finishAdmission = () => { now = issued.claims.exp; resolve(true); };
    }));
    const { deps, created, started } = harness({ now: () => now, assistantGroupAdmitted });

    const pending = acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    finishAdmission();
    expect(await pending).toEqual({ ok: false, reason: 'expired' });
    expect(created).toEqual([]);
    expect(started).toEqual([]);
  });

  it('refuses a missing session id instead of spawning another session', async () => {
    const { deps, created } = harness();
    const issued = issue({ chatId: undefined, sessionId: 'missing-session-id', workingDir: undefined });
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'session_not_found' });
    expect(created).toEqual([]);
  });

  it('creates a chat session owned by the clicker', async () => {
    const { deps, created, started } = harness();
    const issued = issue({ chatType: 'p2p' });
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', operatorUnionId: 'on_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    await accepted.run();
    expect(created).toEqual([{ senderOpenId: 'ou_clicker', chatType: 'p2p' }]);
    expect(started[0]?.senderOpenId).toBe('ou_clicker');
  });

  it('rejects a second click of the same button', async () => {
    const { deps, started } = harness();
    const issued = issue();
    const first = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(first.ok).toBe(true);
    const second = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(second).toEqual({ ok: false, reason: 'replayed' });
    expect(started).toEqual([]);
  });

  it('does not consume an expired token', async () => {
    const consumed = vi.fn(() => 'ok' as const);
    const { deps } = harness({ now: () => NOW + 3_600_000, nonces: { consume: consumed } });
    const issued = issue({ ttlMs: 60_000 });
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'expired' });
    expect(consumed).not.toHaveBeenCalled();
  });

  it('rejects a working directory that does not match the session', async () => {
    const { deps, started } = harness();
    const sessions = new Map<string, CardClickBoundSession>();
    sessions.set('oc_chat', {
      sessionId: 'sess', chatId: 'oc_chat', chatType: 'group', workingDir: '/tmp', live: {},
    });
    deps.findSession = (_app, claims) => sessions.get(claims.chatId ?? '');
    const issued = issue({ workingDir: '/tmp' });
    const rewritten = issueCardClickTurn({
      secret: SECRET, larkAppId: APP, prompt: 'do the thing', chatId: 'oc_chat', workingDir: '/var', now: NOW, nonce: 'other-nonce-nonce',
    });
    expect(rewritten.ok).toBe(true);
    if (!rewritten.ok) return;
    deps.workingDirReady = () => true;
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: rewritten.payload, sig: rewritten.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'working_dir_mismatch' });
    expect(started).toEqual([]);
    expect(issued.ok).toBe(true);
  });

  it('applies talk, operate, and grant checks against the target chat', async () => {
    const talk = vi.fn(() => ({ allowed: true, reason: 'globalGrant' }));
    const operate = vi.fn(() => true);
    const grant = vi.fn(() => ({ blocked: true }));
    const { deps, started } = harness({
      evaluateTalk: talk,
      canOperate: operate,
      grantCommandRestriction: grant,
    });
    const issued = issue();
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', operatorUnionId: 'on_member', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'grant_blocked' });
    expect(talk).toHaveBeenCalledWith(APP, 'oc_chat', 'ou_clicker', 'group', 'on_member');
    expect(operate).toHaveBeenCalledWith(APP, 'oc_chat', 'ou_clicker', 'on_member');
    expect(grant).toHaveBeenCalledWith(APP, 'oc_chat', 'ou_clicker', 'group');
    expect(started).toEqual([]);
  });

  it('rejects a token minted for a different bot before any turn starts', async () => {
    const { deps, started, created } = harness();
    const issued = issue();
    const accepted = await acceptCardClickTurn({
      larkAppId: 'cli_other', operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'app_mismatch' });
    expect(started).toEqual([]);
    expect(created).toEqual([]);
  });

  it('requires a working directory before creating a session', async () => {
    const { deps, created } = harness();
    const issued = issue({ workingDir: undefined });
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'working_dir_required' });
    expect(created).toEqual([]);
  });

  it('rejects a principal-lane session before the nonce is consumed', async () => {
    const consumed = vi.fn(() => 'ok' as const);
    const { deps, started } = harness({
      nonces: { consume: consumed },
      sessionBlockedShape: () => 'principal_lane',
    });
    const issued = issue();
    const accepted = await acceptCardClickTurn({
      larkAppId: APP, operatorOpenId: 'ou_clicker', payload: issued.payload, sig: issued.sig,
    }, deps);
    expect(accepted).toEqual({ ok: false, reason: 'principal_lane' });
    expect(consumed).not.toHaveBeenCalled();
    expect(started).toEqual([]);
  });

  describe('signed p2p next-step continuation', () => {
    function p2pHarness(overrides: Partial<CardClickTurnRuntimeDeps> = {}) {
      const h = harness({
        canOperate: () => false,
        evaluateTalk: () => ({ allowed: true, reason: 'p2pOpen' }),
        ...overrides,
      });
      h.sessions.set('sess-id-1', {
        sessionId: 'sess-id-1', chatId: 'oc_chat', chatType: 'p2p', anchorId: 'om_root', live: {},
      });
      return h;
    }

    function acceptNextStep(deps: CardClickTurnRuntimeDeps, payload: { payload: string; sig: string }, extra: Record<string, unknown> = {}) {
      return acceptCardClickTurn({
        larkAppId: APP,
        operatorOpenId: 'ou_guest',
        operatorUnionId: 'on_guest',
        callbackChatId: 'oc_chat',
        payload: payload.payload,
        sig: payload.sig,
        ...extra,
      }, deps);
    }

    it('lets a p2pOpen non-operator continue their own DM through the signed token', async () => {
      const { deps, started } = p2pHarness();
      const issued = issueNextStep();
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      expect(accepted.chatId).toBe('oc_chat');
      expect(accepted.sessionId).toBe('sess-id-1');
      await accepted.run();
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ senderOpenId: 'ou_guest', prompt: 'next prompt' });
    });

    it('runs the same quota gate as an ordinary DM message, keyed by the nonce', async () => {
      const enforceTalkQuota = vi.fn(async () => QUOTA_ALLOWED);
      const { deps } = p2pHarness({ enforceTalkQuota });
      const issued = issueNextStep();
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted.ok).toBe(true);
      expect(enforceTalkQuota).toHaveBeenCalledWith(expect.objectContaining({
        larkAppId: APP,
        chatId: 'oc_chat',
        anchor: 'om_root',
        senderOpenId: 'ou_guest',
        memberUnionId: 'on_guest',
        chatType: 'p2p',
        messageId: `cardclick:${issued.claims.nonce}`,
        prompt: 'next prompt',
      }));
    });

    it('rejects a forwarded card clicked in another chat before any talk/quota work', async () => {
      const enforceTalkQuota = vi.fn(async () => QUOTA_ALLOWED);
      const talk = vi.fn(() => ({ allowed: true, reason: 'p2pOpen' }));
      const { deps, started } = p2pHarness({ enforceTalkQuota, evaluateTalk: talk });
      const issued = issueNextStep();
      const accepted = await acceptNextStep(deps, issued, { callbackChatId: 'oc_other' });
      expect(accepted).toEqual({ ok: false, reason: 'chat_mismatch' });
      expect(talk).not.toHaveBeenCalled();
      expect(enforceTalkQuota).not.toHaveBeenCalled();
      expect(started).toEqual([]);
    });

    it('rejects a callback without the stamped chat id', async () => {
      const { deps, started } = p2pHarness();
      const issued = issueNextStep();
      const accepted = await acceptNextStep(deps, issued, { callbackChatId: undefined });
      expect(accepted).toEqual({ ok: false, reason: 'chat_mismatch' });
      expect(started).toEqual([]);
    });

    it('rejects a token whose signed chatId belongs to another session chat', async () => {
      const { deps, started } = p2pHarness();
      const issued = issueNextStep({ chatId: 'oc_other' });
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted).toEqual({ ok: false, reason: 'chat_mismatch' });
      expect(started).toEqual([]);
    });

    it('keeps canOperate for a group next-step button even with a valid chat match', async () => {
      const { deps, started } = p2pHarness();
      deps.findSession = (_app, claims) => claims.sessionId === 'sess-id-1'
        ? { sessionId: 'sess-id-1', chatId: 'oc_chat', chatType: 'group', live: {} }
        : undefined;
      const issued = issueNextStep({ chatType: 'group' });
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted).toEqual({ ok: false, reason: 'cannot_operate' });
      expect(started).toEqual([]);
    });

    it('still accepts a group next-step button for an operator (generic gate unchanged)', async () => {
      const { deps, started } = p2pHarness({ canOperate: () => true });
      deps.findSession = (_app, claims) => claims.sessionId === 'sess-id-1'
        ? { sessionId: 'sess-id-1', chatId: 'oc_chat', chatType: 'group', live: {} }
        : undefined;
      const issued = issueNextStep({ chatType: 'group' });
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      await accepted.run();
      expect(started).toHaveLength(1);
    });

    it('keeps the grant-command and blocked-user gates on the talk-only path', async () => {
      const blocked = p2pHarness({ grantCommandRestriction: () => ({ blocked: true }) });
      expect(await acceptNextStep(blocked.deps, issueNextStep()))
        .toEqual({ ok: false, reason: 'grant_blocked' });

      const banned = p2pHarness({ evaluateTalk: () => ({ allowed: false, reason: 'blocked' }) });
      expect(await acceptNextStep(banned.deps, issueNextStep({ nonce: 'next-step-nonce-02' })))
        .toEqual({ ok: false, reason: 'blocked' });
    });

    it('denies when quota rejects and releases the nonce so a later click can retry', async () => {
      const enforceTalkQuota = vi.fn(async () => QUOTA_DENIED);
      const { deps } = p2pHarness({ enforceTalkQuota });
      const issued = issueNextStep();
      const denied = await acceptNextStep(deps, issued);
      expect(denied).toEqual({ ok: false, reason: 'quota_denied' });
      enforceTalkQuota.mockResolvedValueOnce(QUOTA_ALLOWED);
      const retried = await acceptNextStep(deps, issued);
      expect(retried.ok).toBe(true);
    });

    it('forwards a real handled gate verdict once and keeps the nonce consumed', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'card-click-handled-gate-'));
      dirs.push(dir);
      const marker = join(dir, 'forwarded.txt');
      const script = join(dir, 'handled.js');
      writeFileSync(script, `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(marker)}, 'forwarded\\n');
        console.log(JSON.stringify({ decision: 'deny', handled: true, reason: 'forwarded' }));
      `);
      process.env.BOTMUX_HOOKS_JSON = JSON.stringify([{
        event: 'prompt.submit', mode: 'sync', command: `${process.execPath} ${script}`,
      }]);
      try {
        const { evaluatePromptGate } = await import('../src/services/hook-runner.js');
        const enforceTalkQuota = vi.fn(() => resolveCardClickTurnQuota(async onHandled => {
          const decision = await evaluatePromptGate('prompt.submit', { content: 'next prompt' });
          if (decision.handled) onHandled();
          return decision.allowed;
        }));
        const { deps, started } = p2pHarness({ enforceTalkQuota });
        const issued = issueNextStep();

        expect(await acceptNextStep(deps, issued)).toEqual({ ok: false, reason: 'handled' });
        expect(await acceptNextStep(deps, issued)).toEqual({ ok: false, reason: 'replayed' });
        expect(enforceTalkQuota).toHaveBeenCalledTimes(1);
        expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual(['forwarded']);
        expect(started).toEqual([]);
      } finally {
        delete process.env.BOTMUX_HOOKS_JSON;
      }
    });

    it('does not turn an adapter failure after handled into a retryable denial', async () => {
      await expect(resolveCardClickTurnQuota(async onHandled => {
        onHandled();
        throw new Error('after handoff');
      })).resolves.toEqual(QUOTA_HANDLED);
      await expect(resolveCardClickTurnQuota(async () => {
        throw new Error('before decision');
      })).resolves.toEqual(QUOTA_DENIED);
    });

    it('keeps the charge dedupe mark and releases the nonce for a definitive pre-IPC failure', async () => {
      const enforceTalkQuota = vi.fn(async () => QUOTA_ALLOWED);
      const { deps, started } = p2pHarness({
        enforceTalkQuota,
        startTurn: async () => ({ ok: false, reason: 'delivery_failed', delivered: false }),
      });
      const issued = issueNextStep();
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      const failed = await accepted.run();
      expect(failed).toEqual({ ok: false, reason: 'delivery_failed' });
      expect(started).toEqual([]);

      // The nonce is released, but the charge mark is retained so the retry is
      // idempotent (covered end-to-end with the real quota store below).
      const retry = await acceptNextStep(deps, issued);
      expect(retry.ok).toBe(true);
      expect(enforceTalkQuota).toHaveBeenCalledTimes(2);
    });

    it('keeps the nonce consumed when startTurn throws (uncertain handoff)', async () => {
      const { deps } = p2pHarness({
        startTurn: async () => { throw new Error('post-handoff boom'); },
      });
      const issued = issueNextStep();
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      await expect(accepted.run()).resolves.toEqual({ ok: false, reason: 'delivery_unknown' });
      // An escaped error may mean the worker already received the payload:
      // a second click must be refused as a replay, not executed again.
      const replay = await acceptNextStep(deps, issued);
      expect(replay).toEqual({ ok: false, reason: 'replayed' });
    });

    it('keeps the nonce consumed for a delivered-unknown result', async () => {
      const { deps } = p2pHarness({
        startTurn: async () => ({ ok: false, reason: 'delivery_unknown', delivered: true }),
      });
      const issued = issueNextStep({ nonce: 'next-step-unknown-01' });
      const accepted = await acceptNextStep(deps, issued);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      expect(await accepted.run()).toEqual({ ok: false, reason: 'delivery_unknown' });
      expect(await acceptNextStep(deps, issued)).toEqual({ ok: false, reason: 'replayed' });
    });

    it('enforces nextStepCurrent staleness for editable legacy response tokens', async () => {
      const { deps } = p2pHarness({ nextStepCurrent: () => false });
      const issued = issue({
        chatId: undefined, workingDir: undefined, sessionId: 'sess-id-1', responseToTurnId: 'om_turn_1',
        nonce: 'legacy-editable-01',
      });
      const accepted = await acceptNextStep(deps, issued, { editedPrompt: 'new text' });
      expect(accepted).toEqual({ ok: false, reason: 'stale_next_step' });
    });

    it('allows a legacy editable token (no purpose field) on the same p2p path', async () => {
      const { deps, started } = p2pHarness({ nextStepCurrent: () => true });
      const issued = issue({
        chatId: undefined, workingDir: undefined, sessionId: 'sess-id-1', responseToTurnId: 'om_turn_1',
        nonce: 'legacy-editable-02',
      });
      const accepted = await acceptNextStep(deps, issued, { editedPrompt: 'edited text' });
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      await accepted.run();
      expect(started[0]?.prompt).toBe('edited text');
    });

    it('keeps generic workingDir card tokens on canOperate even in p2p chats', async () => {
      const { deps } = p2pHarness();
      const issued = issue({ nonce: 'generic-nonce-01' });
      const accepted = await acceptCardClickTurn({
        larkAppId: APP, operatorOpenId: 'ou_guest', callbackChatId: 'oc_other',
        payload: issued.payload, sig: issued.sig,
      }, deps);
      expect(accepted).toEqual({ ok: false, reason: 'cannot_operate' });
    });

    it('does not let a mismatched callback chat block an operator on a generic token', async () => {
      const { deps, started } = p2pHarness({ canOperate: () => true });
      const issued = issue({ nonce: 'generic-nonce-02' });
      const accepted = await acceptCardClickTurn({
        larkAppId: APP, operatorOpenId: 'ou_owner', callbackChatId: 'oc_forwarded_group',
        payload: issued.payload, sig: issued.sig,
      }, deps);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      await accepted.run();
      expect(started).toHaveLength(1);
    });

    it('replays are still rejected after a successful p2p continuation', async () => {
      const { deps } = p2pHarness();
      const issued = issueNextStep();
      const first = await acceptNextStep(deps, issued);
      expect(first.ok).toBe(true);
      const second = await acceptNextStep(deps, issued);
      expect(second).toEqual({ ok: false, reason: 'replayed' });
    });

    it('limit=1 grant: a failed delivery retries idempotently without spending a second unit', async () => {
      // Real persisted grant store + real charge dedupe (no quota mocks).
      const dir = mkdtempSync(join(tmpdir(), 'cct-quota-'));
      vi.stubEnv('BOTS_CONFIG', join(dir, 'bots.json'));
      vi.stubEnv('SESSION_DATA_DIR', dir);
      registry.__testOnly_resetBotRegistry();
      quotaDedup._resetForTest();
      const quotaKey = grantStore.chatQuotaKey('oc_chat', 'ou_guest');
      writeFileSync(join(dir, 'bots.json'), JSON.stringify([{
        larkAppId: APP,
        larkAppSecret: 's',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_chat: ['ou_guest'] },
        quotaState: { [quotaKey]: { limit: 1, used: 0 } },
      }]), 'utf8');
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
      let consumes = 0;
      const realGate = async (input: { messageId: string; chatId: string; senderOpenId: string }) => {
        const charge = quotaDedup.beginCharge(APP, input.messageId);
        if (charge === 'pending') return QUOTA_DENIED;
        if (charge === 'done') return QUOTA_ALLOWED; // same nonce retry: idempotent
        consumes += 1;
        const quota = await grantStore.consumeQuota(APP, grantStore.chatQuotaKey(input.chatId, input.senderOpenId));
        if (!quota.allow) { quotaDedup.abortCharge(APP, input.messageId); return QUOTA_DENIED; }
        quotaDedup.commitCharge(APP, input.messageId);
        return QUOTA_ALLOWED;
      };
      const startTurn = vi.fn()
        .mockResolvedValueOnce({ ok: false, reason: 'delivery_failed', delivered: false })
        .mockResolvedValueOnce({ ok: true, turnId: 'cct_retry_ok' });
      try {
        const { deps } = p2pHarness({ enforceTalkQuota: realGate, startTurn });
        const issued = issueNextStep({ nonce: 'next-step-quota-limit1' });
        const first = await acceptNextStep(deps, issued);
        expect(first.ok).toBe(true);
        if (!first.ok) return;
        expect(await first.run()).toEqual({ ok: false, reason: 'delivery_failed' });

        // Retry after the definitive failure: same charge marker is reused.
        const second = await acceptNextStep(deps, issued);
        expect(second.ok).toBe(true);
        if (!second.ok) return;
        expect(await second.run()).toEqual({ ok: true, turnId: 'cct_retry_ok' });

        expect(consumes).toBe(1);
        expect(registry.getBot(APP).config.quotaState[quotaKey]).toMatchObject({ limit: 1, used: 1 });
        // Persisted bots.json agrees (real store, not just in-memory).
        const persisted = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))[0];
        expect(persisted.quotaState[quotaKey]).toMatchObject({ limit: 1, used: 1 });
      } finally {
        registry.__testOnly_resetBotRegistry();
        quotaDedup._resetForTest();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('card click turn provenance', () => {
  it('resolves the clicker from lastCallerOpenId even though cct_ is outside the human registry', () => {
    const root = mkdtempSync(join(tmpdir(), 'card-click-prov-'));
    const dataDir = join(root, 'sessions');
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    try {
      const turnId = 'cct_11111111-2222-4333-8444-555555555555';
      expect(registryTurnMayAuthenticateHuman({}, turnId)).toBe(false);
      const procStart = readProcessStartIdentity(process.pid);
      if (!procStart) throw new Error('test process start identity unavailable');
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: 'sess-click', turnId, procStart,
      }));
      seedPersistedSessionRows(dataDir, 'cli_app', {
        'sess-click': {
          sessionId: 'sess-click',
          status: 'active',
          scope: 'chat',
          larkAppId: 'cli_app',
          chatId: 'oc_chat',
          chatType: 'group',
          rootMessageId: 'oc_chat',
          ownerOpenId: 'ou_previous',
          lastCallerOpenId: 'ou_clicker',
          quoteTargetId: turnId,
          currentReplyTarget: { turnId, rootMessageId: 'oc_chat' },
        },
      });
      expect(resolveCurrentTurnProvenance({ dataDir, startPid: process.pid })).toMatchObject({
        sessionId: 'sess-click',
        turnId,
        callerOpenId: 'ou_clicker',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
