import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class { constructor(public opts: unknown) {} } }));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  replyMessage: vi.fn(async () => 'om_result'),
  isHumanOpenId: vi.fn(async () => true),
}));

import { registerBot, getBot, loadBotConfigs } from '../src/bot-registry.js';
import { evaluateBotTalk, canOperate, canTalk } from '../src/im/lark/event-dispatcher.js';
import { applyDelegatedGrants, resolveGrantDelegator } from '../src/im/lark/delegated-grant.js';
import { syncAllMemberships } from '../src/dashboard/federation-spoke-api.js';
import { handleFederationApi } from '../src/dashboard/federation-api.js';
import { registerDeployment, removeDeployment } from '../src/services/federation-store.js';
import { addMembership, removeMembership, listMemberships } from '../src/services/federation-membership-store.js';
import { getDeploymentIdentity } from '../src/services/deployment-identity.js';
import { recordBotUnionId } from '../src/services/bot-union-ids-store.js';
import { computeBotAdminUnions, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { refreshFederationHubRosters } from '../src/services/federation-hub-roster.js';
import { FEDERATION_TRUST_ROSTER_GRACE_MS } from '../src/services/federation-roster.js';
import { trustsFederatedSameOwnerBot } from '../src/services/federated-bot-trust.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { replyMessage } from '../src/im/lark/client.js';

const receiver = { larkAppId: 'cli_receiver', larkAppSecret: 'secret', cliId: 'codex', allowedUsers: ['on_owner'] };
const sender = { larkAppId: 'cli_remote', larkAppSecret: 'secret', cliId: 'codex', allowedUsers: ['on_owner'] };
const remoteActor = { senderIds: ['ou_remote', sender.larkAppId], senderUnionId: 'on_remote_bot' };
let root: string, hub: string, spoke: string, hubId: string, spokeId: string, token: string;

async function publish(directory: string, appId: string, admins: string[]) {
  const { snapshot } = await computeBotAdminUnions(admins, new Map(admins.map(admin => [admin, 'ou_owner'])), async () => 'on_owner');
  writeBotAdminUnions(directory, appId, snapshot);
}

function configure(directory: string, bots: unknown[]) {
  const path = join(directory, 'bots.json');
  writeFileSync(path, JSON.stringify(bots));
  process.env.BOTS_CONFIG = path;
}

async function request(directory: string, url: string, init?: RequestInit): Promise<Response> {
  const target = new URL(url);
  const body = init?.body;
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const req = { method: init?.method ?? 'GET', url: target.pathname, headers,
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(String(body)); } };
  let status = 200, result = '';
  const res = { setHeader() {}, writeHead(code: number) { status = code; },
    end(content = '') { result = String(content); }, get statusCode() { return status; }, set statusCode(code: number) { status = code; } };
  await handleFederationApi(req as any, res as any, target, { dataDir: directory,
    liveBots: () => loadBotConfigs().map(bot => ({ larkAppId: bot.larkAppId,
      botName: bot.larkAppId, cliId: 'codex', larkTransportEnabled: !bot.apiOnly })) });
  return new Response(result, { status });
}

const wire: typeof fetch = async (input, init) => {
  const previous = process.env.BOTS_CONFIG;
  process.env.BOTS_CONFIG = join(hub, 'bots.json');
  try { return await request(hub, String(input), init); }
  finally { process.env.BOTS_CONFIG = previous; }
};

async function sync(admins: string[] = sender.allowedUsers, apiOnly = false) {
  configure(spoke, [{ ...sender, allowedUsers: admins, apiOnly }]);
  await publish(spoke, sender.larkAppId, admins);
  expect(await syncAllMemberships(spoke, wire)).toEqual({ synced: 1, failed: 0 });
  configure(hub, [receiver]);
}

beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-12T01:00:00Z'));
  root = mkdtempSync(join(tmpdir(), 'federated-owner-'));
  hub = join(root, 'hub'); spoke = join(root, 'spoke');
  hubId = getDeploymentIdentity(hub).deploymentId;
  spokeId = getDeploymentIdentity(spoke).deploymentId;
  token = registerDeployment(hub, 'default', { deploymentId: spokeId, name: 'spoke', bots: [],
    callbackUrl: 'http://spoke', delegationToken: 'delegation' }).syncToken;
  addMembership(spoke, { hubUrl: 'http://hub', teamId: 'default', teamName: 'team', syncToken: token,
    delegationToken: 'delegation', deploymentId: spokeId });
  writeFileSync(join(spoke, 'bots-info.json'), JSON.stringify([{ ...sender, botName: 'remote' }]));
  recordBotUnionId(spoke, sender.larkAppId, remoteActor.senderUnionId);
  configure(hub, [receiver]);
  const bot = registerBot(loadBotConfigs()[0]); bot.resolvedAllowedUsers = ['ou_owner']; bot.botOpenId = 'ou_self';
  process.env.SESSION_DATA_DIR = hub;
  await publish(hub, receiver.larkAppId, receiver.allowedUsers);
  await sync();
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); delete process.env.BOTS_CONFIG; delete process.env.SESSION_DATA_DIR;
  rmSync(root, { recursive: true, force: true }); });

describe('federated same-owner talk-only collaboration', () => {
  it('uses real sync and roster metadata to authorize remote conversation, never management', async () => {
    expect(evaluateBotTalk(receiver.larkAppId, 'oc_new', 'ou_remote', remoteActor.senderUnionId).allowed).toBe(true);
    expect(canOperate(receiver.larkAppId, 'oc_new', 'ou_remote', remoteActor.senderUnionId)).toBe(false);
    expect(evaluateBotTalk(receiver.larkAppId, 'oc_new', 'ou_spoof', 'on_spoof').allowed).toBe(false);
  });

  it('rejects a locally configured app advertised as remote even with fresh same-owner proof', () => {
    expect(trustsFederatedSameOwnerBot(hub, receiver.larkAppId, receiver.allowedUsers, remoteActor.senderUnionId)).toBe(true);
    configure(hub, [receiver, sender]);
    expect(trustsFederatedSameOwnerBot(hub, receiver.larkAppId, receiver.allowedUsers, remoteActor.senderUnionId)).toBe(false);
  });

  it('rejects a federation advertisement attributed to the receiving deployment itself', () => {
    expect(trustsFederatedSameOwnerBot(hub, receiver.larkAppId, receiver.allowedUsers, remoteActor.senderUnionId)).toBe(true);
    removeDeployment(hub, 'default', spokeId);
    registerDeployment(hub, 'default', { deploymentId: hubId, name: 'self', bots: [{
      larkAppId: sender.larkAppId, botName: 'self-advertised', botUnionId: remoteActor.senderUnionId,
      adminUnionIds: ['on_owner'], larkTransportEnabled: true,
    }] });
    expect(trustsFederatedSameOwnerBot(hub, receiver.larkAppId, receiver.allowedUsers, remoteActor.senderUnionId)).toBe(false);
  });

  it('delegates only chat grants to mentioned people, without management or global access', async () => {
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBe('federatedSameOwnerBot');
    const message = { chat_id: 'oc_new', message_id: 'om_start', message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 @_user_2' }), mentions: [
        { key: '@_user_1', id: { open_id: 'ou_self' } }, { key: '@_user_2', id: { open_id: 'ou_guest' } },
      ] };
    expect(await applyDelegatedGrants(receiver.larkAppId, message, { chatType: 'group', ...remoteActor })).toEqual(['ou_guest']);
    expect(canTalk(receiver.larkAppId, 'oc_new', 'ou_guest')).toBe(true);
    expect(canTalk(receiver.larkAppId, 'oc_other', 'ou_guest')).toBe(false);
    expect(canOperate(receiver.larkAppId, 'oc_new', 'ou_guest')).toBe(false);
    expect(getBot(receiver.larkAppId).config.allowedUsers).toEqual(['on_owner']);
  });

  it.each(['on_stranger', 'on_owner,on_stranger'])('rejects other or partially shared administrators: %s', async admins => {
    await sync(admins.split(','));
    expect(evaluateBotTalk(receiver.larkAppId, 'oc_new', 'ou_remote', remoteActor.senderUnionId).allowed).toBe(false);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('revokes trust immediately on opt-out, blacklist, leaving, missing metadata and staleness', async () => {
    getBot(receiver.larkAppId).config.trustSameOwnerBots = false;
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    getBot(receiver.larkAppId).config.trustSameOwnerBots = true;
    getBot(receiver.larkAppId).resolvedBlockedUsers = ['ou_remote'];
    expect(evaluateBotTalk(receiver.larkAppId, 'oc_new', 'ou_remote', remoteActor.senderUnionId).allowed).toBe(false);
    getBot(receiver.larkAppId).resolvedBlockedUsers = [];
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    await sync([], true);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    removeDeployment(hub, 'default', spokeId);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('supports a member receiver using a fresh authenticated roster and invalidates rotated credentials', async () => {
    writeFileSync(join(spoke, 'bots-info.json'), '[]');
    await sync();
    configure(hub, [sender]);
    writeFileSync(join(hub, 'bots-info.json'), JSON.stringify([{ ...sender, botName: 'remote' }]));
    recordBotUnionId(hub, sender.larkAppId, 'on_remote_bot');
    await publish(hub, sender.larkAppId, sender.allowedUsers);
    configure(spoke, [receiver]); process.env.SESSION_DATA_DIR = spoke;
    await publish(spoke, receiver.larkAppId, receiver.allowedUsers);
    await refreshFederationHubRosters(spoke, wire);
    expect(evaluateBotTalk(receiver.larkAppId, 'oc_new', 'ou_remote', remoteActor.senderUnionId).allowed).toBe(true);
    const membership = listMemberships(spoke)[0];
    addMembership(spoke, { ...membership, syncToken: 'rotated' });
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    removeMembership(spoke, membership.hubUrl, membership.teamId);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('rejects missing administrator proofs and local administrator changes', async () => {
    rmSync(join(spoke, 'bot-admin-unions', sender.larkAppId + '.json'), { force: true });
    configure(spoke, [sender]);
    await syncAllMemberships(spoke, wire);
    configure(hub, [receiver]);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    await sync();
    configure(hub, [{ ...receiver, allowedUsers: ['on_other'] }]);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('does not trust a partial administrator proof on the receiver', () => {
    const path = join(hub, 'bot-admin-unions', receiver.larkAppId + '.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...saved, exact: false }));
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('does not trust API-only applications even when their administrators match', async () => {
    await sync(sender.allowedUsers, true);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it.each([
    { adminUnionIds: ['on_owner'], larkTransportEnabled: false },
    { adminUnionIds: ['on_owner', 123], larkTransportEnabled: true },
    { larkTransportEnabled: true },
  ])('rejects incomplete or non-chat advertisements at the real sync boundary: %j', async metadata => {
    const synced = await request(hub, 'http://hub/api/federation/sync', { method: 'POST',
      headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ syncToken: token, bots: [{
        larkAppId: sender.larkAppId, botName: 'remote', botUnionId: remoteActor.senderUnionId, ...metadata,
      }] }) });
    expect(synced.ok).toBe(true);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('does not renew an already committed grant when its notification fails and the message is replayed', async () => {
    vi.mocked(replyMessage).mockRejectedValueOnce(new Error('notification_offline'));
    const message = { chat_id: 'oc_partial', message_id: 'om_partial', message_type: 'text', content: '{}', mentions: [
      { key: '@self', id: { open_id: 'ou_self' } }, { key: '@guest', id: { open_id: 'ou_guest' } },
    ] };
    expect(await applyDelegatedGrants(receiver.larkAppId, message, { chatType: 'group', ...remoteActor })).toEqual(['ou_guest']);
    const saved = readFileSync(join(hub, 'bots.json'), 'utf8');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await applyDelegatedGrants(receiver.larkAppId, message, { chatType: 'group', ...remoteActor })).toEqual([]);
    expect(readFileSync(join(hub, 'bots.json'), 'utf8')).toBe(saved);
    expect(canTalk(receiver.larkAppId, 'oc_partial', 'ou_guest')).toBe(true);
  });

  it.each([sender.larkAppId, 'cli_other'])('rejects ambiguous union identities advertised by %s on another deployment', async appId => {
    registerDeployment(hub, 'default', { deploymentId: 'duplicate', name: 'duplicate', bots: [{
      larkAppId: appId, botName: 'duplicate', botUnionId: remoteActor.senderUnionId,
      adminUnionIds: ['on_owner'], larkTransportEnabled: true,
    }] });
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('rejects one app advertised on different deployments even when their union identities differ', () => {
    registerDeployment(hub, 'default', { deploymentId: 'other-machine', name: 'other', bots: [{
      larkAppId: sender.larkAppId, botName: 'duplicate', botUnionId: 'on_other_bot',
      adminUnionIds: ['on_owner'], larkTransportEnabled: true,
    }] });
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('allows sibling members through the real authenticated hub roster, riding out transient hub failures within a bounded grace', async () => {
    const member = join(root, 'member');
    const memberId = getDeploymentIdentity(member).deploymentId;
    const memberToken = registerDeployment(hub, 'default', { deploymentId: memberId, name: 'member', bots: [],
      callbackUrl: 'http://member', delegationToken: 'member-delegation' }).syncToken;
    addMembership(member, { hubUrl: 'http://hub', teamId: 'default', teamName: 'team', syncToken: memberToken,
      delegationToken: 'member-delegation', deploymentId: memberId });
    configure(member, [receiver]); process.env.SESSION_DATA_DIR = member;
    await publish(member, receiver.larkAppId, receiver.allowedUsers);
    await refreshFederationHubRosters(member, wire);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBe('federatedSameOwnerBot');
    // hub 一时连不上（断网、5xx）：沿用最后一份验证过的名单，不把同主人的 Bot 当陌生 Bot。
    await vi.advanceTimersByTimeAsync(90_000);
    await refreshFederationHubRosters(member, (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBe('federatedSameOwnerBot');
    await refreshFederationHubRosters(member, (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBe('federatedSameOwnerBot');
    // hub 明确拒绝（凭据失效、被移出团队）：立即作废，不走宽限。
    await refreshFederationHubRosters(member, (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    await refreshFederationHubRosters(member, wire);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBe('federatedSameOwnerBot');
    // 宽限有上限：一直拉不到新名单，到期后不再放行。
    await vi.advanceTimersByTimeAsync(FEDERATION_TRUST_ROSTER_GRACE_MS - 1_000);
    await refreshFederationHubRosters(member, (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBe('federatedSameOwnerBot');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
    const membership = listMemberships(member)[0];
    addMembership(member, { ...membership, hubIdentityConflict: true });
    expect(resolveGrantDelegator(receiver.larkAppId, remoteActor)).toBeUndefined();
  });

  it('does not persist a grant if federation membership is removed while waiting for the configuration lock', async () => {
    vi.useRealTimers(); vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T01:00:00Z'));
    let entered!: () => void, release!: () => void;
    const acquired = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const path = join(hub, 'bots.json');
    const held = withFileLock(path, async () => { entered(); await wait; });
    await acquired;
    const delegated = applyDelegatedGrants(receiver.larkAppId, { chat_id: 'oc_locked', message_id: 'om_locked',
      message_type: 'text', content: '{}', mentions: [
        { key: '@self', id: { open_id: 'ou_self' } }, { key: '@guest', id: { open_id: 'ou_guest' } },
      ] }, { chatType: 'group', ...remoteActor });
    await delay(50);
    expect(existsSync(path + '.lock')).toBe(true);
    removeDeployment(hub, 'default', spokeId);
    release(); await held;
    expect(await delegated).toEqual([]);
    expect(canTalk(receiver.larkAppId, 'oc_locked', 'ou_guest')).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].chatGrants).toBeUndefined();
  });

  it('does not reset a grant or notify twice when concurrent delegated messages wait for the same lock', async () => {
    vi.useRealTimers(); vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T01:00:00Z'));
    let entered!: () => void, release!: () => void;
    const acquired = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const held = withFileLock(join(hub, 'bots.json'), async () => { entered(); await wait; });
    await acquired;
    vi.mocked(replyMessage).mockClear();
    const message = { chat_id: 'oc_parallel', message_type: 'text', content: '{}', mentions: [
      { key: '@self', id: { open_id: 'ou_self' } }, { key: '@guest', id: { open_id: 'ou_guest' } },
    ] };
    const first = applyDelegatedGrants(receiver.larkAppId, { ...message, message_id: 'om_first' }, { chatType: 'group', ...remoteActor });
    const second = applyDelegatedGrants(receiver.larkAppId, { ...message, message_id: 'om_second' }, { chatType: 'group', ...remoteActor });
    await delay(50);
    release(); await held;
    const results = await Promise.all([first, second]);
    expect(results.flat()).toEqual(['ou_guest']);
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });
});
