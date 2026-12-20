import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDispatchCompletionBrief } from '../src/core/dispatch.js';
import { createDispatchReportBinding, dispatchRootRegistration } from '../src/core/dispatch-report-binding.js';
import { authorizeReportSessionRelayRequest } from '../src/core/report-session-relay.js';
import {
  deliverWithDispatchTurnProtocol,
  dispatchTurnProtocolContextForInbound,
  dispatchTurnProtocolRegistration,
  dispatchTurnProtocolStorePath,
  hasBoundDispatchKickoff,
  readDispatchReportKickoff,
  resolveDispatchTurnProtocol,
  selectDispatchKickoffContent,
  type DispatchTurnProtocolRequest,
} from '../src/core/dispatch-turn-protocol.js';

const secret = 'fleet-binding-secret';
const relay: DispatchTurnProtocolRequest = { dispatchRoot: 'om_root', resultDelivery: 'relay', sameTopicSendEnabled: false };
let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'dispatch-turn-protocol-')); });
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });

const deliver = (send: () => Promise<string>, protocol = relay) => deliverWithDispatchTurnProtocol({
  dataDir, secret, sourceAppId: 'cli_source', chatId: 'oc_task', rootId: 'om_root',
  targetAppIds: ['cli_worker'], protocol, send,
});
const inbound = (overrides: Partial<Parameters<typeof dispatchTurnProtocolContextForInbound>[0]> = {}) =>
  dispatchTurnProtocolContextForInbound({
    dataDir, loadSecret: () => secret, appId: 'cli_worker', chatId: 'oc_task',
    rootId: 'om_root', messageId: 'om_kickoff', zeroInjection: false, waitMs: 0, ...overrides,
  });

describe('dispatch completion protocol as hidden turn context', () => {
  const registration = (overrides: Partial<Parameters<typeof dispatchTurnProtocolRegistration>[0]> = {}) =>
    dispatchTurnProtocolRegistration({ dataDir, secret, appId: 'cli_worker', chatId: 'oc_task', rootId: 'om_root',
      messageId: 'om_kickoff', sourceAppId: 'cli_source', ...overrides });
  it('separates never registered, pending, bound and invalid message registrations', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10_000);
    expect(registration()).toBe('absent');
    let release!: (id: string) => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const sending = deliver(() => { started(); return new Promise<string>(resolve => { release = resolve; }); });
    await ready;
    expect(registration()).toBe('pending');
    vi.setSystemTime(41_000);
    expect(registration()).toBe('absent');
    release('om_kickoff'); await sending;
    expect(registration()).toBe('bound');
    expect(registration({ sourceAppId: 'cli_other' })).toBe('invalid');
    expect(registration({ secret: 'wrong' })).toBe('invalid');
    expect(registration({ chatId: 'oc_wrong' })).toBe('invalid');
    expect(registration({ rootId: 'om_wrong' })).toBe('invalid');
    expect(registration({ appId: 'cli_other' })).toBe('absent');
    expect(registration({ messageId: 'om_unregistered' })).toBe('absent');
    vi.setSystemTime(10_000 + 7 * 24 * 60 * 60_000);
    expect(registration()).toBe('invalid');
  });
  it('gives the receiving turn the same report instructions the inline footer had', async () => {
    await deliver(async () => 'om_kickoff');
    const context = await inbound();
    const inlineFooter = buildDispatchCompletionBrief({ brief: '', dispatchRootId: 'om_root',
      exactReportRootEnabled: true, sameTopicSendEnabled: false, kickoffId: 'om_kickoff' }).trim();
    expect(context).toContain(inlineFooter);
    expect(context).toMatch(/botmux report --dispatch-root om_root --dispatch-kickoff om_kickoff\b/);
    expect(context).toContain('不要在本话题 @ 来源 bot');
  });

  it.each([
    ['publish', false, '--delivery publish', false],
    ['publish-and-relay', false, '--delivery publish-and-relay', false],
    ['relay', true, 'botmux send --no-mention', true],
  ] as const)('renders %s (same-topic copy=%s)', async (resultDelivery, sameTopicSendEnabled, expected, hasCopy) => {
    await deliver(async () => 'om_kickoff', { dispatchRoot: 'om_root', resultDelivery, sameTopicSendEnabled });
    const context = await inbound();
    expect(context).toContain(expected);
    expect(context.includes('— 原话题留档 —')).toBe(hasCopy);
  });

  it('applies only to the exact bound message, addressed bot, chat and thread', async () => {
    await deliver(async () => 'om_kickoff');
    expect(await inbound({ messageId: 'om_human_followup' })).toBe('');
    expect(await inbound({ appId: 'cli_bystander' })).toBe('');
    expect(await inbound({ chatId: 'oc_other' })).toBe('');
    expect(await inbound({ rootId: 'om_other_root' })).toBe('');
    expect(await inbound({ zeroInjection: true })).toBe('');
  });

  it('waits for the binding when the Lark event overtakes the send response', async () => {
    let releaseSend!: (id: string) => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const sending = deliver(() => new Promise<string>(resolve => { releaseSend = resolve; started(); }));
    // The pending record is written before the post starts; wait for that
    // barrier instead of a fixed delay so releaseSend is always assigned.
    await ready;
    const receiving = inbound({ waitMs: 2000 });
    setTimeout(() => releaseSend('om_kickoff'), 100);
    await sending;
    expect(await receiving).toContain('botmux report --dispatch-root om_root');
  });

  it('does not wait at all for ordinary messages with no pending kickoff', async () => {
    const started = Date.now();
    expect(await inbound({ waitMs: 5000 })).toBe('');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('drops the pending record when the provider definitively rejects the post', async () => {
    const rejected = Object.assign(new Error('reply rejected'), { response: { status: 403 } });
    await expect(deliver(async () => { throw rejected; })).rejects.toBe(rejected);
    expect(JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8'))).toEqual({});
  });

  it.each([
    'dispatch_origin_changed_before_provider',
    'origin_not_sendable',
  ])('drops the pending successor when a pre-provider fence (%s) stops the post and restores the old bound kickoff', async fenceCode => {
    // The previous redispatch already bound om_old and its receiver accepted it.
    await deliver(async () => 'om_old');
    const fenceError = Object.assign(
      new Error('dispatch origin changed before provider effect'),
      { code: fenceCode },
    );
    // The successor's pending is written before send; the local fence throws
    // before any Lark provider call, so no replacement kickoff exists.
    await expect(deliver(async () => { throw fenceError; })).rejects.toBe(fenceError);
    const store = JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(store).some(key => key.startsWith('pending:'))).toBe(false);
    expect(readDispatchReportKickoff({
      dataDir, secret, appId: 'cli_worker', chatId: 'oc_task', rootId: 'om_root',
    })).toMatchObject({ kind: 'bound', messageId: 'om_old', requiresExact: false });
  });

  it('blocks on a legacy-format pending successor that carries no reportEpoch', () => {
    // Rolling-upgrade shape: records written by the pre-epoch version, signed
    // with the same fleet secret. A later unresolved pending must stay a fence.
    const legacySigned = (payload: Record<string, unknown>) => ({
      payload,
      signature: createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url'),
    });
    const legacyPayload = (issuedAt: number, deliveryId: string, messageId?: string) => ({
      dispatchRoot: 'om_root',
      resultDelivery: 'relay',
      sameTopicSendEnabled: false,
      domain: 'botmux.dispatch-turn-protocol.v1',
      deliveryId,
      issuedAt,
      sourceAppId: 'cli_source',
      chatId: 'oc_task',
      rootId: 'om_root',
      targetAppIds: ['cli_worker'],
      ...(messageId ? { messageId } : {}),
    });
    const successorDeliveryId = randomUUID();
    const store: Record<string, unknown> = {
      om_old: legacySigned(legacyPayload(1000, randomUUID(), 'om_old')),
      [`pending:${successorDeliveryId}`]: legacySigned(legacyPayload(2000, successorDeliveryId)),
    };
    writeFileSync(dispatchTurnProtocolStorePath(dataDir), JSON.stringify(store));
    expect(readDispatchReportKickoff({
      dataDir, secret, appId: 'cli_worker', chatId: 'oc_task', rootId: 'om_root',
    })).toEqual({ kind: 'unavailable' });
  });

  it('does not block on a legacy pending older than the current bound head', () => {
    const legacySigned = (payload: Record<string, unknown>) => ({
      payload,
      signature: createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url'),
    });
    const legacyPayload = (issuedAt: number, deliveryId: string, messageId?: string) => ({
      dispatchRoot: 'om_root',
      resultDelivery: 'relay',
      sameTopicSendEnabled: false,
      domain: 'botmux.dispatch-turn-protocol.v1',
      deliveryId,
      issuedAt,
      sourceAppId: 'cli_source',
      chatId: 'oc_task',
      rootId: 'om_root',
      targetAppIds: ['cli_worker'],
      ...(messageId ? { messageId } : {}),
    });
    const staleDeliveryId = randomUUID();
    const store: Record<string, unknown> = {
      om_old: legacySigned(legacyPayload(1000, randomUUID(), 'om_old')),
      [`pending:${staleDeliveryId}`]: legacySigned(legacyPayload(500, staleDeliveryId)),
    };
    writeFileSync(dispatchTurnProtocolStorePath(dataDir), JSON.stringify(store));
    expect(readDispatchReportKickoff({
      dataDir, secret, appId: 'cli_worker', chatId: 'oc_task', rootId: 'om_root',
    })).toMatchObject({ kind: 'bound', messageId: 'om_old' });
  });

  it('blocks a later epoch-less pending successor against an epoch-bearing bound head (mixed formats)', () => {
    // Rolling upgrade mixed store: the new version bound om_old with
    // reportEpoch=1 (issuedAt=1000); an older writer then left a later
    // unsigned-epoch pending (issuedAt=2000). Epoch-first ordering must not
    // make the legacy pending look older than the epoch head.
    const signed = (payload: Record<string, unknown>) => ({
      payload,
      signature: createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url'),
    });
    const headDeliveryId = randomUUID();
    const pendingDeliveryId = randomUUID();
    const store: Record<string, unknown> = {
      om_old: signed({
        dispatchRoot: 'om_root',
        resultDelivery: 'relay',
        sameTopicSendEnabled: false,
        domain: 'botmux.dispatch-turn-protocol.v1',
        deliveryId: headDeliveryId,
        issuedAt: 1000,
        sourceAppId: 'cli_source',
        chatId: 'oc_task',
        rootId: 'om_root',
        targetAppIds: ['cli_worker'],
        messageId: 'om_old',
        reportEpoch: 1,
      }),
      [`pending:${pendingDeliveryId}`]: signed({
        dispatchRoot: 'om_root',
        resultDelivery: 'relay',
        sameTopicSendEnabled: false,
        domain: 'botmux.dispatch-turn-protocol.v1',
        deliveryId: pendingDeliveryId,
        issuedAt: 2000,
        sourceAppId: 'cli_source',
        chatId: 'oc_task',
        rootId: 'om_root',
        targetAppIds: ['cli_worker'],
      }),
    };
    writeFileSync(dispatchTurnProtocolStorePath(dataDir), JSON.stringify(store));
    expect(readDispatchReportKickoff({
      dataDir, secret, appId: 'cli_worker', chatId: 'oc_task', rootId: 'om_root',
    })).toEqual({ kind: 'unavailable' });
  });

  it('keeps the later epoch-less pending during prune even though the epoch head sorts newer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000_000_000);
    const signed = (payload: Record<string, unknown>) => ({
      payload,
      signature: createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url'),
    });
    const headDeliveryId = randomUUID();
    const pendingDeliveryId = randomUUID();
    const store: Record<string, unknown> = {
      om_old: signed({
        dispatchRoot: 'om_root',
        resultDelivery: 'relay',
        sameTopicSendEnabled: false,
        domain: 'botmux.dispatch-turn-protocol.v1',
        deliveryId: headDeliveryId,
        issuedAt: 1000,
        sourceAppId: 'cli_source',
        chatId: 'oc_task',
        rootId: 'om_root',
        targetAppIds: ['cli_worker'],
        messageId: 'om_old',
        reportEpoch: 1,
      }),
      [`pending:${pendingDeliveryId}`]: signed({
        dispatchRoot: 'om_root',
        resultDelivery: 'relay',
        sameTopicSendEnabled: false,
        domain: 'botmux.dispatch-turn-protocol.v1',
        deliveryId: pendingDeliveryId,
        issuedAt: 2000,
        sourceAppId: 'cli_source',
        chatId: 'oc_task',
        rootId: 'om_root',
        targetAppIds: ['cli_worker'],
      }),
    };
    writeFileSync(dispatchTurnProtocolStorePath(dataDir), JSON.stringify(store));
    // Any new delivery runs prune at the start of its registry update. With
    // the fake clock both seeded records are far past TTL; the legacy pending
    // must survive because it is the unresolved successor fence.
    await deliver(async () => 'om_prune');
    const after = JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(after)).toContain(`pending:${pendingDeliveryId}`);
  });

  it('ignores records that are not signed with the fleet secret', async () => {
    await deliver(async () => 'om_kickoff');
    const path = dispatchTurnProtocolStorePath(dataDir);
    const store = JSON.parse(readFileSync(path, 'utf8'));
    store.om_kickoff.payload.dispatchRoot = 'om_attacker';
    writeFileSync(path, JSON.stringify(store));
    expect(await resolveDispatchTurnProtocol({ dataDir, secret, appId: 'cli_worker', chatId: 'oc_task',
      rootId: 'om_root', messageId: 'om_kickoff', waitMs: 0 })).toBeUndefined();
    expect(await inbound({ loadSecret: () => 'other-secret' })).toBe('');
  });

  it('degrades to no context when the secret cannot be loaded', async () => {
    await deliver(async () => 'om_kickoff');
    expect(await inbound({ loadSecret: () => { throw new Error('unsafe secret'); } })).toBe('');
  });

  it('keeps botmux report on the source session route, never an @ in the target topic', async () => {
    await deliver(async () => 'om_kickoff');
    const context = await inbound();
    const root = /botmux report --dispatch-root (om_[A-Za-z0-9_-]+)/.exec(context)?.[1];
    expect(root).toBe('om_root');
    expect(context).not.toMatch(/<at |@ou_|user_id=/);
    // The command the worker runs resolves through the dispatch binding to the
    // dispatching session — the same route as before the footer moved.
    const decision = authorizeReportSessionRelayRequest({
      raw: { sessionId: 'session-worker', dispatchRoot: root, content: '子项目完成', originCapability: 'c'.repeat(64) },
      trustedHost: false,
      session: { sessionId: 'session-worker', larkAppId: 'cli_worker', chatId: 'oc_task', receiver: false,
        scope: 'thread', rootMessageId: 'om_root',
        liveOrigin: { capability: 'c'.repeat(64), turnId: 'om_kickoff', dispatchAttempt: 1 }, quoteTargetId: 'om_kickoff' },
      selfLarkAppId: 'cli_worker',
      registry: { om_root: { orchAppId: 'cli_source', orchSessionId: 'session-source', title: 'task',
        reportBinding: createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetLarkAppId: 'cli_source',
          targetSessionId: 'session-source', sourceName: 'task', issuedAt: '2026-11-06T00:00:00.000Z' }) } },
      bindingSecret: secret,
    });
    expect(decision).toMatchObject({ ok: true, delivery: 'relay',
      target: { larkAppId: 'cli_source', sessionId: 'session-source' } });
  });
});

describe('report protocol only for registered dispatch roots', () => {
  const registry = (entries: Record<string, unknown>) =>
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(entries));
  const binding = (root: string, key = secret) => ({ orchAppId: 'cli_source', orchSessionId: 'session-source',
    reportBinding: createDispatchReportBinding(key, { dispatchRoot: root, targetLarkAppId: 'cli_source',
      targetSessionId: 'session-source', sourceName: 'task', issuedAt: '2026-11-06T00:00:00.000Z' }) });
  const registration = (root: string) => dispatchRootRegistration({ dataDir, dispatchRoot: root, secret });

  it('classifies registered, missing, forged and unreadable registries', () => {
    expect(registration('om_root')).toBe('unregistered'); // no registry file at all
    registry({ om_root: binding('om_root'), om_forged: binding('om_forged', 'other-secret') });
    expect(registration('om_root')).toBe('registered');
    // A secretary watch / human-started topic never gets an entry.
    expect(registration('om_watched_topic')).toBe('unregistered');
    expect(registration('om_forged')).toBe('unregistered');
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), '{ torn');
    expect(registration('om_root')).toBe('unknown');
  });

  const inline = 'brief + — 完成回报 — footer';
  const visible = 'brief only';
  const body = { rootId: 'om_root', content: inline, visibleContent: visible, targetAppIds: ['cli_worker'] };

  it('drops the protocol entirely for an unregistered root (hidden or inline request)', () => {
    expect(selectDispatchKickoffContent({ ...body, completionProtocol: relay }, false)).toEqual({ content: visible });
    expect(selectDispatchKickoffContent(body, false)).toEqual({ content: visible });
  });

  it('keeps the protocol for a registered root: hidden when requested, inline otherwise', () => {
    expect(selectDispatchKickoffContent({ ...body, completionProtocol: relay }, true))
      .toEqual({ content: visible, protocol: relay });
    expect(selectDispatchKickoffContent(body, true)).toEqual({ content: inline });
    expect(selectDispatchKickoffContent({ ...body, completionProtocol: { ...relay, dispatchRoot: 'om_other' } }, true))
      .toEqual({ content: inline });
  });

  it('posts an older CLI body unchanged when it carries no brief-only copy', () => {
    expect(selectDispatchKickoffContent({ rootId: 'om_root', content: inline }, false)).toEqual({ content: inline });
  });
});

describe('bound dispatch kickoff as proof of a dispatch topic', () => {
  const proof = (overrides: Partial<Parameters<typeof hasBoundDispatchKickoff>[0]> = {}) => hasBoundDispatchKickoff({
    dataDir, secret, appId: 'cli_worker', chatId: 'oc_task', rootId: 'om_root', ...overrides });

  it('is true only for a bound kickoff into this topic for this bot', async () => {
    expect(proof()).toBe(false);
    await deliver(async () => 'om_kickoff');
    expect(proof()).toBe(true);
    expect(proof({ appId: 'cli_bystander' })).toBe(false);
    expect(proof({ rootId: 'om_other' })).toBe(false);
    expect(proof({ chatId: 'oc_other' })).toBe(false);
    expect(proof({ secret: 'other-secret' })).toBe(false);
  });

  it('does not count a pending (never posted) kickoff', async () => {
    await expect(deliver(async () => { throw new Error('reply failed'); })).rejects.toThrow();
    let release!: (id: string) => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const sending = deliver(() => new Promise<string>(resolve => { release = resolve; started(); }));
    // The pending record must exist before checking that it is not bound.
    await ready;
    try {
      expect(proof()).toBe(false);
    } finally {
      release('om_kickoff');
      await sending;
    }
    expect(proof()).toBe(true);
  });
});
