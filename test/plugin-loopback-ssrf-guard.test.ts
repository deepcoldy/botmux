import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { assertServicePort, createPluginCardActionGateway } from '../src/core/plugins/card-actions/gateway.js';
import { createPluginCommandGateway, type PluginCommandInvocation } from '../src/core/plugins/commands/gateway.js';
import { listPluginDashboardSummaries } from '../src/core/plugins/dashboard-summary.js';
import { PLUGIN_DASHBOARD_SUMMARY_ENDPOINT } from '../src/core/plugins/dashboard-summary-contract.js';
import { createImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import {
  collectDefaultObservationForbiddenPorts,
  PluginObservationDispatcher,
  setDefaultPluginObservationForbiddenPorts,
} from '../src/core/plugins/observations/dispatcher.js';
import { buildImMessageObservation } from '../src/core/plugins/observations/emitters.js';
import { PLUGIN_OBSERVATIONS_TOKEN_ENV } from '../src/core/plugins/observations/protocol.js';
import { pluginServiceStatePath } from '../src/core/plugins/paths.js';
import { resolvePluginServiceSpec } from '../src/core/plugins/service-manager.js';
import { classifySubstituteIntent } from '../src/core/plugins/substitute-intent/gateway.js';
import {
  pluginServiceName,
  pluginSupervisorDesiredPath,
  pluginSupervisorStatePath,
} from '../src/core/plugins/supervisor-store.js';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import {
  collectDefaultPluginForbiddenPorts,
  resolveRunningPluginServiceTarget,
  setDefaultPluginForbiddenPortsProvider,
} from '../src/core/plugins/webhooks/service-target.js';
import { readFleetDurableProcessIdentity } from '../src/utils/process-identity.js';

const PLUGIN_ID = 'ssrf-guard-plugin';
const APP_ID = 'cli_ssrf_guard';

const commandInvocation = (command = '/guard-ping'): PluginCommandInvocation => ({
  eventId: 'om_cmd_guard',
  larkAppId: APP_ID,
  command,
  args: '',
  chat: { chatId: 'oc_guard', chatType: 'group', anchor: 'om_cmd_guard' },
  sender: { openId: 'ou_guard' },
  privileges: { canOperate: true, canTalk: true },
  locale: 'zh',
});

const silentLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

interface RecordedHit {
  method?: string;
  url?: string;
  authorization?: string;
}

describe('plugin loopback SSRF & live process identity guard across all gateways', () => {
  let home: string;
  let server: Server | undefined;
  let dispatcher: PluginObservationDispatcher | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-loopback-ssrf-guard-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTS_CONFIG', join(home, 'bots.json'));
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '');
    vi.stubEnv('BOTMUX_DASHBOARD_PORT', '');
    setDefaultPluginForbiddenPortsProvider(undefined);
    setDefaultPluginObservationForbiddenPorts(undefined);
  });

  afterEach(async () => {
    setDefaultPluginForbiddenPortsProvider(undefined);
    setDefaultPluginObservationForbiddenPorts(undefined);
    dispatcher?.stop();
    dispatcher = undefined;
    const active = server;
    if (active?.listening) {
      active.closeAllConnections?.();
      await new Promise<void>(resolve => active.close(() => resolve()));
    }
    server = undefined;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function createFullCapabilityPackage(): string {
    const root = join(home, 'pkg');
    mkdirSync(join(root, 'dist', 'service'), { recursive: true });
    mkdirSync(join(root, 'dist', 'card-actions'), { recursive: true });
    mkdirSync(join(root, 'dist', 'commands'), { recursive: true });
    mkdirSync(join(root, 'dist', 'substitute-intent'), { recursive: true });
    mkdirSync(join(root, 'dist', 'im-user-bridge'), { recursive: true });
    mkdirSync(join(root, 'dist', 'observations'), { recursive: true });
    mkdirSync(join(root, 'dist', 'dashboard'), { recursive: true });

    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `botmux-plugin-${PLUGIN_ID}`,
      version: '1.0.0',
      keywords: ['botmux-plugin'],
      botmux: {
        schemaVersion: 1,
        id: PLUGIN_ID,
        displayName: 'SSRF Guard Plugin',
        service: { mode: 'manual' },
      },
    }));
    writeFileSync(
      join(root, 'dist', 'service', 'index.js'),
      'export default { port: 41234, pm2: { script: "./service/server.js" } };\n',
    );
    writeFileSync(join(root, 'dist', 'card-actions', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      endpoint: '/botmux/card-actions/v1',
      actions: ['guard.submit'],
    }));
    writeFileSync(join(root, 'dist', 'commands', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      endpoint: '/botmux/commands/v1',
      commands: [{ name: '/guard-ping', description: 'ping' }],
      afterClose: true,
    }));
    writeFileSync(join(root, 'dist', 'substitute-intent', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      endpoint: '/internal/classify',
    }));
    writeFileSync(join(root, 'dist', 'im-user-bridge', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send'],
      endpoints: {
        status: '/botmux/im-user-bridge/status',
        send: '/botmux/im-user-bridge/send',
      },
    }));
    writeFileSync(join(root, 'dist', 'observations', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      endpoint: '/internal/observations/v1',
      sources: ['im.message'],
      maxBatchSize: 8,
    }));
    writeFileSync(join(root, 'dist', 'dashboard', 'index.js'), 'export default {};\n');
    return root;
  }

  async function startMockPluginServer(): Promise<{
    port: number;
    hits: RecordedHit[];
    record: InstalledPluginRecord;
    registry: PluginRegistryFile;
    spec: ReturnType<typeof resolvePluginServiceSpec>;
    processStart: string;
    tokens: {
      cardAction: string;
      substituteIntent: string;
      imUserBridge: string;
      observations: string;
    };
  }> {
    const hits: RecordedHit[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        hits.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
        });
        const path = (req.url ?? '/').split('?')[0];
        res.writeHead(200, { 'content-type': 'application/json' });
        if (path === '/botmux/card-actions/v1') {
          res.end(JSON.stringify({ schemaVersion: 1, ack: { toast: { type: 'success', content: 'ok' } } }));
          return;
        }
        if (path === '/botmux/commands/v1') {
          res.end(JSON.stringify({ schemaVersion: 1, reply: { text: 'pong' } }));
          return;
        }
        if (path === '/internal/classify') {
          res.end(JSON.stringify({ action: 'ignore' }));
          return;
        }
        if (path === '/botmux/im-user-bridge/status') {
          res.end(JSON.stringify({
            ok: true,
            platform: 'lark',
            ready: true,
            authenticated: true,
            capabilities: ['status', 'send'],
          }));
          return;
        }
        if (path === '/botmux/im-user-bridge/send') {
          res.end(JSON.stringify({ ok: true, platform: 'lark', messageId: 'om_sent_1' }));
          return;
        }
        if (path === '/internal/observations/v1') {
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (path === PLUGIN_DASHBOARD_SUMMARY_ENDPOINT) {
          res.end(JSON.stringify({
            schemaVersion: 1,
            items: [{ id: 'item-1', label: 'Status', status: 'online', count: 1 }],
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;

    const { record: installed } = installLocalPlugin(createFullCapabilityPackage());
    const record: InstalledPluginRecord = {
      ...installed,
      contributions: {
        ...installed.contributions,
        dashboard: [{
          id: PLUGIN_ID,
          route: `#/plugins/${PLUGIN_ID}`,
          entry: 'dashboard/index.js',
          summary: { schemaVersion: 1, endpoint: PLUGIN_DASHBOARD_SUMMARY_ENDPOINT },
        }],
      },
    };
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: { [PLUGIN_ID]: record },
    };
    const spec = resolvePluginServiceSpec(record, { port, pm2: { script: './service/server.js' } });
    const processStart = readFleetDurableProcessIdentity(process.pid) ?? 'proc-start-local';

    writeFileSync(pluginServiceStatePath(PLUGIN_ID), JSON.stringify({
      pluginId: PLUGIN_ID,
      updatedAt: new Date().toISOString(),
      status: 'online',
      pid: process.pid,
      processStart,
      port,
    }));
    writeFileSync(join(home, 'bots.json'), JSON.stringify([{
      larkAppId: APP_ID,
      larkAppSecret: 'fixture-secret',
      plugins: [PLUGIN_ID],
      substituteIntentPlugin: PLUGIN_ID,
    }]));

    return {
      port,
      hits,
      record,
      registry,
      spec,
      processStart,
      tokens: {
        cardAction: spec.external.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN!,
        substituteIntent: spec.external.env.BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN!,
        imUserBridge: spec.external.env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN!,
        observations: spec.external.env[PLUGIN_OBSERVATIONS_TOKEN_ENV]!,
      },
    };
  }

  function writeSupervisorFiles(options: {
    port: number;
    spec: ReturnType<typeof resolvePluginServiceSpec>;
    processStart: string;
    procConfigHash: string;
    procStatus?: 'online' | 'stopped' | 'unknown';
    running?: boolean;
  }): void {
    const desiredPath = pluginSupervisorDesiredPath();
    const statePath = pluginSupervisorStatePath();
    mkdirSync(dirname(desiredPath), { recursive: true });
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(desiredPath, JSON.stringify({
      revision: 'rev-1',
      target: PLUGIN_ID,
      services: {
        [PLUGIN_ID]: {
          running: options.running ?? true,
          spec: {
            ...options.spec,
            external: {
              ...options.spec.external,
              env: { ...options.spec.external.env, PORT: String(options.port) },
            },
          },
        },
      },
    }));
    writeFileSync(statePath, JSON.stringify({
      supervisorPid: process.pid,
      updatedAt: new Date().toISOString(),
      procs: [{
        name: pluginServiceName(PLUGIN_ID),
        appId: '',
        status: options.procStatus ?? 'online',
        pid: process.pid,
        processStart: options.processStart,
        generation: 1,
        restarts: 0,
        lastExitCode: null,
        startedAt: new Date().toISOString(),
        configHash: options.procConfigHash,
      }],
    }));
  }

  it('aggregates dashboard, daemon IPC, daemon-registered host provider, and extra ports through the shared forbiddenPorts seam', () => {
    vi.stubEnv('BOTMUX_DASHBOARD_PORT', '17891');
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '17950');
    setDefaultPluginObservationForbiddenPorts(() => new Set([18800, 0, -5, 70_000]));

    const combined = collectDefaultPluginForbiddenPorts(() => new Set([19001, Number.NaN]));
    expect(combined.has(config.dashboard.port)).toBe(true);
    expect(combined.has(17891)).toBe(true);
    expect(combined.has(17950)).toBe(true);
    expect(combined.has(18800)).toBe(true);
    expect(combined.has(19001)).toBe(true);
    expect(combined.has(0)).toBe(false);
    expect(combined.has(-5)).toBe(false);
    expect(combined.has(70_000)).toBe(false);

    // Observations helper delegates to the same shared seam.
    expect([...collectDefaultObservationForbiddenPorts()].sort((a, b) => a - b))
      .toEqual([...collectDefaultPluginForbiddenPorts()].sort((a, b) => a - b));

    // A failing host provider still keeps env/config/caller ports enforced.
    setDefaultPluginForbiddenPortsProvider(() => {
      throw new Error('transient descriptor error');
    });
    const resilient = collectDefaultPluginForbiddenPorts(() => new Set([19002]));
    expect(resilient.has(config.dashboard.port)).toBe(true);
    expect(resilient.has(17950)).toBe(true);
    expect(resilient.has(19002)).toBe(true);

    // assertServicePort also rejects default dashboard and daemon IPC ports.
    expect(() => assertServicePort(
      { pluginId: PLUGIN_ID, updatedAt: '', status: 'online', port: config.dashboard.port },
      PLUGIN_ID,
    )).toThrow('plugin_card_action_service_port_forbidden');
    expect(() => assertServicePort(
      { pluginId: PLUGIN_ID, updatedAt: '', status: 'online', port: 17950 },
      PLUGIN_ID,
    )).toThrow('plugin_card_action_service_port_forbidden');
  });

  it.each([
    'daemon_registered_provider',
    'env_daemon_ipc_port',
    'env_dashboard_port',
  ] as const)('blocks %s across all six loopback gateways with zero upstream hits, then forwards once unblocked', async (mode) => {
    const { port, hits, record, registry, tokens } = await startMockPluginServer();

    if (mode === 'daemon_registered_provider') {
      // Mirrors daemon.ts startup wiring (which only calls setDefaultPluginObservationForbiddenPorts).
      setDefaultPluginObservationForbiddenPorts(() => new Set([port]));
    } else if (mode === 'env_daemon_ipc_port') {
      vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', String(port));
    } else {
      vi.stubEnv('BOTMUX_DASHBOARD_PORT', String(port));
    }

    const cardLog = silentLog();
    const cardGateway = createPluginCardActionGateway({
      resolvePluginIds: () => [PLUGIN_ID],
      readRegistry: () => registry,
      log: cardLog,
    });
    const cmdGateway = createPluginCommandGateway({
      resolvePluginIds: () => [PLUGIN_ID],
      readRegistry: () => registry,
      log: silentLog(),
    });
    const bridgeGateway = createImUserBridgeGateway({
      readRegistry: () => registry,
      log: silentLog(),
    });
    dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      circuitFailureThreshold: 10,
    });

    // 1. Card action gateway (default production path)
    await expect(cardGateway.dispatch({
      action: { value: { action: 'guard.submit' } },
    }, APP_ID)).resolves.toBeUndefined();

    // 2. Command gateway execute + afterClose (default production path)
    await expect(cmdGateway.execute(PLUGIN_ID, commandInvocation())).resolves.toEqual({
      ok: false,
      error: 'plugin_command_service_offline',
    });
    await expect(cmdGateway.afterClose(commandInvocation('/close'))).resolves.toEqual([{
      ok: false,
      error: 'plugin_command_service_offline',
    }]);

    // 3. Substitute intent gateway
    await expect(classifySubstituteIntent(APP_ID, PLUGIN_ID, 'hello')).resolves.toBe('classifier_unavailable');

    // 4. IM user bridge gateway (no explicit forbiddenPorts option, like daemon callers)
    const bridgeStatus = await bridgeGateway.probeStatus('lark', [PLUGIN_ID]);
    expect(bridgeStatus.bridges[0]).toMatchObject({
      pluginId: PLUGIN_ID,
      ready: false,
      reason: 'plugin_service_unavailable',
    });
    const bridgeSend = await bridgeGateway.send(
      'lark',
      { platform: 'lark', sessionId: 's1', chatId: 'oc_1', scope: 'chat', text: 'hi' },
      { enabledPluginIds: [PLUGIN_ID], bridgePluginId: PLUGIN_ID },
    );
    expect(bridgeSend).toMatchObject({ ok: false, status: 503, code: 'plugin_service_unavailable' });

    // 5. Dashboard summary loader (no explicit resolveTarget or forbiddenPorts)
    const blockedSummaries = await listPluginDashboardSummaries({ records: [record] });
    expect(blockedSummaries).toEqual([expect.objectContaining({
      pluginId: PLUGIN_ID,
      status: 'unavailable',
      items: [],
    })]);

    // 6. Observations dispatcher
    dispatcher.emit(APP_ID, buildImMessageObservation({
      messageId: 'om_obs_blocked',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();

    // Zero SSRF hits and zero bearer token leakage across all 6 gateways!
    expect(hits).toHaveLength(0);

    // Clear the forbidden port -> all 6 live verified plugin gateways succeed cleanly.
    setDefaultPluginObservationForbiddenPorts(undefined);
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '');
    vi.stubEnv('BOTMUX_DASHBOARD_PORT', '');

    await expect(cardGateway.dispatch({
      action: { value: { action: 'guard.submit' } },
    }, APP_ID)).resolves.toEqual({ toast: { type: 'success', content: 'ok' } });

    await expect(cmdGateway.execute(PLUGIN_ID, commandInvocation())).resolves.toEqual({
      ok: true,
      reply: { kind: 'text', text: 'pong' },
    });

    await expect(classifySubstituteIntent(APP_ID, PLUGIN_ID, 'hello')).resolves.toBe('classifier_ignore');

    const okBridgeSend = await bridgeGateway.send(
      'lark',
      { platform: 'lark', sessionId: 's1', chatId: 'oc_1', scope: 'chat', text: 'hi' },
      { enabledPluginIds: [PLUGIN_ID], bridgePluginId: PLUGIN_ID },
    );
    expect(okBridgeSend).toMatchObject({ ok: true, status: 200, pluginId: PLUGIN_ID });

    const okSummaries = await listPluginDashboardSummaries({ records: [record] });
    expect(okSummaries).toEqual([expect.objectContaining({
      pluginId: PLUGIN_ID,
      status: 'ok',
      items: [{ id: 'item-1', label: 'Status', status: 'online', count: 1 }],
    })]);

    dispatcher.emit(APP_ID, buildImMessageObservation({
      messageId: 'om_obs_allowed',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();

    expect(hits.map(hit => ({ url: hit.url, authorization: hit.authorization }))).toEqual([
      { url: '/botmux/card-actions/v1', authorization: `Bearer ${tokens.cardAction}` },
      { url: '/botmux/commands/v1', authorization: `Bearer ${tokens.cardAction}` },
      { url: '/internal/classify', authorization: `Bearer ${tokens.substituteIntent}` },
      { url: '/botmux/im-user-bridge/send', authorization: `Bearer ${tokens.imUserBridge}` },
      { url: PLUGIN_DASHBOARD_SUMMARY_ENDPOINT, authorization: `Bearer ${tokens.cardAction}` },
      { url: '/internal/observations/v1', authorization: `Bearer ${tokens.observations}` },
    ]);
  });

  it('rejects stale/dead/recycled PID and unverified service.json in card-action and command gateways', async () => {
    const { port, hits, registry, spec, processStart, tokens } = await startMockPluginServer();

    // Obtain a guaranteed-dead PID by spawning and reaping a trivial child process.
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = exited.pid ?? 999_999;

    const cardGateway = createPluginCardActionGateway({
      resolvePluginIds: () => [PLUGIN_ID],
      readRegistry: () => registry,
      log: silentLog(),
    });
    const cmdGateway = createPluginCommandGateway({
      resolvePluginIds: () => [PLUGIN_ID],
      readRegistry: () => registry,
      log: silentLog(),
    });

    const staleStates = [
      // Missing pid & processStart (legacy cached service.json with no live identity)
      { pluginId: PLUGIN_ID, updatedAt: new Date().toISOString(), status: 'online', port },
      // Dead PID (port recycled by another local process)
      { pluginId: PLUGIN_ID, updatedAt: new Date().toISOString(), status: 'online', pid: deadPid, processStart, port },
      // Live PID with mismatched processStart (OS recycled the PID for an unrelated process)
      { pluginId: PLUGIN_ID, updatedAt: new Date().toISOString(), status: 'online', pid: process.pid, processStart: 'stale-other-boot', port },
      // Missing processStart even with live PID
      { pluginId: PLUGIN_ID, updatedAt: new Date().toISOString(), status: 'online', pid: process.pid, port },
    ];

    for (const stale of staleStates) {
      writeFileSync(pluginServiceStatePath(PLUGIN_ID), JSON.stringify(stale));
      await expect(cardGateway.dispatch({
        action: { value: { action: 'guard.submit' } },
      }, APP_ID)).resolves.toBeUndefined();
      await expect(cmdGateway.execute(PLUGIN_ID, commandInvocation())).resolves.toEqual({
        ok: false,
        error: 'plugin_command_service_offline',
      });
    }

    // Legacy readServiceState injection carrying dead/recycled PID or forbidden port also fails closed.
    const legacyPidCardGateway = createPluginCardActionGateway({
      resolvePluginIds: () => [PLUGIN_ID],
      readRegistry: () => registry,
      readServiceState: () => ({
        pluginId: PLUGIN_ID,
        updatedAt: new Date().toISOString(),
        status: 'online',
        pid: process.pid,
        processStart: 'wrong-birth-identity',
        port,
      }),
      readToken: () => tokens.cardAction,
      log: silentLog(),
    });
    await expect(legacyPidCardGateway.dispatch({
      action: { value: { action: 'guard.submit' } },
    }, APP_ID)).resolves.toBeUndefined();

    const legacyForbiddenCmdGateway = createPluginCommandGateway({
      resolvePluginIds: () => [PLUGIN_ID],
      readRegistry: () => registry,
      readServiceState: () => ({
        pluginId: PLUGIN_ID,
        updatedAt: new Date().toISOString(),
        status: 'online',
        port,
      }),
      readToken: () => tokens.cardAction,
      forbiddenPorts: () => new Set([port]),
      log: silentLog(),
    });
    await expect(legacyForbiddenCmdGateway.execute(PLUGIN_ID, commandInvocation())).resolves.toEqual({
      ok: false,
      error: 'plugin_command_service_port_forbidden',
    });

    // Supervisor mode: mismatched configHash (stale generation during restart) fails closed.
    writeSupervisorFiles({
      port,
      spec,
      processStart,
      procConfigHash: 'stale-previous-generation-hash',
    });
    await expect(cardGateway.dispatch({
      action: { value: { action: 'guard.submit' } },
    }, APP_ID)).resolves.toBeUndefined();
    await expect(cmdGateway.execute(PLUGIN_ID, commandInvocation())).resolves.toEqual({
      ok: false,
      error: 'plugin_command_service_offline',
    });
    expect(hits).toHaveLength(0);

    // Supervisor mode with matching configHash and live verified process succeeds!
    writeSupervisorFiles({
      port,
      spec,
      processStart,
      procConfigHash: spec.external.configHash,
    });
    await expect(cardGateway.dispatch({
      action: { value: { action: 'guard.submit' } },
    }, APP_ID)).resolves.toEqual({ toast: { type: 'success', content: 'ok' } });
    await expect(cmdGateway.execute(PLUGIN_ID, commandInvocation())).resolves.toEqual({
      ok: true,
      reply: { kind: 'text', text: 'pong' },
    });
    expect(hits).toHaveLength(2);
    expect(hits.every(hit => hit.authorization === `Bearer ${tokens.cardAction}`)).toBe(true);
  });

  it('rejects default dashboard port inside resolveRunningPluginServiceTarget even without explicit forbiddenPorts', () => {
    const processStart = readFleetDurableProcessIdentity(process.pid) ?? 'boot-1';
    const result = resolveRunningPluginServiceTarget(PLUGIN_ID, {
      readServiceState: () => ({
        pluginId: PLUGIN_ID,
        updatedAt: new Date().toISOString(),
        status: 'online',
        pid: process.pid,
        processStart,
        port: config.dashboard.port,
      }),
      hasSupervisorFiles: () => false,
      readToken: () => 't'.repeat(43),
    });
    expect(result).toEqual({ ok: false, status: 503, error: 'plugin_service_unavailable' });
  });
});
