import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';

const state = vi.hoisted(() => ({ configs: [] as BotConfig[], configError: false }));
vi.mock('../src/bot-registry.js', () => ({
  loadBotConfigs: () => {
    if (state.configError) throw new Error('config unavailable');
    return state.configs;
  },
  getBot: () => ({ resolvedAllowedUsers: [] }),
}));
vi.mock('../src/services/federation-hub-roster.js', () => ({ cachedFederationHubRosters: () => [] }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ canOperate: () => false }));
vi.mock('../src/im/lark/client.js', () => ({
  resolveUnionIdFromOpenIdStrict: async () => ({ status: 'resolved', unionId: 'on_owner' }),
}));

import { advertisedBotAdminUnions, advertisedDispatchAdminUnions } from '../src/services/federated-bot-admins.js';
import { computeBotAdminUnions, readBotAdminUnions, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { trustsFederatedSameOwnerBot } from '../src/services/federated-bot-trust.js';
import { getDeploymentIdentity } from '../src/services/deployment-identity.js';
import { FEDERATION_STALE_MS } from '../src/services/federation-roster.js';
import { registerDeployment, syncDeployment } from '../src/services/federation-store.js';

const sender = {
  larkAppId: 'cli_remote', larkAppSecret: 'fixture', cliId: 'codex', allowedUsers: ['ou_owner', 'ou_other'],
} satisfies BotConfig;
const receiver = {
  larkAppId: 'cli_receiver', larkAppSecret: 'fixture', cliId: 'codex', allowedUsers: ['ou_owner'],
} satisfies BotConfig;
let root: string;
let sourceDir: string;
let targetDir: string;
let selfId: string;
let syncToken: string | undefined;

async function publish(bot: BotConfig, unions: Record<string, string | null | undefined>, directory = sourceDir) {
  const { snapshot } = await computeBotAdminUnions(bot.allowedUsers ?? [], new Map(), async openId => unions[openId]);
  writeBotAdminUnions(directory, bot.larkAppId, snapshot);
  return snapshot;
}

function syncAdvertisement(now = Date.now(), transport = true, bot: BotConfig = sender) {
  state.configs = [bot];
  const admins = advertisedBotAdminUnions(sourceDir, sender.larkAppId);
  const dispatchAdmins = advertisedDispatchAdminUnions(sourceDir, sender.larkAppId);
  const wireBot = JSON.parse(JSON.stringify({
    larkAppId: sender.larkAppId, botName: 'remote', cliId: sender.cliId,
    botUnionId: 'on_remote_bot', adminUnionIds: admins, dispatchAdminUnionIds: dispatchAdmins,
    larkTransportEnabled: transport,
  }));
  if (syncToken) {
    expect(syncDeployment(targetDir, syncToken, [wireBot], undefined, now)).toBe(true);
  } else {
    syncToken = registerDeployment(targetDir, 'default', {
      deploymentId: 'dep_remote', name: 'remote', bots: [wireBot],
      callbackUrl: 'https://remote.invalid', delegationToken: 'fixture',
    }, now).syncToken;
  }
  state.configs = [{ ...receiver, allowedUsers: [...receiver.allowedUsers] }];
  return admins;
}

function trustsSender() {
  return trustsFederatedSameOwnerBot(targetDir, receiver.larkAppId, receiver.allowedUsers, 'on_remote_bot');
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-16T00:00:00Z'));
  root = mkdtempSync(join(tmpdir(), 'federated-bot-admins-'));
  sourceDir = join(root, 'source');
  targetDir = join(root, 'target');
  selfId = getDeploymentIdentity(targetDir).deploymentId;
  syncToken = undefined;
  state.configError = false;
  state.configs = [{ ...sender, allowedUsers: [...sender.allowedUsers] }];
  await publish(receiver, { ou_owner: 'on_owner' }, targetDir);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('advertisedBotAdminUnions positive dispatch regression', () => {
  it('publishes a positive subset separately without claiming legacy completeness', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: undefined });
    expect(advertisedDispatchAdminUnions).toBeTypeOf('function');
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toEqual(['on_owner']);
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
  });

  it('keeps a proven administrator dispatchable when another union lookup fails', async () => {
    const snapshot = await publish(sender, { ou_owner: 'on_owner', ou_other: undefined });
    expect(snapshot.exact).toBe(false);
    expect(readBotAdminUnions(sourceDir, sender.larkAppId, sender.allowedUsers)?.admins.has('on_owner')).toBe(true);
    syncAdvertisement();
  });
});

describe('advertisedBotAdminUnions permission boundaries', () => {
  it.each([undefined, null])('does not advertise an incomplete sender as proof of same-owner trust (%s)', async missing => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: missing });
    syncAdvertisement();
    expect(trustsSender()).toBe(false);
  });

  it('allows both positive dispatch and same-owner trust for a complete known admin set', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    expect(syncAdvertisement()).toEqual(['on_owner']);
    expect(trustsSender()).toBe(true);
  });

  it('positive membership does not prove that every sender admin belongs to the receiver', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_foreign' });
    expect(syncAdvertisement()).toEqual(['on_foreign', 'on_owner']);
    expect(trustsSender()).toBe(false);
  });

  it('does not permit dispatch by an administrator absent from the target', async () => {
    await publish(sender, { ou_owner: 'on_foreign', ou_other: 'on_foreign' });
    syncAdvertisement();
    expect(trustsSender()).toBe(false);
  });

  it('withdraws an old complete advertisement when a fresh snapshot becomes incomplete', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toEqual(['on_owner']);
    await publish(sender, { ou_owner: 'on_owner', ou_other: undefined });
    syncAdvertisement();
    expect(trustsSender()).toBe(false);
  });

  it('requires an exact receiver snapshot even when the sender advertisement is complete', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    syncAdvertisement();
    const receiverSnapshot = await publish(receiver, { ou_owner: 'on_owner' }, targetDir);
    writeBotAdminUnions(targetDir, receiver.larkAppId, { ...receiverSnapshot, exact: false });
    expect(trustsSender()).toBe(false);
  });

  it('does not preserve revoked admins after a matching replacement snapshot is published', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    syncAdvertisement();
    const replacement = { ...sender, allowedUsers: ['ou_replacement'] };
    await publish(replacement, { ou_replacement: 'on_foreign' });
    expect(syncAdvertisement(Date.now(), true, replacement)).toEqual(['on_foreign']);
    expect(trustsSender()).toBe(false);
  });

  it('does not grant dispatch or trust to a transport-disabled bot', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    syncAdvertisement(Date.now(), false);
    expect(trustsSender()).toBe(false);
  });

  it.each([
    [['ou_owner']],
    [['ou_other', 'ou_owner']],
    [['ou_replacement']],
    [[]],
  ])('withdraws the old snapshot after allowedUsers changes to %j', async allowedUsers => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    state.configs = [{ ...sender, allowedUsers }];
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
  });

  it('fingerprint change invalidates the stale admin list before a replacement is published', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toEqual(['on_owner']);
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toEqual(['on_owner']);
    const allowedUsers = ['ou_replacement'];
    state.configs = [{ ...sender, allowedUsers }];
    expect(readBotAdminUnions(sourceDir, sender.larkAppId, sender.allowedUsers)?.admins.has('on_owner')).toBe(true);
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(readBotAdminUnions(sourceDir, sender.larkAppId, allowedUsers)).toBeUndefined();
  });

  it('fingerprint change invalidates a positive subset even when the legacy snapshot is not exact', async () => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: undefined });
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toEqual(['on_owner']);
    state.configs = [{ ...sender, allowedUsers: ['ou_replacement'] }];
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
  });

  it.each(['removed', 'api-only', 'config-error'])('fails closed when the bot is %s', async reason => {
    await publish(sender, { ou_owner: 'on_owner', ou_other: 'on_owner' });
    state.configs = reason === 'removed' ? [] : [{ ...sender, apiOnly: reason === 'api-only' }];
    state.configError = reason === 'config-error';
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
  });

  it('does not advertise missing or wholly unresolved snapshots', async () => {
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    await publish(sender, {});
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
    expect(advertisedDispatchAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
  });

  it('does not advertise corrupt snapshot files', () => {
    mkdirSync(join(sourceDir, 'bot-admin-unions'), { recursive: true });
    writeFileSync(join(sourceDir, 'bot-admin-unions', `${sender.larkAppId}.json`), '{invalid');
    expect(advertisedBotAdminUnions(sourceDir, sender.larkAppId)).toBeUndefined();
  });
});
