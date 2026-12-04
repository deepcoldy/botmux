import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BotConfig } from '../src/bot-registry.js';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../src/config.js', () => ({ config: { session: { get dataDir() { return state.dataDir; } } } }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class { constructor(public opts: unknown) {} } }));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  resolveUnionIdFromOpenIdStrict: async () => ({ status: 'resolved', unionId: 'on_owner' }),
}));

import { syncAllMemberships } from '../src/dashboard/federation-spoke-api.js';
import { handleFederationApi } from '../src/dashboard/federation-api.js';
import { computeBotAdminUnions, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { recordBotUnionId } from '../src/services/bot-union-ids-store.js';
import { getDeploymentIdentity } from '../src/services/deployment-identity.js';
import { addMembership } from '../src/services/federation-membership-store.js';
import { listAllFederatedDeployments, registerDeployment, syncDeployment } from '../src/services/federation-store.js';
import { cachedFederationHubRosters, refreshFederationHubRosters } from '../src/services/federation-hub-roster.js';
import { trustsFederatedSameOwnerBot } from '../src/services/federated-bot-trust.js';
import { logger } from '../src/utils/logger.js';
import { sanitizeBots485fb0f2d } from './federated-bot-admins-485fb0f2d.fixture.js';

const sender = { larkAppId: 'cli_remote', larkAppSecret: 'fixture', cliId: 'codex',
  allowedUsers: ['ou_owner', 'ou_other'] } satisfies BotConfig;
const receiver = { larkAppId: 'cli_receiver', larkAppSecret: 'fixture', cliId: 'codex',
  allowedUsers: ['ou_owner'] } satisfies BotConfig;
let root: string;
let hub: string;
let source: string;
let viewer: string;
let sourceId: string;
let viewerId: string;
let syncToken: string;
let viewerToken: string;
let hubBots: BotConfig[];
let heartbeat: { bots: Array<Record<string, unknown>> } | undefined;

function configure(directory: string, bots: BotConfig[]) {
  writeFileSync(join(directory, 'bots.json'), JSON.stringify(bots));
  writeFileSync(join(directory, 'bots-info.json'), JSON.stringify(bots.map(bot => ({
    larkAppId: bot.larkAppId, botName: bot.larkAppId, cliId: bot.cliId,
  }))));
}

async function publish(directory: string, bot: BotConfig, unions: Record<string, string | undefined>) {
  const { snapshot } = await computeBotAdminUnions(bot.allowedUsers ?? [], new Map(), async openId => unions[openId]);
  writeBotAdminUnions(directory, bot.larkAppId, snapshot);
}

async function requestHub(input: string, init?: RequestInit): Promise<Response> {
  const previous = process.env.BOTS_CONFIG;
  process.env.BOTS_CONFIG = join(hub, 'bots.json');
  const url = new URL(input);
  const request = {
    method: init?.method ?? 'GET', url: url.pathname,
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    async *[Symbol.asyncIterator]() { if (init?.body) yield Buffer.from(String(init.body)); },
  };
  let status = 200;
  let body = '';
  const response = {
    setHeader() {}, writeHead(code: number) { status = code; }, end(text = '') { body = String(text); },
    get statusCode() { return status; }, set statusCode(code: number) { status = code; },
  };
  try {
    await handleFederationApi(request as unknown as IncomingMessage, response as unknown as ServerResponse, url, {
      dataDir: hub, liveBots: () => hubBots.map(bot => ({ larkAppId: bot.larkAppId,
        botName: bot.larkAppId, cliId: bot.cliId, larkTransportEnabled: !bot.apiOnly })),
    });
    return new Response(body, { status });
  } finally {
    if (previous === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previous;
  }
}

const wire: typeof fetch = async (input, init) => {
  if (String(input).endsWith('/sync')) heartbeat = JSON.parse(String(init?.body));
  return requestHub(String(input), init);
};

function storedSender() {
  return listAllFederatedDeployments(hub).find(({ deployment }) => deployment.deploymentId === sourceId)!
    .deployment.bots.find(bot => bot.larkAppId === sender.larkAppId)!;
}

function trustsSender() {
  process.env.BOTS_CONFIG = join(hub, 'bots.json');
  return trustsFederatedSameOwnerBot(hub, receiver.larkAppId, receiver.allowedUsers, 'on_remote_bot');
}

async function updateBot(fields: Record<string, unknown>) {
  const response = await requestHub('http://hub/api/federation/sync', {
    method: 'POST', headers: { authorization: `Bearer ${syncToken}` },
    body: JSON.stringify({ syncToken, bots: [{ larkAppId: sender.larkAppId, botName: 'remote', cliId: 'codex',
      botUnionId: 'on_remote_bot', larkTransportEnabled: true, ...fields }] }),
  });
  expect(response.status).toBe(200);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-16T00:00:00Z'));
  root = mkdtempSync(join(tmpdir(), 'federated-admin-protocol-'));
  hub = join(root, 'hub'); source = join(root, 'source'); viewer = join(root, 'viewer');
  getDeploymentIdentity(hub);
  sourceId = getDeploymentIdentity(source).deploymentId;
  viewerId = getDeploymentIdentity(viewer).deploymentId;
  state.dataDir = hub;
  hubBots = [receiver];
  configure(hub, hubBots); configure(source, [sender]); configure(viewer, []);
  vi.stubEnv('BOTS_CONFIG', join(source, 'bots.json'));
  syncToken = registerDeployment(hub, 'default', { deploymentId: sourceId, name: 'source', bots: [],
    callbackUrl: 'http://source', delegationToken: 'fixture-source' }).syncToken;
  viewerToken = registerDeployment(hub, 'default', { deploymentId: viewerId, name: 'viewer', bots: [] }).syncToken;
  addMembership(source, { hubUrl: 'http://hub', teamId: 'default', teamName: 'team', syncToken,
    deploymentId: sourceId, delegationToken: 'fixture-source' });
  addMembership(viewer, { hubUrl: 'http://hub', teamId: 'default', teamName: 'team', syncToken: viewerToken,
    deploymentId: viewerId, delegationToken: 'fixture-viewer' });
  recordBotUnionId(source, sender.larkAppId, 'on_remote_bot');
  await publish(hub, receiver, { ou_owner: 'on_owner' });
  await publish(source, sender, { ou_owner: 'on_owner', ou_other: undefined });
  heartbeat = undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('independent positive-admin dispatch protocol', () => {
  it('propagates a partial subset through the real heartbeat, hub parser, roster and spoke cache', async () => {
    expect(await syncAllMemberships(source, wire)).toEqual({ synced: 1, failed: 0 });
    expect(heartbeat?.bots[0]).toMatchObject({ dispatchAdminUnionIds: ['on_owner'] });
    expect(heartbeat?.bots[0]).not.toHaveProperty('adminUnionIds');
    expect(storedSender()).toMatchObject({ dispatchAdminUnionIds: ['on_owner'] });
    expect(storedSender().adminUnionIds).toBeUndefined();
    const rosters = await refreshFederationHubRosters(viewer, wire);
    const remote = rosters[0]?.bots.find(bot => bot.appId === sender.larkAppId);
    expect(remote).toMatchObject({ dispatchAdminUnionIds: ['on_owner'], stale: false });
    expect(remote?.adminUnionIds).toBeUndefined();
    expect(cachedFederationHubRosters(viewer, { maxAgeMs: 90_000 })[0]?.bots).toContainEqual(remote);
    expect(trustsSender()).toBe(false);
  });

  it('publishes the hub local positive subset separately in its roster', async () => {
    const partial = { ...sender, larkAppId: 'cli_hub_partial' };
    hubBots.push(partial); configure(hub, hubBots);
    await publish(hub, partial, { ou_owner: 'on_owner', ou_other: undefined });
    const rosters = await refreshFederationHubRosters(viewer, wire);
    const local = rosters[0]?.bots.find(bot => bot.appId === partial.larkAppId);
    expect(local).toMatchObject({ dispatchAdminUnionIds: ['on_owner'] });
    expect(local?.adminUnionIds).toBeUndefined();
  });

  it.each([
    { adminUnionIds: undefined, dispatchAdminUnionIds: ['on_owner'], trusted: false },
    { adminUnionIds: ['on_foreign'], dispatchAdminUnionIds: ['on_owner'], trusted: false },
    { adminUnionIds: ['on_owner'], dispatchAdminUnionIds: ['on_foreign'], trusted: true },
    { adminUnionIds: ['on_owner'], dispatchAdminUnionIds: [], trusted: true },
  ])('full-set trust reads only the legacy array: %j', async ({ trusted, ...fields }) => {
    await updateBot(fields);
    expect(trustsSender()).toBe(trusted);
  });

  it('the frozen baseline receiver ignores the extra positive field and stays conservative for a partial sender', async () => {
    expect(await syncAllMemberships(source, wire)).toEqual({ synced: 1, failed: 0 });
    const received = heartbeat!.bots[0];
    expect(received.dispatchAdminUnionIds).toEqual(['on_owner']);
    const [legacyShape] = sanitizeBots485fb0f2d([received]);
    expect(legacyShape).not.toHaveProperty('dispatchAdminUnionIds');
    expect(legacyShape.adminUnionIds).toBeUndefined();
    expect(syncDeployment(hub, syncToken, [legacyShape])).toBe(true);
    expect(trustsSender()).toBe(false);
    expect(legacyShape.adminUnionIds?.includes('on_owner') ?? false).toBe(false);
  });

  it.each([
    { adminUnionIds: undefined, expectedAdmins: undefined, trusted: false },
    { adminUnionIds: ['on_owner', 'on_owner'], expectedAdmins: ['on_owner'], trusted: true },
    { adminUnionIds: ['on_foreign'], expectedAdmins: ['on_foreign'], trusted: false },
    { adminUnionIds: [], expectedAdmins: undefined, trusted: false },
    { adminUnionIds: ['on_owner', 'ou_invalid'], expectedAdmins: undefined, trusted: false },
  ])('the frozen baseline parser leaves the exact legacy field unchanged: %j', ({ adminUnionIds, expectedAdmins, trusted }) => {
    const legacy = { larkAppId: sender.larkAppId, botName: 'remote', cliId: 'codex',
      botUnionId: 'on_remote_bot', larkTransportEnabled: true, adminUnionIds };
    const [withoutExtra] = sanitizeBots485fb0f2d(JSON.parse(JSON.stringify([legacy])));
    for (const dispatchAdminUnionIds of [['on_owner'], ['on_foreign'], [], null, 'on_owner']) {
      const [received] = sanitizeBots485fb0f2d(JSON.parse(JSON.stringify([{ ...legacy, dispatchAdminUnionIds }])));
      expect(received).toEqual(withoutExtra);
      expect(received).not.toHaveProperty('dispatchAdminUnionIds');
      expect(received.adminUnionIds).toEqual(expectedAdmins);
      expect(syncDeployment(hub, syncToken, [received])).toBe(true);
      expect(trustsSender()).toBe(trusted);
    }
  });

  it.each([[[]], [null], [['on_owner', 'ou_invalid']], ['on_owner']])('does not fall back when a new positive field is empty or malformed (%j)', async value => {
    await updateBot({ adminUnionIds: ['on_owner'], dispatchAdminUnionIds: value });
    expect(storedSender()).toMatchObject({ dispatchAdminUnionIds: [] });
    const rosters = await refreshFederationHubRosters(viewer, wire);
    expect(rosters[0]?.bots.find(bot => bot.appId === sender.larkAppId)).toMatchObject({ dispatchAdminUnionIds: [] });
    expect(trustsSender()).toBe(true);
  });

  it('keeps the cache freshness fence for the new positive field', async () => {
    await updateBot({ dispatchAdminUnionIds: ['on_owner'] });
    await refreshFederationHubRosters(viewer, wire);
    expect(cachedFederationHubRosters(viewer, { maxAgeMs: 90_000 })).toHaveLength(1);
    vi.advanceTimersByTime(90_000);
    expect(cachedFederationHubRosters(viewer, { maxAgeMs: 90_000 })).toEqual([]);
    const expired = cachedFederationHubRosters(viewer, { maxAgeMs: 90_000, staleIfExpired: true });
    expect(expired).toHaveLength(1);
    expect(expired[0]!.bots.length).toBeGreaterThan(0);
    expect(expired[0]!.bots.every(bot => bot.stale === true)).toBe(true);
  });

  it('does not let a late old rejection delete a newer successful roster or log failure again', async () => {
    await updateBot({ dispatchAdminUnionIds: ['on_owner'] });
    await refreshFederationHubRosters(viewer, wire);
    const warn = vi.spyOn(logger, 'warn');
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const oldRequest = refreshFederationHubRosters(viewer, (async () => {
      entered();
      await gate;
      return new Response('{}', { status: 403 });
    }) as unknown as typeof fetch);
    await started;
    await refreshFederationHubRosters(viewer, wire);
    expect(cachedFederationHubRosters(viewer)).toHaveLength(1);
    release();
    await oldRequest;
    expect(cachedFederationHubRosters(viewer)).toHaveLength(1);
    expect(warn.mock.calls.filter(call => String(call[0]).includes('hub roster refresh failed'))).toEqual([]);
    warn.mockRestore();
  });

  it('does not let an older success republish or report recovery after a newer rejection', async () => {
    await updateBot({ dispatchAdminUnionIds: ['on_owner'] });
    await refreshFederationHubRosters(viewer, wire);
    const info = vi.spyOn(logger, 'info');
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const oldRequest = refreshFederationHubRosters(viewer, (async (input, init) => {
      const response = await wire(input, init);
      entered();
      await gate;
      return response;
    }) as typeof fetch);
    await started;
    await refreshFederationHubRosters(viewer, (async () => new Response('{}', { status: 403 })) as typeof fetch);
    expect(cachedFederationHubRosters(viewer)).toHaveLength(0);
    info.mockClear();
    release();
    expect(await oldRequest).toEqual([]);
    expect(cachedFederationHubRosters(viewer)).toHaveLength(0);
    expect(await refreshFederationHubRosters(viewer, wire, { offline: true, keepLastKnown: true })).toEqual([]);
    const staleEvidence = cachedFederationHubRosters(viewer, { maxAgeMs: 0, staleIfExpired: true });
    expect(staleEvidence).toHaveLength(1);
    expect(staleEvidence[0]!.bots.every(bot => bot.stale === true)).toBe(true);
    expect(info.mock.calls.filter(call => String(call[0]).includes('hub roster refresh recovered'))).toEqual([]);
    info.mockRestore();
  });

  it('does not report a late transient failure after a newer success recovered the hub', async () => {
    await updateBot({ dispatchAdminUnionIds: ['on_owner'] });
    await refreshFederationHubRosters(viewer, wire);
    const warn = vi.spyOn(logger, 'warn');
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const oldRequest = refreshFederationHubRosters(viewer, (async () => {
      entered();
      await gate;
      throw new TypeError('late network failure');
    }) as unknown as typeof fetch);
    await started;
    await refreshFederationHubRosters(viewer, wire);
    release();
    await oldRequest;
    expect(cachedFederationHubRosters(viewer)).toHaveLength(1);
    expect(warn.mock.calls.filter(call => String(call[0]).includes('hub roster refresh failed'))).toEqual([]);
    warn.mockRestore();
  });

  it('does not return an earlier match when its hub is rejected while another hub is still pending', async () => {
    await updateBot({ dispatchAdminUnionIds: ['on_owner'] });
    addMembership(viewer, {
      hubUrl: 'http://slow', teamId: 'slow', teamName: 'slow', syncToken: 'slow-token',
      deploymentId: viewerId, delegationToken: 'slow-delegation',
    });
    let slowStarted!: () => void;
    let releaseSlow!: () => void;
    const started = new Promise<void>(resolve => { slowStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseSlow = resolve; });
    const initial = refreshFederationHubRosters(viewer, (async (input, init) => {
      if (String(input).startsWith('http://slow')) {
        slowStarted();
        await gate;
        return new Response('busy', { status: 503 });
      }
      return wire(input, init);
    }) as typeof fetch);
    await started;
    for (let i = 0; i < 20 && cachedFederationHubRosters(viewer).length === 0; i++) await Promise.resolve();
    expect(cachedFederationHubRosters(viewer)).toHaveLength(1);
    await refreshFederationHubRosters(viewer, (async input =>
      String(input).startsWith('http://slow')
        ? new Response('busy', { status: 503 })
        : new Response('{}', { status: 403 })) as typeof fetch);
    releaseSlow();
    expect(await initial).toEqual([]);
    expect(cachedFederationHubRosters(viewer)).toHaveLength(0);
  });
});
