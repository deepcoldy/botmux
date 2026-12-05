import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testOnly_resetBotRegistry,
  getBot,
  getBotClient,
  type BotConfig,
} from '../src/bot-registry.js';
import { ensureDashboardLarkClient } from '../src/dashboard/lark-client.js';
import { resolveOwnerCandidatesFromAllowedUsers } from '../src/dashboard/federation-spoke-api.js';
import {
  defaultResolveMentionIdentities,
  resolveConnectorTriggerPresentation,
} from '../src/dashboard/webhook-routes.js';
import type { ConnectorDefinition } from '../src/services/connector-store.js';
import { resolveAllowedUsersWithMap } from '../src/im/lark/client.js';
import { logger } from '../src/utils/logger.js';

const APP = 'cli_dashboard_webhook';

function botConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    larkAppId: APP,
    larkAppSecret: 'secret-one',
    cliId: 'claude-code',
    ...overrides,
  };
}

function mentionConnector(appId = APP): ConnectorDefinition {
  return {
    id: 'conn_mention',
    name: 'Alerts',
    enabled: true,
    verify: {
      type: 'token',
      secretRef: 'secret',
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
    },
    target: { mode: 'fixed', kind: 'turn', botId: appId, chatId: 'oc_alerts' },
    promptEnvelope: { sourceName: 'alerts', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
    topicMessage: {
      mode: 'template',
      text: 'Webhook alert: {{mention owner}}',
      extractors: {
        owner: { path: '$.owner', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
      },
    },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: null,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  };
}

const payload = { owner: { email: 'owner@example.com', name: 'Alice' } };

function stubEmailLookup(appId: string, batchGetId: (args: any) => Promise<any>): void {
  // resolveAllowedUsersWithMap deliberately receives the real registered client;
  // only the provider SDK response is replaced, not the registry or resolver.
  (getBotClient(appId) as any).contact = {
    v3: { user: { batchGetId } },
  };
}

describe('Dashboard lazy Lark client registration', () => {
  let dataDir = '';
  let previousBotsConfig: string | undefined;
  let previousCoreOnly: string | undefined;

  function writeBots(configs: BotConfig[]): void {
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify(configs));
  }

  beforeEach(() => {
    __testOnly_resetBotRegistry();
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-dashboard-mention-'));
    previousBotsConfig = process.env.BOTS_CONFIG;
    previousCoreOnly = process.env.BOTMUX_CORE_ONLY;
    process.env.BOTS_CONFIG = join(dataDir, 'bots.json');
    delete process.env.BOTMUX_CORE_ONLY;
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __testOnly_resetBotRegistry();
    if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previousBotsConfig;
    if (previousCoreOnly === undefined) delete process.env.BOTMUX_CORE_ONLY;
    else process.env.BOTMUX_CORE_ONLY = previousCoreOnly;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('lazily registers the target bot and renders a real at tag through the real contact resolver', async () => {
    const other = botConfig({ larkAppId: 'cli_other', larkAppSecret: 'other-secret' });
    const configs = [botConfig(), other];
    writeBots(configs);
    expect(() => getBot(APP)).toThrow('Bot not registered');
    const batchGetId = vi.fn(async ({ data }: any) => ({
      code: 0,
      data: { user_list: data.emails.map((email: string) => ({ email, user_id: 'ou_dashboard_owner' })) },
    }));

    const presentation = await resolveConnectorTriggerPresentation(
      mentionConnector(),
      payload,
      (botId, identities) => defaultResolveMentionIdentities(botId, identities, {
        resolveRaw: async (id, rawIdentities) => {
          // The production default ensure has run before this resolver seam.
          // Replace only the SDK response, then exercise the real contact mapping.
          stubEmailLookup(id, batchGetId);
          return resolveAllowedUsersWithMap(id, rawIdentities);
        },
      }),
    );

    expect(presentation?.topicMessage).toBe(
      'Webhook alert: <at user_id="ou_dashboard_owner">Alice</at>',
    );
    expect(batchGetId).toHaveBeenCalledWith({
      params: { user_id_type: 'open_id' },
      data: { emails: ['owner@example.com'], include_resigned: false },
    });
    expect(getBotClient(APP)).toBeDefined();
    expect(() => getBot(other.larkAppId)).toThrow('Bot not registered');
  });

  it('reuses an unchanged client, hot-reloads config, and replaces changed credentials', () => {
    let configs = [botConfig({ displayName: 'Before' })];
    const loadConfigs = () => configs;
    const first = ensureDashboardLarkClient(APP, { loadConfigs });
    getBot(APP).botOpenId = 'ou_bot_metadata';

    configs = [botConfig({ displayName: 'After' })];
    expect(ensureDashboardLarkClient(APP, { loadConfigs })).toBe(first);
    expect(getBot(APP).config.displayName).toBe('After');
    expect(getBot(APP).botOpenId).toBe('ou_bot_metadata');

    configs = [botConfig({ larkAppSecret: 'secret-two', brand: 'lark' })];
    const rotated = ensureDashboardLarkClient(APP, { loadConfigs });
    expect(rotated).not.toBe(first);
    expect(getBotClient(APP)).toBe(rotated);
    expect(getBot(APP).config.larkAppSecret).toBe('secret-two');
    expect(getBot(APP).config.brand).toBe('lark');

    configs = [...configs, botConfig({ larkAppId: 'cli_added', larkAppSecret: 'new-bot-secret' })];
    expect(ensureDashboardLarkClient('cli_added', { loadConfigs })).toBeDefined();
    expect(getBotClient(APP)).toBe(rotated);
  });

  it('supports keyless clientAssertion bots and rotates dashboard clients when assertion identity changes', () => {
    let configs = [botConfig({
      larkAppSecret: '',
      clientAssertion: { command: 'printf', args: ['assertion-one'] },
    })];
    const loadConfigs = () => configs;
    const first = ensureDashboardLarkClient(APP, { loadConfigs });
    expect(getBot(APP).config.larkAppSecret).toBe('');
    expect(getBot(APP).config.clientAssertion?.command).toBe('printf');

    configs = [botConfig({
      larkAppSecret: '',
      clientAssertion: { command: 'printf', args: ['assertion-two'] },
    })];
    const rotated = ensureDashboardLarkClient(APP, { loadConfigs });
    expect(rotated).not.toBe(first);
    expect(getBotClient(APP)).toBe(rotated);
    expect(getBot(APP).config.clientAssertion?.command).toBe('printf');
    expect(getBot(APP).config.clientAssertion?.args).toEqual(['assertion-two']);
  });

  it('pins secret-only, brand-only and apiOnly-only transport identity changes independently', () => {
    let configs: BotConfig[] = [botConfig()];
    const loadConfigs = () => configs;
    const first = ensureDashboardLarkClient(APP, { loadConfigs });

    // Credential rotation with the default brand unchanged must rebuild the
    // client on the secret dimension alone; the combined secret+brand rotation
    // above cannot show which dimension triggered the replacement.
    configs = [botConfig({ larkAppSecret: 'secret-two' })];
    const afterSecret = ensureDashboardLarkClient(APP, { loadConfigs });
    expect(afterSecret).not.toBe(first);
    expect(getBotClient(APP)).toBe(afterSecret);

    // Brand switch with the same secret rebuilds on the brand dimension alone.
    configs = [botConfig({ larkAppSecret: 'secret-two', brand: 'lark' })];
    const afterBrand = ensureDashboardLarkClient(APP, { loadConfigs });
    expect(afterBrand).not.toBe(afterSecret);
    expect(getBotClient(APP)).toBe(afterBrand);

    // Flipping to apiOnly with the same secret/brand has no Feishu client:
    // the helper must throw from getBotClient rather than return a stale client.
    configs = [botConfig({ larkAppSecret: 'secret-two', brand: 'lark', apiOnly: true })];
    expect(() => ensureDashboardLarkClient(APP, { loadConfigs })).toThrow();
    expect(getBot(APP).config.apiOnly).toBe(true);
  });

  it('fails closed on missing credentials, warns, and safely degrades the mention to a name', async () => {
    const invalid = botConfig({ larkAppSecret: '' });

    const presentation = await resolveConnectorTriggerPresentation(
      mentionConnector(),
      payload,
      (botId, identities) => defaultResolveMentionIdentities(botId, identities, {
        ensureClient: id => ensureDashboardLarkClient(id, { loadConfigs: () => [invalid] }),
      }),
    );

    expect(presentation?.topicMessage).toBe('Webhook alert: Alice');
    expect(presentation?.topicMessage).not.toContain('<at');
    expect(() => getBot(APP)).toThrow('Bot not registered');
    expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).toContain('has no Feishu app secret');
  });

  it('does not use a previously registered client when the current config cannot be read', async () => {
    ensureDashboardLarkClient(APP, { loadConfigs: () => [botConfig()] });
    const batchGetId = vi.fn(async () => ({ code: 0, data: { user_list: [] } }));
    stubEmailLookup(APP, batchGetId);

    const presentation = await resolveConnectorTriggerPresentation(
      mentionConnector(),
      payload,
      (botId, identities) => defaultResolveMentionIdentities(botId, identities, {
        ensureClient: id => ensureDashboardLarkClient(id, {
          loadConfigs: () => { throw new Error('invalid current bot config'); },
        }),
      }),
    );

    expect(presentation?.topicMessage).toBe('Webhook alert: Alice');
    expect(batchGetId).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).toContain('invalid current bot config');
  });

  it('revalidates direct open_ids through each new client without reusing positive or negative cache entries', async () => {
    let configs = [botConfig()];
    let generation = 0;
    const calls = [0, 0, 0];
    const openId = 'ou_direct_revalidation';
    const ensureClient = (id: string) => {
      const client = ensureDashboardLarkClient(id, { loadConfigs: () => configs });
      (client as any).request = async () => {
        calls[generation]!++;
        return generation === 1
          ? { code: 99992361, msg: 'cross-app open_id' }
          : { code: 0, data: { user: { name: 'Alice' } } };
      };
      return client;
    };
    const resolve = () => defaultResolveMentionIdentities(APP, [openId], { ensureClient });

    expect(await resolve()).toEqual(new Map([[openId, openId]]));
    configs = [botConfig({ larkAppSecret: 'secret-two', brand: 'lark' })];
    generation = 1;
    expect(await resolve()).toEqual(new Map());
    expect(calls).toEqual([1, 1, 0]);

    // The previous generation's definitive miss must not poison a repaired app.
    configs = [botConfig({ larkAppSecret: 'secret-three' })];
    generation = 2;
    expect(await resolve()).toEqual(new Map([[openId, openId]]));
    expect(calls).toEqual([1, 1, 1]);
  });

  it.each(['remove', 'rotate', 'apiOnly'] as const)(
    'discards an in-flight contact response after a mid-lookup %s config change',
    async change => {
      writeBots([botConfig()]);
      let notifyStarted!: () => void;
      const started = new Promise<void>(resolve => { notifyStarted = resolve; });
      let release!: (value: any) => void;
      const providerResponse = new Promise<any>(resolve => { release = resolve; });
      const batchGetId = vi.fn(() => {
        notifyStarted();
        return providerResponse;
      });

      const rendering = resolveConnectorTriggerPresentation(
        mentionConnector(),
        payload,
        (botId, identities) => defaultResolveMentionIdentities(botId, identities, {
          resolveRaw: async (id, rawIdentities) => {
            stubEmailLookup(id, batchGetId);
            return resolveAllowedUsersWithMap(id, rawIdentities);
          },
        }),
      );
      await started;
      if (change === 'remove') writeBots([]);
      else if (change === 'rotate') writeBots([botConfig({ larkAppSecret: 'secret-two', brand: 'lark' })]);
      else writeBots([botConfig({ apiOnly: true, larkAppSecret: '' })]);
      release({
        code: 0,
        data: { user_list: [{ email: 'owner@example.com', user_id: 'ou_previous_generation' }] },
      });

      const presentation = await rendering;
      expect(presentation?.topicMessage).toBe('Webhook alert: Alice');
      expect(presentation?.topicMessage).not.toContain('<at');
      expect(batchGetId).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logger.warn).mock.calls.length).toBeGreaterThan(0);
    },
  );

  it('logs a contact-resolution failure and preserves delivery as plain text', async () => {
    const presentation = await resolveConnectorTriggerPresentation(
      mentionConnector(),
      payload,
      (botId, identities) => defaultResolveMentionIdentities(botId, identities, {
        ensureClient: () => undefined,
        resolveRaw: async () => { throw new Error('contact API unavailable'); },
      }),
    );

    expect(presentation?.topicMessage).toBe('Webhook alert: Alice');
    const warnings = vi.mocked(logger.warn).mock.calls.flat().join('\n');
    expect(warnings).toContain('mention identity resolution failed');
    expect(warnings).toContain('contact API unavailable');
    expect(warnings).toContain('using plain-text names');
  });

  describe('federation owner candidate client generations', () => {
    function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>(r => { resolve = r; });
      return { promise, resolve };
    }

    async function startPendingEmailOwnerLookup(): Promise<{
      client: ReturnType<typeof getBotClient>;
      resolving: Promise<{ unionId: string; name: string }[]>;
      response: { promise: Promise<any>; resolve: (value: any) => void };
      batchGetId: ReturnType<typeof vi.fn>;
    }> {
      writeBots([botConfig({ allowedUsers: ['owner@example.com'] })]);
      const client = ensureDashboardLarkClient(APP);
      const started = deferred<void>();
      const response = deferred<any>();
      const batchGetId = vi.fn(() => {
        started.resolve(undefined);
        return response.promise;
      });
      stubEmailLookup(APP, batchGetId);
      const resolving = resolveOwnerCandidatesFromAllowedUsers();
      await started.promise;
      return { client, resolving, response, batchGetId };
    }

    function releaseEmailLookup(response: { resolve: (value: any) => void }): void {
      response.resolve({
        code: 0,
        data: { user_list: [{ email: 'owner@example.com', user_id: 'ou_from_old_app' }] },
      });
    }

    it('discards a pending email owner result after a brand-only client rotation', async () => {
      const { client, resolving, response, batchGetId } = await startPendingEmailOwnerLookup();
      (client as any).request = vi.fn(async () => ({
        code: 0,
        data: { user: { union_id: 'on_old_app_owner', name: 'Old app owner' } },
      }));
      writeBots([botConfig({ brand: 'lark', allowedUsers: ['owner@example.com'] })]);
      const rotated = ensureDashboardLarkClient(APP);
      expect(rotated).not.toBe(client);
      const newAppRequest = vi.fn(async () => ({
        code: 0,
        // A valid id in the new app is not proof of the old app's owner identity.
        data: { user: { union_id: 'on_other_app_user', name: 'Other app user' } },
      }));
      (rotated as any).request = newAppRequest;

      releaseEmailLookup(response);

      expect(await resolving).toEqual([]);
      expect(batchGetId).toHaveBeenCalledTimes(1);
      expect(newAppRequest).not.toHaveBeenCalled();
      expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).toContain('discarding stale owner candidates');
    });

    it.each(['remove', 'apiOnly'] as const)(
      'discards a pending email owner result when the current config becomes %s',
      async change => {
        const { client, resolving, response } = await startPendingEmailOwnerLookup();
        const oldAppRequest = vi.fn(async () => ({
          code: 0,
          data: { user: { union_id: 'on_stale_owner', name: 'Stale owner' } },
        }));
        (client as any).request = oldAppRequest;
        if (change === 'remove') writeBots([]);
        else writeBots([botConfig({ apiOnly: true, larkAppSecret: '', allowedUsers: ['owner@example.com'] })]);

        releaseEmailLookup(response);

        expect(await resolving).toEqual([]);
        expect(oldAppRequest).not.toHaveBeenCalled();
        if (change === 'remove') {
          // Removal never starts a replacement registration. The old BotState is
          // intact, but every fresh helper entry still fails closed on bots.json.
          expect(getBot(APP).client).toBe(client);
          expect(getBot(APP).config).toMatchObject({
            larkAppSecret: 'secret-one',
            allowedUsers: ['owner@example.com'],
          });
          expect(() => ensureDashboardLarkClient(APP)).toThrow('absent from the current bots.json');
        } else {
          // apiOnly registers a COMPLETE disabled state before getBotClient throws;
          // no old client or upload client survives beside the new config.
          expect(getBot(APP).config.apiOnly).toBe(true);
          expect(getBot(APP).client).toBeNull();
          expect(getBot(APP).uploadClient).toBeNull();
          expect(() => getBotClient(APP)).toThrow();
        }
      },
    );

    async function startPendingResolveUnion() {
      const beforeConfig = botConfig({ larkAppId: 'cli_before', allowedUsers: ['before@example.com'] });
      const currentConfig = botConfig({ allowedUsers: ['first@example.com', 'second@example.com'] });
      const afterConfig = botConfig({ larkAppId: 'cli_after', allowedUsers: ['after@example.com'] });
      writeBots([beforeConfig, currentConfig, afterConfig]);
      const stubImmediateOwner = (cfg: BotConfig, openId: string, unionId: string, name: string) => {
        const client = ensureDashboardLarkClient(cfg.larkAppId);
        stubEmailLookup(cfg.larkAppId, vi.fn(async ({ data }: any) => ({
          code: 0,
          data: { user_list: data.emails.map((email: string) => ({ email, user_id: openId })) },
        })));
        (client as any).request = vi.fn(async () => ({ code: 0, data: { user: { union_id: unionId, name } } }));
        return client;
      };
      const beforeClient = stubImmediateOwner(beforeConfig, 'ou_before', 'on_before', 'Before');
      const afterClient = stubImmediateOwner(afterConfig, 'ou_after', 'on_after', 'After');
      const client = ensureDashboardLarkClient(APP);
      stubEmailLookup(APP, vi.fn(async ({ data }: any) => ({
        code: 0,
        data: {
          user_list: data.emails.map((email: string) => ({
            email,
            user_id: email === 'first@example.com' ? 'ou_current_first' : 'ou_current_second',
          })),
        },
      })));
      const started = deferred<void>();
      const response = deferred<any>();
      let unionCall = 0;
      const currentRequest = vi.fn(() => {
        unionCall++;
        if (unionCall === 1) {
          return Promise.resolve({
            code: 0,
            data: { user: { union_id: 'on_current_first', name: 'First current' } },
          });
        }
        started.resolve(undefined);
        return response.promise;
      });
      (client as any).request = currentRequest;
      const resolving = resolveOwnerCandidatesFromAllowedUsers();
      await started.promise;
      return {
        beforeConfig, currentConfig, afterConfig, beforeClient, afterClient,
        client, currentRequest, resolving, response,
      };
    }

    it.each(['rotate', 'remove', 'apiOnly'] as const)(
      'discards the whole bot when config becomes %s during a pending resolveUnion',
      async change => {
        const {
          beforeConfig, currentConfig, afterConfig,
          client, currentRequest, resolving, response,
        } = await startPendingResolveUnion();
        let rotatedRequest: ReturnType<typeof vi.fn> | undefined;
        if (change === 'rotate') {
          writeBots([beforeConfig, { ...currentConfig, brand: 'lark' }, afterConfig]);
          const rotated = ensureDashboardLarkClient(APP);
          expect(rotated).not.toBe(client);
          rotatedRequest = vi.fn(async () => ({
            code: 0,
            data: { user: { union_id: 'on_other_app_user', name: 'Other app user' } },
          }));
          (rotated as any).request = rotatedRequest;
        } else if (change === 'remove') {
          writeBots([beforeConfig, afterConfig]);
        } else {
          writeBots([
            beforeConfig,
            { ...currentConfig, apiOnly: true, larkAppSecret: '' },
            afterConfig,
          ]);
        }

        response.resolve({
          code: 0,
          data: { user: { union_id: 'on_current_second', name: 'Second current' } },
        });

        // The first current-bot union is buffered, not leaked. The previously
        // committed bot remains and the later bot still resolves normally.
        expect(await resolving).toEqual([
          { unionId: 'on_before', name: 'Before' },
          { unionId: 'on_after', name: 'After' },
        ]);
        expect(currentRequest).toHaveBeenCalledTimes(2);
        expect(rotatedRequest?.mock.calls.length ?? 0).toBe(0);
      },
    );

    it('keeps completed candidates after an ordinary resolveUnion contact failure', async () => {
      const {
        beforeClient, afterClient, client, resolving, response,
      } = await startPendingResolveUnion();
      response.resolve({ code: 500, msg: 'contact temporarily unavailable' });

      expect(await resolving).toEqual([
        { unionId: 'on_before', name: 'Before' },
        { unionId: 'on_current_first', name: 'First current' },
        { unionId: 'on_after', name: 'After' },
      ]);
      // Stable post-await checks are idempotent for every participating bot.
      expect(ensureDashboardLarkClient('cli_before')).toBe(beforeClient);
      expect(ensureDashboardLarkClient(APP)).toBe(client);
      expect(ensureDashboardLarkClient('cli_after')).toBe(afterClient);
    });

    it('applies the same generation guard to an in-flight on_ name lookup', async () => {
      writeBots([botConfig({ allowedUsers: ['on_stable_owner'] })]);
      const client = ensureDashboardLarkClient(APP);
      const started = deferred<void>();
      const response = deferred<any>();
      const get = vi.fn(() => {
        started.resolve(undefined);
        return response.promise;
      });
      (client as any).contact = { v3: { user: { get } } };
      const resolving = resolveOwnerCandidatesFromAllowedUsers();
      await started.promise;
      writeBots([botConfig({ brand: 'lark', allowedUsers: ['on_stable_owner'] })]);
      expect(ensureDashboardLarkClient(APP)).not.toBe(client);

      response.resolve({ code: 0, data: { user: { name: 'Old generation name' } } });

      expect(await resolving).toEqual([]);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it('keeps a direct on_ candidate nameless when no Feishu client exists initially', async () => {
      writeBots([botConfig({ apiOnly: true, larkAppSecret: '', allowedUsers: ['on_headless_owner'] })]);

      expect(await resolveOwnerCandidatesFromAllowedUsers()).toEqual([
        { unionId: 'on_headless_owner', name: '' },
      ]);
    });
  });
});
