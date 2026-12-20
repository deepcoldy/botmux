import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginObservationBatchEnvelope } from '../src/core/cognition/types.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import {
  __testOnly_setPluginObservationDispatcher,
  emitPluginObservation,
  PluginObservationDispatcher,
  setDefaultPluginObservationForbiddenPorts,
} from '../src/core/plugins/observations/dispatcher.js';
import {
  buildAsyncTriggerSettledObservation,
  buildImMessageObservation,
  buildScheduleSettledObservation,
  buildTriggerSessionObservation,
  buildVcActivityObservation,
  buildVcTranscriptObservation,
} from '../src/core/plugins/observations/emitters.js';
import { triggerSessionTurn } from '../src/core/trigger-session.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import * as asyncTriggerStore from '../src/services/async-trigger-store.js';
import { PLUGIN_OBSERVATIONS_TOKEN_ENV } from '../src/core/plugins/observations/protocol.js';
import { pluginServiceStatePath } from '../src/core/plugins/paths.js';
import { resolvePluginServiceSpec } from '../src/core/plugins/service-manager.js';
import {
  pluginServiceName,
  pluginSupervisorDesiredPath,
  pluginSupervisorStatePath,
} from '../src/core/plugins/supervisor-store.js';
import { readFleetDurableProcessIdentity } from '../src/utils/process-identity.js';

const pluginId = 'obs-integration';
const appId = 'cli_obs_int';
const endpoint = '/internal/observations/v1';

describe('plugin observations end-to-end loopback integration', () => {
  let home: string;
  let server: Server | undefined;
  let dispatcher: PluginObservationDispatcher | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-observations-int-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTS_CONFIG', join(home, 'bots.json'));
  });

  afterEach(async () => {
    asyncTriggerStore.setAsyncTriggerSettlementObserver(undefined);
    setDefaultPluginObservationForbiddenPorts(undefined);
    __testOnly_setPluginObservationDispatcher(undefined);
    __testOnly_resetBotRegistry();
    dispatcher?.stop();
    dispatcher = undefined;
    const activeServer = server;
    if (activeServer?.listening) {
      activeServer.closeAllConnections();
      await new Promise<void>(resolve => activeServer.close(() => resolve()));
    }
    server = undefined;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function createPackage(includeTextPreview = false): string {
    const root = join(home, 'pkg');
    mkdirSync(join(root, 'dist', 'observations'), { recursive: true });
    mkdirSync(join(root, 'dist', 'service'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `botmux-plugin-${pluginId}`,
      version: '1.0.0',
      keywords: ['botmux-plugin'],
      botmux: { schemaVersion: 1, id: pluginId, service: { mode: 'manual' } },
    }));
    writeFileSync(join(root, 'dist', 'observations', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      endpoint,
      sources: ['im.message', 'vc.meeting', 'schedule.run', 'trigger.result'],
      includeTextPreview,
      maxBatchSize: 16,
    }));
    writeFileSync(join(root, 'dist', 'service', 'index.js'), 'export default { port: 40191, pm2: { script: "./service/server.js" } };\n');
    return root;
  }

  async function startObservationServer(
    reply: (res: ServerResponse, reqInfo: { method?: string; path?: string; authorization?: string; body: PluginObservationBatchEnvelope }) => void,
    options: { includeTextPreview?: boolean; supervisorMode?: boolean; mismatchConfigHash?: boolean } = {},
  ) {
    const requests: Array<{ method?: string; path?: string; authorization?: string; body: PluginObservationBatchEnvelope }> = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const entry = {
          method: req.method,
          path: req.url,
          authorization: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as PluginObservationBatchEnvelope,
        };
        requests.push(entry);
        reply(res, entry);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;

    const { record } = installLocalPlugin(createPackage(options.includeTextPreview ?? false));
    const spec = resolvePluginServiceSpec(record, { port, pm2: { script: './service/server.js' } });
    const processStart = readFleetDurableProcessIdentity(process.pid) ?? 'proc-start-local';

    if (options.supervisorMode) {
      const desiredPath = pluginSupervisorDesiredPath();
      const statePath = pluginSupervisorStatePath();
      mkdirSync(dirname(desiredPath), { recursive: true });
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(desiredPath, JSON.stringify({
        revision: 'rev-1',
        target: '',
        services: {
          [pluginId]: {
            running: true,
            spec,
          },
        },
      }));
      writeFileSync(statePath, JSON.stringify({
        supervisorPid: process.pid,
        updatedAt: new Date().toISOString(),
        procs: [{
          name: pluginServiceName(pluginId),
          appId: '',
          status: 'online',
          pid: process.pid,
          processStart,
          generation: 1,
          restarts: 0,
          lastExitCode: null,
          startedAt: new Date().toISOString(),
          configHash: options.mismatchConfigHash ? 'stale-old-config-hash' : spec.external.configHash,
        }],
      }));
    } else {
      writeFileSync(pluginServiceStatePath(pluginId), JSON.stringify({
        pluginId,
        status: 'online',
        pid: process.pid,
        processStart,
        port,
      }));
    }

    writeFileSync(join(home, 'bots.json'), JSON.stringify([{
      larkAppId: appId,
      larkAppSecret: 'fixture-secret',
      plugins: [pluginId],
    }]));

    return {
      port,
      spec,
      processStart,
      requests,
      token: spec.external.env[PLUGIN_OBSERVATIONS_TOKEN_ENV]!,
    };
  }

  it('delivers all four normalized observation sources over real loopback with Bearer auth and metadata-only default', async () => {
    const { requests, token } = await startObservationServer(res => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    dispatcher = new PluginObservationDispatcher();
    dispatcher.emit(appId, buildImMessageObservation({
      messageId: 'om_real_1',
      chatId: 'oc_real',
      chatType: 'group',
      scope: 'thread',
      msgType: 'text',
      sender: { sender_id: { open_id: 'ou_u1' }, sender_type: 'user' },
      textPreview: 'do not send by default',
    }));
    dispatcher.emit(appId, buildVcActivityObservation('mtg_real', {
      source: 'push',
      type: 'chat_received',
      meetingId: 'mtg_real',
      itemKey: 'chat:1',
      sender: { openId: 'ou_u2' },
      text: 'meeting chat secret',
    }));
    dispatcher.emit(appId, buildVcTranscriptObservation('mtg_real', {
      sentenceId: 's_1',
      text: 'transcript line',
      revision: 1,
      speaker: { openId: 'ou_u2' },
      firstSeenAt: '2026-12-16T00:00:00.000Z',
      lastSeenAt: '2026-12-16T00:00:00.000Z',
      lastChangedAt: '2026-12-16T00:00:00.000Z',
      firstSeenPollOrdinal: 1,
      lastSeenPollOrdinal: 1,
      lastChangedPollOrdinal: 1,
      final: true,
      stable: true,
    }));
    dispatcher.emit(appId, buildScheduleSettledObservation({
      task: { id: 'sch_real', name: 'Morning Check', chatId: 'oc_real', parsed: { kind: 'cron', cron: '0 9 * * *' } } as never,
      status: 'ok',
      runId: 'run_real_1',
    }));
    dispatcher.emit(appId, buildTriggerSessionObservation(
      { source: { type: 'webhook', connectorId: 'ci' }, target: { kind: 'turn', chatId: 'oc_real' } },
      { ok: true, triggerId: 'trg_real_1', action: 'completed', target: { kind: 'turn', sessionId: 'sess_real', chatId: 'oc_real' } },
    ));
    await dispatcher.waitForIdle();

    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('POST');
    expect(requests[0]!.path).toBe(endpoint);
    expect(requests[0]!.authorization).toBe(`Bearer ${token}`);
    expect(requests[0]!.body.schemaVersion).toBe(1);
    expect(requests[0]!.body.larkAppId).toBe(appId);
    expect(requests[0]!.body.droppedSinceLastDelivery).toBe(0);
    expect(requests[0]!.body.events.map(e => `${e.source}:${e.kind}`)).toEqual([
      'im.message:message',
      'vc.meeting:vc_activity',
      'vc.meeting:vc_transcript',
      'schedule.run:schedule_settled',
      'trigger.result:trigger_settled',
    ]);
    // includeTextPreview defaulted to false -> zero textPreview leaked over the wire!
    expect(requests[0]!.body.events.every(e => e.textPreview === undefined)).toBe(true);
  });

  it('rejects real HTTP 307 redirects without following them and isolates stalled responses by timeout', async () => {
    let mode: 'redirect' | 'stall' = 'redirect';
    const { requests } = await startObservationServer(res => {
      if (mode === 'redirect') {
        res.writeHead(307, { location: 'http://127.0.0.1:9/evil' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.flushHeaders();
      // Intentionally stall body without ending.
    });

    dispatcher = new PluginObservationDispatcher({ timeoutMs: 150, circuitFailureThreshold: 10 });
    dispatcher.emit(appId, buildImMessageObservation({
      messageId: 'om_redir',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();
    expect(requests).toHaveLength(1);
    expect(dispatcher.snapshotStats()[0]!.consecutiveFailures).toBe(1);
    expect(dispatcher.snapshotStats()[0]!.droppedByApp[appId]).toBe(1);

    mode = 'stall';
    dispatcher.emit(appId, buildImMessageObservation({
      messageId: 'om_stall',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();
    expect(requests).toHaveLength(2);
    expect(dispatcher.snapshotStats()[0]!.consecutiveFailures).toBe(2);
    expect(dispatcher.snapshotStats()[0]!.droppedByApp[appId]).toBe(2);
  });

  it('fails closed on supervisor configHash mismatch and delivers once configHash matches', async () => {
    const { requests, spec, processStart } = await startObservationServer(
      res => { res.writeHead(204); res.end(); },
      { supervisorMode: true, mismatchConfigHash: true },
    );

    dispatcher = new PluginObservationDispatcher({ circuitFailureThreshold: 10 });
    dispatcher.emit(appId, buildImMessageObservation({
      messageId: 'om_stale_hash',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();
    // Stale configHash must refuse to dial the loopback server or leak the bearer token!
    expect(requests).toHaveLength(0);
    expect(dispatcher.snapshotStats()[0]!.droppedByApp[appId]).toBe(1);

    // Update live supervisor state to matching configHash -> next event delivers with droppedSinceLastDelivery=1.
    writeFileSync(pluginSupervisorStatePath(), JSON.stringify({
      supervisorPid: process.pid,
      updatedAt: new Date().toISOString(),
      procs: [{
        name: pluginServiceName(pluginId),
        appId: '',
        status: 'online',
        pid: process.pid,
        processStart,
        generation: 1,
        restarts: 0,
        lastExitCode: null,
        startedAt: new Date().toISOString(),
        configHash: spec.external.configHash,
      }],
    }));
    dispatcher.emit(appId, buildImMessageObservation({
      messageId: 'om_fresh_hash',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.droppedSinceLastDelivery).toBe(1);
    expect(requests[0]!.body.events.map(e => e.eventId)).toEqual(['im.message:om_fresh_hash']);
  });

  it('blocks forbidden host loopback ports (daemon IPC / dashboard / worker) and never leaks observations bearer token', async () => {
    const { port, requests } = await startObservationServer(res => {
      res.writeHead(200);
      res.end();
    });

    setDefaultPluginObservationForbiddenPorts(() => new Set([port]));
    dispatcher = new PluginObservationDispatcher({ circuitFailureThreshold: 10 });
    dispatcher.emit(appId, buildImMessageObservation({
      messageId: 'om_ssrf',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
    }));
    await dispatcher.waitForIdle();
    expect(requests).toHaveLength(0);
    expect(dispatcher.snapshotStats()[0]!.droppedByApp[appId]).toBe(1);
  });

  it('suppresses private duty-sessions guidance in triggerSessionTurn and emits transition-gated async trigger settlements once', async () => {
    const { requests } = await startObservationServer(
      res => { res.writeHead(204); res.end(); },
      { includeTextPreview: true },
    );
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', plugins: [pluginId] } as never);

    dispatcher = new PluginObservationDispatcher();
    __testOnly_setPluginObservationDispatcher(dispatcher);

    // P1-3: duty-sessions / persistInputHistory: false must NEVER emit trigger observations.
    const privateRes = await triggerSessionTurn(
      {
        source: { type: 'ui', connectorId: 'duty-sessions', requestId: 'req_duty_1' },
        target: { kind: 'turn', sessionId: 'missing_sess' },
        envelope: { format: 'text', sourceName: 'duty-sessions', trusted: false, rawText: 'internal note' },
      },
      { larkAppId: appId, activeSessions: new Map() },
      { persistInputHistory: false },
    );
    expect(privateRes.ok).toBe(false);

    // Ordinary non-private trigger settlement emits cleanly.
    const normalRes = await triggerSessionTurn(
      {
        source: { type: 'webhook', connectorId: 'ci', requestId: 'req_ci_1' },
        target: { kind: 'turn', sessionId: 'missing_sess' },
        envelope: { format: 'text', sourceName: 'ci', trusted: false, rawText: 'deploy failed' },
      },
      { larkAppId: appId, activeSessions: new Map() },
    );
    expect(normalRes.ok).toBe(false);
    await dispatcher.waitForIdle();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.events.map(e => e.eventId)).toEqual(['trigger.result:req_ci_1']);

    // P1-5: transition-gated asyncTriggerStore observer emits ONCE per terminal transition,
    // never double-emits on repeated recordTerminalFailureStrict, and never emits false failed after interrupted.
    const asyncSessionId = `sess_async_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    requests.length = 0;
    asyncTriggerStore.setAsyncTriggerSettlementObserver(settled => {
      emitPluginObservation(settled.ownerLarkAppId, buildAsyncTriggerSettledObservation({
        triggerId: settled.triggerId,
        sessionId: settled.sessionId,
        status: settled.status,
        settledAtMs: settled.settledAtMs,
        content: settled.content,
        errorCode: settled.errorCode,
      }));
    });

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_fail', 1000, appId);
    asyncTriggerStore.recordTerminalFailureStrict(asyncSessionId, 'trg_fail', 1100, appId, 'provider_err');
    asyncTriggerStore.recordTerminalFailureStrict(asyncSessionId, 'trg_fail', 1200, appId, 'provider_err');

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_int', 2000, appId);
    asyncTriggerStore.recordInterruptedStrict(asyncSessionId, 'trg_int', 2100, appId);
    asyncTriggerStore.recordTerminalFailureStrict(asyncSessionId, 'trg_int', 2200, appId, 'late_err');

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_ok', 3000, appId);
    asyncTriggerStore.recordCompletedStrict(asyncSessionId, 'trg_ok', 'all done', 3100, appId);
    asyncTriggerStore.recordCompletedStrict(asyncSessionId, 'trg_ok', 'all done dup', 3200, appId);

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_cap', 4000, appId);
    asyncTriggerStore.settlePendingCapacityTrigger(asyncSessionId, 'trg_cap', 4100, appId, 'capacity_rejected');

    // R2-P2-1: upgrading an already-failed dispatch_unknown trigger to turn_terminal or superseded
    // must NOT emit a duplicate failed observation for the same triggerId, while pending -> superseded emits once.
    asyncTriggerStore.recordPending(asyncSessionId, 'trg_upg', 5000, appId);
    asyncTriggerStore.recordFailedStrict(asyncSessionId, 'trg_upg', 5100, appId, 'dispatch_unknown');
    asyncTriggerStore.recordTerminalFailureStrict(asyncSessionId, 'trg_upg', 5200, appId, 'provider_err');

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_sup_after_fail', 6000, appId);
    asyncTriggerStore.recordFailedStrict(asyncSessionId, 'trg_sup_after_fail', 6100, appId, 'dispatch_unknown');
    asyncTriggerStore.recordPending(asyncSessionId, 'trg_sup_pending', 6200, appId);
    asyncTriggerStore.recordPending(asyncSessionId, 'trg_succ', 6300, appId);
    asyncTriggerStore.recordCompletedStrict(asyncSessionId, 'trg_succ', 'done', 6400, appId);
    expect(
      asyncTriggerStore.supersedePendingTriggerByCompletedSuccessorStrict(
        asyncSessionId, 'trg_sup_after_fail', 'trg_succ', 6500, appId,
      ),
    ).toBe('superseded');
    expect(
      asyncTriggerStore.supersedePendingTriggerByCompletedSuccessorStrict(
        asyncSessionId, 'trg_sup_pending', 'trg_succ', 6600, appId,
      ),
    ).toBe('superseded');

    // Review follow-up: overwriting an already-terminal failed trigger with interrupted
    // or completed (dispatch_unknown -> interrupted/completed, turn_terminal -> interrupted)
    // must keep first-terminal-entry uniqueness and never emit a second contradictory eventId.
    asyncTriggerStore.recordPending(asyncSessionId, 'trg_fail_to_int', 6700, appId);
    asyncTriggerStore.recordFailedStrict(asyncSessionId, 'trg_fail_to_int', 6750, appId, 'dispatch_unknown');
    asyncTriggerStore.recordInterruptedStrict(asyncSessionId, 'trg_fail_to_int', 6800, appId);

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_term_to_int', 6900, appId);
    asyncTriggerStore.recordTerminalFailureStrict(asyncSessionId, 'trg_term_to_int', 6950, appId, 'provider_err');
    asyncTriggerStore.recordInterruptedStrict(asyncSessionId, 'trg_term_to_int', 7000, appId);

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_fail_to_ok', 7100, appId);
    asyncTriggerStore.recordFailedStrict(asyncSessionId, 'trg_fail_to_ok', 7150, appId, 'dispatch_unknown');
    asyncTriggerStore.recordCompletedStrict(asyncSessionId, 'trg_fail_to_ok', 'late completion', 7200, appId);

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_fail_to_ok_soft', 7220, appId);
    asyncTriggerStore.recordFailedStrict(asyncSessionId, 'trg_fail_to_ok_soft', 7250, appId, 'dispatch_unknown');
    asyncTriggerStore.recordCompleted(asyncSessionId, 'trg_fail_to_ok_soft', 'late soft completion', 7280, appId);

    asyncTriggerStore.recordPending(asyncSessionId, 'trg_fail_to_repair', 7300, appId);
    asyncTriggerStore.recordFailedStrict(asyncSessionId, 'trg_fail_to_repair', 7350, appId, 'dispatch_unknown');
    asyncTriggerStore.repairPendingCompletion(asyncSessionId, 'trg_fail_to_repair', appId, 7300, 'repaired');

    await dispatcher.waitForIdle();
    const emitted = requests.flatMap(r => r.body.events);
    expect(emitted.map(e => ({ id: e.eventId, state: e.state, asyncStatus: e.meta?.asyncStatus }))).toEqual([
      { id: 'trigger.result:trg_fail', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_int', state: 'failed', asyncStatus: 'interrupted' },
      { id: 'trigger.result:trg_ok', state: 'resolved', asyncStatus: 'completed' },
      { id: 'trigger.result:trg_cap', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_upg', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_sup_after_fail', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_succ', state: 'resolved', asyncStatus: 'completed' },
      { id: 'trigger.result:trg_sup_pending', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_fail_to_int', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_term_to_int', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_fail_to_ok', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_fail_to_ok_soft', state: 'failed', asyncStatus: 'failed' },
      { id: 'trigger.result:trg_fail_to_repair', state: 'failed', asyncStatus: 'failed' },
    ]);

    // R3-P2-1 (pins M25): post-barrier async dispatch fault persists dispatch_unknown via
    // asyncTriggerStore (emits once) and triggerSessionTurn must NOT double-emit a second event.
    requests.length = 0;
    const faultSessionId = `sess_fault_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const faultChatId = `http_async_${faultSessionId}`;
    const activeSessions = new Map([[`${faultChatId}:${appId}`, {
      session: {
        sessionId: faultSessionId,
        larkAppId: appId,
        chatId: faultChatId,
        rootMessageId: faultChatId,
        status: 'active',
        scope: 'chat',
        cliId: 'codex',
        workingDir: home,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        workerGeneration: 1,
      },
      larkAppId: appId,
      chatId: faultChatId,
      chatType: 'p2p',
      workerGeneration: 1,
      worker: {
        connected: true,
        killed: false,
        send: () => { throw new Error('simulated_ipc_write_fault'); },
      },
    } as never]]);
    const faultRes = await triggerSessionTurn(
      {
        source: { type: 'webhook', connectorId: 'ci', requestId: 'req_fault_1' },
        target: { kind: 'turn', sessionId: faultSessionId },
        envelope: { format: 'text', sourceName: 'ci', trusted: false, rawText: 'run job' },
        options: { asyncReturnSessionId: true, turnIdempotencyKey: `idem-fault-${Date.now()}` },
      },
      { larkAppId: appId, activeSessions },
    );
    expect(faultRes.ok).toBe(false);
    expect(faultRes.triggerId).toBeTruthy();
    await dispatcher.waitForIdle();
    const faultEvents = requests.flatMap(r => r.body.events);
    expect(faultEvents).toHaveLength(1);
    expect(faultEvents[0]!.eventId).toBe(`trigger.result:${faultRes.triggerId}`);
    expect(faultEvents[0]!.state).toBe('failed');
  });
});
