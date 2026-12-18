import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import {
  PLUGIN_OBSERVATION_EVENT_KINDS,
  PLUGIN_OBSERVATION_SOURCES,
  type PluginObservationBatchEnvelope,
} from '../src/core/cognition/index.js';
import { PluginObservationDispatcher } from '../src/core/plugins/observations/dispatcher.js';
import { buildTraceSettledObservation } from '../src/core/plugins/observations/emitters.js';
import { parsePluginObservationsContribution } from '../src/core/plugins/observations/protocol.js';
import type { InstalledPluginRecord, PluginObservationsContribution } from '../src/core/plugins/types.js';
import { ensureSessionOncallTraceDir, recordOncallTraceClosed } from '../src/services/oncall-trace.js';
import { recordTraceOrigin, traceReportRequest, type Signal } from '../src/services/oncall-trace-report.js';
import { notifyOncallTraceSettled, setTraceSettledObserver } from '../src/services/oncall-trace-runtime.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import type { Session } from '../src/types.js';

function makePlugin(id: string, observations: PluginObservationsContribution): InstalledPluginRecord {
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: `/tmp/${id}` },
    manifest: { schemaVersion: 1, id, service: { mode: 'manual' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'manual' },
      observations,
    },
    installedAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

describe('trace.settled plugin observation source', () => {
  let rootDir: string;
  let bot: BotConfig;
  let session: Session;
  let traceDir: string;
  let protection: ProtectedResultStore;

  beforeEach(() => {
    setTraceSettledObserver(undefined);
    __testOnly_resetBotRegistry();
    rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-trace-obs-')));
    const homeDir = join(rootDir, 'home');
    const archivesDir = join(rootDir, 'archives');
    const workingDir = join(rootDir, 'work');
    const dataDir = join(homeDir, '.botmux', 'data');
    mkdirSync(archivesDir, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const botsFile = join(homeDir, '.botmux', 'bots.json');
    writeFileSync(botsFile, JSON.stringify([{
      larkAppId: 'cli_fixture_trace',
      larkAppSecret: 'fixture-secret-placeholder',
      cliId: 'codex',
      defaultOncall: { enabled: true, workingDir, traceDir: archivesDir },
      oncallChats: [{ chatId: 'oc_fixture_trace', workingDir }],
    }]));
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('BOTS_CONFIG', botsFile);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    const [loaded] = loadBotConfigs();
    bot = loaded!;
    registerBot(bot);
    protection = new ProtectedResultStore(dataDir);
    session = {
      sessionId: 'sess-trace-obs-1',
      chatId: 'oc_fixture_trace',
      larkAppId: bot.larkAppId,
      chatType: 'group',
      status: 'active',
      scope: 'thread',
      rootMessageId: 'om_fixture_root',
      cliId: 'codex',
      title: 'fixture',
      createdAt: '2026-12-19T00:00:00.000Z',
      workingDir,
    } as Session;
    traceDir = ensureSessionOncallTraceDir({ bot, session, protection })!;
    session.oncallTraceDir = traceDir;
    session.oncallTraceRoot = dirname(dirname(traceDir));
  });

  afterEach(() => {
    setTraceSettledObserver(undefined);
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('registers trace.settled source and trace_settled event kind in protocol validation', () => {
    expect(PLUGIN_OBSERVATION_SOURCES).toContain('trace.settled');
    expect(PLUGIN_OBSERVATION_EVENT_KINDS).toContain('trace_settled');

    expect(parsePluginObservationsContribution({
      schemaVersion: 1,
      endpoint: '/observations',
      sources: ['trace.settled'],
    })).toEqual({
      schemaVersion: 1,
      endpoint: '/observations',
      sources: ['trace.settled'],
    });
    expect(() => parsePluginObservationsContribution({
      schemaVersion: 1,
      endpoint: '/observations',
      sources: ['trace.settled', 'trace.settled'],
    })).toThrow('duplicate_plugin_observations_source:trace.settled');
  });

  it('builds deterministic events, hashes traceDir, maps states, and strips callback secrets and raw host paths', () => {
    const hostPath = '/srv/sensitive-host/traces/2026-12-19/sess-1';
    const expectedHash = createHash('sha256').update(hostPath, 'utf8').digest('hex').slice(0, 16);

    const updatedA = buildTraceSettledObservation({
      sessionId: 'sess-1',
      chatId: 'oc_fixture_trace',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      updatedAt: '2026-12-19T01:00:00.000Z',
      turnCount: 3,
      hasSummary: true,
      loadedSkillCount: 2,
      summarySignal: `Gateway pool exhausted at ${hostPath} (Bearer super_secret_token_value)`,
      summaryDigest: 'aaaa1111bbbb2222',
      nowMs: 1_000,
    });
    const updatedB = buildTraceSettledObservation({
      sessionId: 'sess-1',
      chatId: 'oc_fixture_trace',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      updatedAt: '2026-12-19T01:00:00.000Z',
      turnCount: 3,
      hasSummary: true,
      loadedSkillCount: 2,
      summarySignal: 'Gateway pool exhausted',
      summaryDigest: 'aaaa1111bbbb2222',
      nowMs: 9_999_999,
    });
    const updatedV2 = buildTraceSettledObservation({
      sessionId: 'sess-1',
      chatId: 'oc_fixture_trace',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      updatedAt: '2026-12-19T01:00:00.000Z',
      turnCount: 3,
      hasSummary: true,
      loadedSkillCount: 2,
      summarySignal: 'Updated finding',
      summaryDigest: 'cccc3333dddd4444',
    });

    expect(updatedA.eventId).toBe(updatedB.eventId);
    expect(updatedA.eventId).toMatch(/^trace\.settled:sess-1:[a-f0-9]{16}$/);
    expect(updatedV2.eventId).not.toBe(updatedA.eventId);
    expect(updatedA.source).toBe('trace.settled');
    expect(updatedA.kind).toBe('trace_settled');
    expect(updatedA.state).toBe('updated');
    expect(updatedA.channelRef).toEqual({ chatId: 'oc_fixture_trace', sessionId: 'sess-1' });
    expect(updatedA.meta).toEqual({
      mode: 'oncall',
      turnCount: 3,
      hasSummary: true,
      loadedSkillCount: 2,
      traceDirHash: expectedHash,
    });
    const serialized = JSON.stringify(updatedA);
    expect(serialized).not.toContain(hostPath);
    expect(serialized).not.toContain('super_secret_token_value');

    const withCallback = buildTraceSettledObservation({
      sessionId: 'sess-1',
      traceDir: hostPath,
      mode: 'general',
      status: 'closed',
      turnCount: 1,
      hasSummary: true,
      loadedSkillCount: 0,
      summarySignal: 'Inspect http://127.0.0.1:9999/oauth/callback?code=SECRET_CODE',
      revision: 'rev-42',
    });
    expect(withCallback.eventId).toBe('trace.settled:sess-1:rev-42');
    expect(withCallback.state).toBe('resolved');
    expect(withCallback.meta?.mode).toBe('general');
    expect(withCallback.textPreview).toBeUndefined();

    const failed = buildTraceSettledObservation({
      sessionId: 'sess-2',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'failed',
      turnCount: 0,
      hasSummary: false,
      loadedSkillCount: 0,
      revision: 'bad revision with\nnewline',
    });
    expect(failed.state).toBe('failed');
    expect(failed.eventId).toMatch(/^trace\.settled:sess-2:h-[a-f0-9]{14}$/);

    // UTC normalization and deterministic eventId when updatedAt is omitted.
    const tzEvt = buildTraceSettledObservation({
      sessionId: 'sess-3',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      updatedAt: '2026-12-19T09:00:00+08:00',
      turnCount: 1,
      hasSummary: false,
      loadedSkillCount: 0,
    });
    expect(tzEvt.ts).toBe('2026-12-19T01:00:00.000Z');
    const noTsA = buildTraceSettledObservation({
      sessionId: 'sess-3',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      turnCount: 1,
      hasSummary: false,
      loadedSkillCount: 0,
      nowMs: 1_000,
    });
    const noTsB = buildTraceSettledObservation({
      sessionId: 'sess-3',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      turnCount: 1,
      hasSummary: false,
      loadedSkillCount: 0,
      nowMs: 9_999,
    });
    expect(noTsA.eventId).toBe(noTsB.eventId);

    // C0/C1/Cf-split secrets & paths, URI userinfo, cookies, and Feishu tokens cannot leak.
    const obfuscated = buildTraceSettledObservation({
      sessionId: 'sess-4',
      traceDir: hostPath,
      traceRoot: '/srv/sensitive-host/traces',
      mode: 'oncall',
      status: 'updated',
      turnCount: 1,
      hasSummary: true,
      loadedSkillCount: 0,
      summarySignal: [
        'sk-\u0080live_secret_123456',
        'Bea\u0080rer short77',
        `${hostPath.slice(0, 8)}\u0080${hostPath.slice(8)}`,
        dirname(hostPath),
        'https://admin:hunter2@db.internal/x',
        'Cookie: sid=COOKIE_SECRET_99',
        't-g1049abcdef12345',
      ].join(' '),
    });
    const obfSerialized = JSON.stringify(obfuscated);
    for (const secret of [
      'sk-live_secret_123456',
      'short77',
      hostPath,
      dirname(hostPath),
      'hunter2',
      'COOKIE_SECRET_99',
      't-g1049abcdef12345',
    ]) {
      expect(obfSerialized).not.toContain(secret);
    }

    const splitCallback = buildTraceSettledObservation({
      sessionId: 'sess-4',
      traceDir: hostPath,
      mode: 'oncall',
      status: 'updated',
      turnCount: 1,
      hasSummary: true,
      loadedSkillCount: 0,
      summarySignal: 'See http://127.0.0.1:9000/oauth/callback?to\u0080ken=LEAKED',
    });
    expect(splitCallback.textPreview).toBeUndefined();
  });

  it('incurs zero bot/global config reads and skips resolver when no plugin subscribes to trace.settled', () => {
    let botsLoaded = 0;
    let globalsRead = 0;
    let resolverCalls = 0;
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => ({
        schemaVersion: 1,
        plugins: {
          'im-only': makePlugin('im-only', {
            schemaVersion: 1,
            endpoint: '/obs',
            sources: ['im.message'],
          }),
        },
      }),
      loadBots: () => { botsLoaded += 1; return []; },
      readGlobalConfig: () => { globalsRead += 1; return {}; },
    });

    setTraceSettledObserver((larkAppId, resolve) => {
      dispatcher.emitLazy(larkAppId, 'trace.settled', () => {
        resolverCalls += 1;
        const input = resolve();
        return input ? buildTraceSettledObservation(input) : undefined;
      });
    });

    notifyOncallTraceSettled(bot, session, 'closed', { protection });
    expect(botsLoaded).toBe(0);
    expect(globalsRead).toBe(0);
    expect(resolverCalls).toBe(0);
  });

  it('emits on summary update and close, gates textPreview per plugin, isolates observer throws, and skips protected traces', async () => {
    const delivered: Array<{ plugin: string; envelope: PluginObservationBatchEnvelope }> = [];
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => ({
        schemaVersion: 1,
        plugins: {
          'meta-only': makePlugin('meta-only', {
            schemaVersion: 1,
            endpoint: '/obs-meta',
            sources: ['trace.settled'],
          }),
          'with-preview': makePlugin('with-preview', {
            schemaVersion: 1,
            endpoint: '/obs-preview',
            sources: ['trace.settled'],
            includeTextPreview: true,
          }),
        },
      }),
      loadBots: () => [{ larkAppId: bot.larkAppId, plugins: ['meta-only', 'with-preview'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: pluginId => ({
        ok: true,
        host: '127.0.0.1',
        port: pluginId === 'meta-only' ? 40201 : 40202,
        token: 'T'.repeat(43),
        pid: process.pid,
        processStart: '1',
      }),
      request: async (url, init) => {
        const plugin = url.includes('obs-meta') ? 'meta-only' : 'with-preview';
        delivered.push({ plugin, envelope: JSON.parse(String(init.body)) as PluginObservationBatchEnvelope });
        return new Response('ok', { status: 200 });
      },
    });

    // Throwing observer never leaks out of notifyOncallTraceSettled.
    setTraceSettledObserver(() => { throw new Error('observer_boom'); });
    expect(() => notifyOncallTraceSettled(bot, session, 'updated', { protection })).not.toThrow();

    setTraceSettledObserver((larkAppId, resolve) => {
      dispatcher.emitLazy(larkAppId, 'trace.settled', () => {
        const input = resolve();
        return input ? buildTraceSettledObservation(input) : undefined;
      });
    });

    // Before summary exists, 'updated' is a no-op; before close commits, 'closed' is a no-op.
    notifyOncallTraceSettled(bot, session, 'updated', { protection });
    notifyOncallTraceSettled(bot, session, 'closed', { protection });
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(0);

    // Record origin and first summary via real traceReportRequest.
    const signals: Signal[] = [
      { kind: 'trigger', messageId: 'om_fixture_trig', type: 'text', text: 'Check checkout latency' },
      { kind: 'root', messageId: 'om_fixture_root', type: 'text', text: 'Checkout p99 rose to 4.2s' },
    ];
    await recordTraceOrigin({ bot, session, protection }, signals, async () => undefined);
    const rev1 = (await traceReportRequest({ bot, session, protection }, { operation: 'origin' }))!.revision;
    const saved1 = await traceReportRequest({ bot, session, protection }, {
      operation: 'report',
      revision: rev1,
      report: { signal: 'Checkout latency spike', finding: 'Redis pool saturated' },
    });
    expect(saved1).toEqual({ ok: true });

    notifyOncallTraceSettled(bot, session, 'updated', { protection });
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(2);
    const metaEvent1 = delivered.find(item => item.plugin === 'meta-only')!.envelope.events[0]!;
    const previewEvent1 = delivered.find(item => item.plugin === 'with-preview')!.envelope.events[0]!;
    expect(metaEvent1.state).toBe('updated');
    expect(metaEvent1.textPreview).toBeUndefined();
    expect(previewEvent1.textPreview).toBe('Checkout latency spike | Redis pool saturated');
    expect(metaEvent1.meta).toEqual({
      mode: 'oncall',
      turnCount: 0,
      hasSummary: true,
      loadedSkillCount: 0,
      traceDirHash: createHash('sha256').update(traceDir, 'utf8').digest('hex').slice(0, 16),
    });
    expect(JSON.stringify(delivered)).not.toContain(traceDir);

    // Duplicate notification for identical summary yields identical eventId (idempotent dedup).
    delivered.length = 0;
    notifyOncallTraceSettled(bot, session, 'updated', { protection });
    await dispatcher.waitForIdle();
    expect(delivered[0]!.envelope.events[0]!.eventId).toBe(metaEvent1.eventId);

    // Updating summary changes eventId even with unchanged meta.updatedAt and turnCount.
    const rev2 = (await traceReportRequest({ bot, session, protection }, { operation: 'origin' }))!.revision;
    const saved2 = await traceReportRequest({ bot, session, protection }, {
      operation: 'report',
      revision: rev2,
      report: { finding: 'Redis pool saturated after retry storm' },
    });
    expect(saved2).toEqual({ ok: true });
    delivered.length = 0;
    notifyOncallTraceSettled(bot, session, 'updated', { protection });
    await dispatcher.waitForIdle();
    const metaEvent2 = delivered.find(item => item.plugin === 'meta-only')!.envelope.events[0]!;
    expect(metaEvent2.eventId).not.toBe(metaEvent1.eventId);

    // Close trace and verify 'resolved' event.
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: new Date('2026-12-19T01:30:00.000Z') });
    session.status = 'closed';
    delivered.length = 0;
    notifyOncallTraceSettled(bot, session, 'closed', { protection });
    await dispatcher.waitForIdle();
    const closeEvent = delivered.find(item => item.plugin === 'meta-only')!.envelope.events[0]!;
    expect(closeEvent.state).toBe('resolved');
    expect(closeEvent.meta?.hasSummary).toBe(true);
    expect(closeEvent.eventId).not.toBe(metaEvent2.eventId);

    // Protection fence contention fails closed without throwing.
    delivered.length = 0;
    expect(() => notifyOncallTraceSettled(bot, session, 'closed', {
      protection: {
        sessionHasProtection: () => false,
        withTraceProtectionFence: () => { throw new Error('lock_busy'); },
      },
    })).not.toThrow();
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(0);

    // Malformed agent-writable summary.json does not suppress trace close emission.
    writeFileSync(join(traceDir, 'summary.json'), '{not-valid-json');
    delivered.length = 0;
    notifyOncallTraceSettled(bot, session, 'closed', { protection });
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(2);
    expect(delivered.find(item => item.plugin === 'meta-only')!.envelope.events[0]!.meta?.hasSummary).toBe(false);

    // Protected sessions never emit.
    delivered.length = 0;
    notifyOncallTraceSettled(bot, { ...session, protectedResults: true }, 'closed', { protection });
    notifyOncallTraceSettled({ ...bot, protectedResults: true }, session, 'closed', { protection });
    notifyOncallTraceSettled(bot, session, 'closed', {
      protection: { sessionHasProtection: () => true },
    });
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(0);
  });
});
